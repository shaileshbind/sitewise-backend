import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, ProviderUnavailableError, registerEmbeddingProvider } from '@/rag/ai/registry'
import { purgeDeletedWebsites, softDeleteWebsite } from '@/rag/websites/service'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { spaceTableSql } from '@/rag/db/schema/indexSchema'
import { withProjectTx } from '@/rag/db/tx'
import { handleDocIndex } from '@/rag/indexing/worker'
import { reindexClient, startReembed } from '@/rag/indexing/service'
import { createHash } from 'node:crypto'

import { createFixtureClient, drain, MemoryQueue } from './crawlHarness'
import { adminCtx, projectCtx, rawAs, resetSchema, systemCtx } from './helpers'
import { getPool } from '@/rag/db/pool'

/** Indexing against real pgvector with a deterministic fake provider standing in for Cohere Embed v4 on Bedrock (same 1536 dimensions). */

let queue: MemoryQueue
let calls: number
let A: string
let B: string
const deps = () => ({ queue })
const run = () => drain(queue, deps() as never)

const sentence = (topic: string, i: number) => `${topic} fact ${i}: the ${topic.toLowerCase()} range is tested, shipped and supported for years.`
const bodyOf = (topic: string, n: number) => `## ${topic}\n\n${Array.from({ length: n }, (_, i) => sentence(topic, i)).join(' ')}`

