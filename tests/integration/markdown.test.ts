import { createHash } from 'node:crypto'

import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { EmbeddingError } from '@/rag/ai/embeddings'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { getPool } from '@/rag/db/pool'
import { getSpace } from '@/rag/db/repositories/chunks'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { pruneVersions, upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { reindexDocument } from '@/rag/indexing/service'
import { handleDocIndex } from '@/rag/indexing/worker'
import { pageMarkdown, pageVersions, setExclusions, websiteMarkdownZip } from '@/rag/markdown/service'
import { hybridSearch } from '@/rag/retrieval/hybrid'

import { createFixtureClient, drain, MemoryQueue } from './crawlHarness'
import { adminCtx, projectCtx, rawAs, resetSchema } from './helpers'

/**
 * v2 Phase 4 (PLAN_V2 §7–8): every content change is a Markdown version; indexing builds a new generation while the
 * previous one keeps answering, and switches in one transaction; pages can be excluded, exported and pruned.
 */

let queue: MemoryQueue
let calls: number
let A: string
const run = () => drain(queue, { queue } as never)

async function put(path: string, body: string, title = 'Returns') {
  return withProjectTx(projectCtx(A), async (db) => {
    const sourceId = await ensureWebsiteSource(db, A)
    const url = `https://acme.example${path}`
    return (
      await upsertWebsiteDocument(db, {
        sourceId,
        normalizedUrl: url,
        sourceUrl: url,
        title,
        language: 'en',
        body,
        metadata: {},
        contentHash: createHash('sha256').update(title + body).digest(),
        etag: null,
        lastModified: null,
        crawlJobId: '0',
      })
    ).id
  })
}

/** What search returns for a question: the chunk texts, through the real hybrid SQL. */
async function found(query: string): Promise<string[]> {
  return withProjectTx(projectCtx(A), async (db) => {
    const space = (await getSpace(db, 2))!
    const vector = await createFakeEmbedder({ dimensions: space.dimensions, model: space.model }).embedQuery(query)
    return (await hybridSearch(db, space, vector, query, { candidates: 40, limit: 24, textSearchConfigs: ['english'] })).map((c) => c.content)
  })
}

const doc = async (id: string) =>
  (
    await rawAs<{ status: string; current_version: number; live_version: number | null; live_generation: number | null }>(
      { scope: 'platform' },
      'SELECT status, current_version, live_version, live_generation FROM rag_documents WHERE id = $1',
      [id],
    )
  )[0]!
const versions = async (id: string) =>
  (await rawAs<{ version: number; markdown: string }>({ scope: 'platform' }, 'SELECT version, markdown FROM rag_document_versions WHERE document_id = $1 ORDER BY version', [id])).map(
    (r) => [r.version, r.markdown] as const,
  )
const generations = async (id: string) =>
  (await rawAs<{ g: number }>({ scope: 'platform' }, 'SELECT DISTINCT generation AS g FROM rag_document_chunks WHERE document_id = $1 ORDER BY 1', [id])).map((r) => r.g)

beforeEach(async () => {
  await resetSchema()
  queue = new MemoryQueue()
  calls = 0
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model, onCall: (n) => (calls += n) }))
  A = await createFixtureClient('Acme', 'https://acme.example/')
})
afterEach(() => clearEmbeddingProviders())

describe('versions', () => {
  it('a version per content change, archived by the database itself', async () => {
    const id = await put('/returns', 'Returns are free within 30 days.')
    await put('/returns', 'Returns are free within 30 days.')
    expect(await versions(id)).toEqual([[1, 'Returns are free within 30 days.']])
    await put('/returns', 'Returns are free within 60 days.')
    expect(await versions(id)).toEqual([
      [1, 'Returns are free within 30 days.'],
      [2, 'Returns are free within 60 days.'],
    ])
    expect((await doc(id)).current_version).toBe(2)
    expect((await pageVersions(adminCtx(), id)).items.map((v) => v.version)).toEqual([2, 1])
  })

  it('keeps the last N versions, never the current or live one', async () => {
    const id = await put('/returns', 'Returns version one, free within 10 days.')
    await run()
    for (let v = 2; v <= 5; v++) await put('/returns', `Returns version ${v}, free within ${v * 10} days.`)
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET indexing_config = indexing_config || '{"markdownVersionsKept": 2}' WHERE project_id = $1`, [A])
    await withPlatformTx(adminCtx(), pruneVersions)
    // Current is 5; the last 2 are 4 and 5; version 1 stays because search still answers from it.
    expect((await versions(id)).map(([v]) => v)).toEqual([1, 4, 5])
  })
})

describe('a page stays searchable while it re-indexes', () => {
  it('answers from the old version until the new generation is ready, then from the new one only', async () => {
    const id = await put('/returns', 'Acme returns are accepted within thirty days of delivery.')
    await run()
    expect(await doc(id)).toMatchObject({ status: 'indexed', live_version: 1, live_generation: 1 })

    await put('/returns', 'Acme returns are accepted within sixty days of delivery.')
    expect(await doc(id)).toMatchObject({ status: 'pending', current_version: 2, live_version: 1 })
    const before = await found('How many days for returns?')
    expect(before.join(' ')).toContain('thirty days')
    expect(before.join(' ')).not.toContain('sixty')

    await run()
    expect(await doc(id)).toMatchObject({ status: 'indexed', live_version: 2, live_generation: 2 })
    const after = (await found('How many days for returns?')).join(' ')
    expect(after).toContain('sixty days')
    expect(after).not.toContain('thirty')
    expect(await generations(id)).toEqual([2])
  })

  it('a newer version arriving mid-build replaces the unfinished build', async () => {
    const id = await put('/returns', 'Acme returns are accepted within thirty days.')
    await run()
    await put('/returns', 'Acme returns are accepted within sixty days.')
    // Build generation 2 but embed nothing yet (as when the provider budget is used up).
    expect(await handleDocIndex({ projectId: A, documentId: id }, { queue, batchesPerTask: 0 })).toBe('waiting')
    expect(await generations(id)).toEqual([1, 2])

    await put('/returns', 'Acme returns are accepted within ninety days.')
    await run()
    expect(await doc(id)).toMatchObject({ status: 'indexed', current_version: 3, live_version: 3 })
    expect(await generations(id)).toEqual([3])
    expect((await found('returns days')).join(' ')).toContain('ninety')
  })

  it('a build that fails for good leaves the previous version answering', async () => {
    const id = await put('/returns', 'Acme returns are accepted within thirty days.')
    await run()
    registerEmbeddingProvider('bedrock', (space) => {
      const fake = createFakeEmbedder({ dimensions: space.dimensions, model: space.model })
      return {
        ...fake,
        embedDocuments: async (inputs) => {
          if (inputs.some((i) => i.text.includes('BROKEN'))) throw new EmbeddingError('rejected input', false)
          return fake.embedDocuments(inputs)
        },
      }
    })
    await put('/returns', 'Acme returns BROKEN text.')
    await run()
    expect(await doc(id)).toMatchObject({ status: 'failed', live_version: 1 })
    expect((await found('returns days')).join(' ')).toContain('thirty days')
  })

  it('re-indexing from the stored Markdown builds a new generation without provider calls', async () => {
    const id = await put('/returns', 'Acme returns are accepted within thirty days.')
    await run()
    const spent = calls
    await reindexDocument(adminCtx(), id)
    await run()
    expect(calls).toBe(spent)
    expect(await doc(id)).toMatchObject({ status: 'indexed', live_version: 1, live_generation: 2 })
  })
})

describe('exclusions', () => {
  it('removes matching pages at once and keeps the others; bad rules are refused', async () => {
    const careers = await put('/careers/designer', 'We are hiring a designer for our Portland studio.', 'Designer')
    const returns = await put('/returns', 'Acme returns are accepted within thirty days.')
    await run()
    await expect(setExclusions(adminCtx(), A, ['careers'])).rejects.toMatchObject({ code: 'invalid_request' })
    const r = await setExclusions(adminCtx(), A, ['/careers/'])
    expect(r.removedPages).toBe(1)
    expect(r.website.indexingConfig.excludePatterns).toEqual(['/careers/'])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_documents WHERE id = $1', [careers])).toEqual([])
    expect((await doc(returns)).status).toBe('indexed')
    expect((await found('designer hiring Portland')).join(' ')).not.toContain('designer')
  })
})

describe('export', () => {
  it('a page as Markdown with front matter, any kept version', async () => {
    const id = await put('/returns', 'Returns are free within 30 days.')
    await put('/returns', 'Returns are free within 60 days.')
    const current = await pageMarkdown(adminCtx(), id, null)
    expect(current.filename).toBe('returns.v2.md')
    expect(current.content).toContain(`website_id: "${A}"`)
    expect(current.content).toContain('version: 2')
    expect(current.content).toContain('# Returns\n\nReturns are free within 60 days.\n')
    expect((await pageMarkdown(adminCtx(), id, 1)).content).toContain('within 30 days')
    await expect(pageMarkdown(adminCtx(), id, 9)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('a website as a zip of .md files', async () => {
    await put('/', 'Welcome to Acme outdoor gear.', 'Home')
    await put('/returns', 'Returns are free within 30 days.')
    const { filename, stream } = await websiteMarkdownZip(adminCtx(), A)
    expect(filename).toBe('acme-markdown.zip')
    const files = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()))
    expect(Object.keys(files).sort()).toEqual(['index.md', 'returns.md'])
    expect(strFromU8(files['returns.md']!)).toContain('Returns are free within 30 days.')
  })
})

describe('migration over indexed v1 data', () => {
  it('existing pages become version 1 and keep answering from generation 1', async () => {
    const id = await put('/returns', 'Acme returns are accepted within thirty days.')
    await run()
    const step = RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-markdown')!
    await getPool().query(step.down)
    await getPool().query(step.up)
    expect(await doc(id)).toMatchObject({ status: 'indexed', current_version: 1, live_version: 1, live_generation: 1 })
    expect((await versions(id)).map(([v]) => v)).toEqual([1])
    expect((await found('returns days')).join(' ')).toContain('thirty days')
  })
})