async function addDoc(projectId: string, path: string, title: string, body: string, language = 'en') {
  return withProjectTx(projectCtx(projectId), async (db) => {
    const sourceId = await ensureWebsiteSource(db, projectId)
    const url = `https://${projectId.slice(0, 8)}.example${path}`
    return (
      await upsertWebsiteDocument(db, {
        sourceId,
        normalizedUrl: url,
        sourceUrl: url,
        title,
        language,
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

const docStatus = (projectId: string) =>
  rawAs<{ id: string; status: string; error: string | null; index_attempts: number }>(
    { scope: 'platform' },
    'SELECT id::text, status, error, index_attempts FROM rag_documents WHERE project_id = $1 ORDER BY id',
    [projectId],
  )
const count = async (sql: string, values: unknown[] = []) => (await rawAs<{ n: number }>({ scope: 'platform' }, sql, values))[0]!.n

beforeEach(async () => {
  await resetSchema()
  queue = new MemoryQueue()
  calls = 0
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model, onCall: (n) => (calls += n) }))
  A = await createFixtureClient('Acme', 'https://acme.example/')
  B = await createFixtureClient('Beta', 'https://beta.example/')
})
afterEach(() => {
  clearEmbeddingProviders()
  delete process.env.AI_EMBED_RPM
  delete process.env.AI_INDEX_CLIENT_RPD
})

describe('indexing pending documents', () => {
  it('chunks, embeds and marks documents indexed, with model metadata on every vector', async () => {
    await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 40))
    await addDoc(A, '/gadgets', 'Gadgets', bodyOf('Gadgets', 5))
    await run()
    expect((await docStatus(A)).map((d) => d.status)).toEqual(['indexed', 'indexed'])
    const chunks = await count('SELECT count(*)::int AS n FROM rag_document_chunks WHERE project_id = $1', [A])
    expect(chunks).toBeGreaterThan(2)
    expect(await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s2 WHERE project_id = $1', [A])).toBe(chunks)
    const meta = await rawAs<{ embedding_model: string; embedding_dimensions: number; model_version: string; dims: number }>(
      { scope: 'platform' },
      'SELECT DISTINCT embedding_model, embedding_dimensions, model_version, vector_dims(embedding) AS dims FROM rag_chunk_vectors_s2',
    )
    expect(meta).toEqual([{ embedding_model: 'global.cohere.embed-v4:0', embedding_dimensions: 1536, model_version: 'global.cohere.embed-v4:0@1536', dims: 1536 }])
    // English documents get English full-text search (stemming): "shipping" matches "shipped".
    expect(await count(`SELECT count(*)::int AS n FROM rag_document_chunks WHERE tsv @@ plainto_tsquery('english', 'shipping') AND ts_config = 'english'::regconfig`)).toBe(chunks)
    expect(await count(`SELECT count(*)::int AS n FROM rag_usage_events WHERE project_id = $1 AND kind = 'embed_document'`, [A])).toBeGreaterThan(0)
  })

  it('re-indexing unchanged content makes no provider calls', async () => {
    await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 40))
    await run()
    calls = 0
    await reindexClient(adminCtx(), A)
    await run()
    expect((await docStatus(A))[0]!.status).toBe('indexed')
    expect(calls).toBe(0)
  })

  it('a small edit re-embeds only the changed chunks', async () => {
    const body = bodyOf('Widgets', 60)
    await addDoc(A, '/widgets', 'Widgets', body)
    await run()
    const total = calls
    calls = 0
    await addDoc(A, '/widgets', 'Widgets', body.replace('fact 59', 'FACT FIFTY-NINE'))
    await run()
    expect((await docStatus(A))[0]!.status).toBe('indexed')
    expect(calls).toBeGreaterThan(0)
    expect(calls).toBeLessThan(total)
  })

  it('identical boilerplate on another page reuses the stored vector', async () => {
    const shared = bodyOf('Shipping policy', 6)
    await addDoc(A, '/a', 'Policies', shared)
    await run()
    calls = 0
    await addDoc(A, '/b', 'Policies', shared)
    await run()
    expect(calls).toBe(0)
    expect((await docStatus(A)).map((d) => d.status)).toEqual(['indexed', 'indexed'])
  })

  it('without a configured provider, documents wait (pending) instead of failing', async () => {
    // Bedrock needs no key variable (it uses the AWS credential chain), so "not configured" is simulated.
    registerEmbeddingProvider('bedrock', () => {
      throw new ProviderUnavailableError('the AI configuration is invalid')
    })
    await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 5))
    await run()
    expect((await docStatus(A))[0]).toMatchObject({ status: 'pending', index_attempts: 0 })
  })

  it('permanent provider errors fail the document with a reason; transient ones retry first', async () => {
    registerEmbeddingProvider('bedrock', (space) => ({
      ...createFakeEmbedder({ dimensions: space.dimensions }),
      embedDocuments: async () => {
        const { EmbeddingError } = await import('@/rag/ai/embeddings')
        throw new EmbeddingError('embedding provider returned HTTP 400', false, 400)
      },
    }))
    const id = await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 5))
    await run()
    expect((await docStatus(A))[0]).toMatchObject({ status: 'failed', error: 'embedding provider returned HTTP 400' })

    registerEmbeddingProvider('bedrock', (space) => ({
      ...createFakeEmbedder({ dimensions: space.dimensions }),
      embedDocuments: async () => {
        const { EmbeddingError } = await import('@/rag/ai/embeddings')
        throw new EmbeddingError('embedding provider returned HTTP 503', true, 503)
      },
    }))
    await reindexClient(adminCtx(), A)
    const r1 = await handleDocIndex({ projectId: A, documentId: id }, { queue, maxAttempts: 2 })
    const r2 = await handleDocIndex({ projectId: A, documentId: id }, { queue, maxAttempts: 2 })
    expect([r1, r2]).toEqual(['waiting', 'failed'])
  })

  it("one client's daily indexing share runs out without stalling other clients", async () => {
    process.env.AI_INDEX_CLIENT_RPD = '1'
    await addDoc(A, '/one', 'One', bodyOf('One', 5))
    await addDoc(A, '/two', 'Two', bodyOf('Two', 5))
    await addDoc(B, '/bee', 'Bee', bodyOf('Bee', 5))
    // The waiting document re-queues itself; the in-memory queue ignores its delay, so stop after a few rounds.
    await drain(queue, { queue } as never, { maxSteps: 20 }).catch(() => {})
    expect((await docStatus(A)).map((d) => d.status).sort()).toEqual(['indexed', 'pending'])
    expect((await docStatus(B)).map((d) => d.status)).toEqual(['indexed'])
  })

  it('the provider budget pauses indexing and keeps finished batches', async () => {
    process.env.AI_EMBED_RPM = '1'
    await addDoc(A, '/big', 'Big', bodyOf('Big', 1500)) // ~90 chunks: several provider requests
    await drain(queue, { queue, batchesPerTask: 1 } as never, { maxSteps: 10 }).catch(() => {})
    const stored = await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s2 WHERE project_id = $1', [A])
    const chunks = await count('SELECT count(*)::int AS n FROM rag_document_chunks WHERE project_id = $1', [A])
    expect(stored).toBeGreaterThan(0)
    expect(stored).toBeLessThan(chunks)
    expect((await docStatus(A))[0]!.status).toBe('pending') // not searchable until complete
    delete process.env.AI_EMBED_RPM
    await getPool().query(`DELETE FROM rag_rate_limits`)
    calls = 0
    await run()
    expect((await docStatus(A))[0]!.status).toBe('indexed')
    expect(calls).toBe(chunks - stored) // nothing embedded twice
  })

  it('a document that changed while being indexed is not marked indexed with stale chunks', async () => {
    const id = await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 5))
    registerEmbeddingProvider('bedrock', (space) => {
      const fake = createFakeEmbedder({ dimensions: space.dimensions })
      return {
        ...fake,
        embedDocuments: async (inputs) => {
          await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 6)) // edited mid-index
          return fake.embedDocuments(inputs)
        },
      }
    })
    expect(await handleDocIndex({ projectId: A, documentId: id }, { queue })).toBe('skipped')
    expect((await docStatus(A))[0]!.status).toBe('pending')
  })
})

describe('isolation', () => {
  it("a task naming another project's document does nothing, and vectors are invisible across projects", async () => {
    const aDoc = await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 5))
    await addDoc(B, '/beta', 'Beta', bodyOf('Beta', 5))
    expect(await handleDocIndex({ projectId: B, documentId: aDoc }, { queue })).toBe('skipped')
    await run()
    const seenFromA = await rawAs<{ project_id: string }>({ scope: 'project', projectId: A }, 'SELECT DISTINCT project_id FROM rag_chunk_vectors_s2')
    expect(seenFromA.map((r) => r.project_id)).toEqual([A])
    const chunksFromA = await rawAs<{ project_id: string }>({ scope: 'project', projectId: A }, 'SELECT DISTINCT project_id FROM rag_document_chunks')
    expect(chunksFromA.map((r) => r.project_id)).toEqual([A])
  })

  it('identical text in two clients is embedded separately (no cross-client vector reuse)', async () => {
    const shared = bodyOf('Shared', 6)
    await addDoc(A, '/x', 'X', shared)
    await run()
    calls = 0
    await addDoc(B, '/x', 'X', shared)
    await run()
    expect(calls).toBeGreaterThan(0)
  })

  it('hard delete removes chunks, vectors and usage of one client only', async () => {
    await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 5))
    await addDoc(B, '/beta', 'Beta', bodyOf('Beta', 5))
    await run()
    await softDeleteWebsite(adminCtx(), A, { confirmName: 'Acme', graceDays: 0 })
    await purgeDeletedWebsites(systemCtx())
    for (const t of ['rag_chunk_vectors_s2', 'rag_document_chunks', 'rag_usage_events', 'rag_documents']) {
      expect({ t, n: await count(`SELECT count(*)::int AS n FROM ${t} WHERE project_id = $1`, [A]) }).toEqual({ t, n: 0 })
    }
    expect(await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s2 WHERE project_id = $1', [B])).toBeGreaterThan(0)
  })
})

describe('model change', () => {
  it('re-embeds into a new space, then switches the client atomically; old vectors stay until retired', async () => {
    // A second space, as a future migration would add it.
    await getPool().query(`SELECT set_config('app.scope', 'platform', false)`)
    await getPool().query(`INSERT INTO rag_embedding_spaces (id, provider, model, dimensions, model_version, table_name, status)
                           VALUES (3, 'fake', 'fake-embedding-16', 16, 'fake-embedding-16@16', 'rag_chunk_vectors_s3', 'building')`)
    await getPool().query(spaceTableSql(3, 16))
    await getPool().query(`SELECT set_config('app.scope', '', false)`)

    await addDoc(A, '/widgets', 'Widgets', bodyOf('Widgets', 40))
    await addDoc(B, '/beta', 'Beta', bodyOf('Beta', 5))
    await run()
    await startReembed(adminCtx(), A, 3)
    // A document indexed during the change gets vectors in both spaces.
    await addDoc(A, '/new', 'New', bodyOf('New', 5))
    await run()

    const client = await rawAs<{ active_embedding_space: number; reembed_target_space: number | null }>(
      { scope: 'platform' },
      'SELECT active_embedding_space, reembed_target_space FROM rag_websites WHERE project_id = $1',
      [A],
    )
    expect(client[0]).toEqual({ active_embedding_space: 3, reembed_target_space: null })
    const chunks = await count('SELECT count(*)::int AS n FROM rag_document_chunks WHERE project_id = $1', [A])
    expect(await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s3 WHERE project_id = $1', [A])).toBe(chunks)
    expect(await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s2 WHERE project_id = $1', [A])).toBe(chunks)
    // The other client is untouched.
    expect(await count('SELECT count(*)::int AS n FROM rag_chunk_vectors_s3 WHERE project_id = $1', [B])).toBe(0)
    expect((await rawAs<{ s: number }>({ scope: 'platform' }, 'SELECT active_embedding_space AS s FROM rag_websites WHERE project_id = $1', [B]))[0]!.s).toBe(2)
    await expect(startReembed(adminCtx(), A, 3)).rejects.toMatchObject({ code: 'conflict' })
  })
})
