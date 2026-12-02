import { createHash, createHmac } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import { embedQueryWithUsage } from '@/rag/ai/embeddings'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, embeddingProviderFor, registerEmbeddingProvider, type SpaceInfo } from '@/rag/ai/registry'
import { getSpace } from '@/rag/db/repositories/chunks'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { getOwnWebsite } from '@/rag/db/repositories/websites'
import { withProjectTx } from '@/rag/db/tx'
import { createRushDbClient, rushDbSearchProvider, syncWebsiteToRushDb, tenantOf, type RushDbMode } from '@/rag/retrieval/rushdb'
import { createWebsite } from '@/rag/websites/service'

import { drain, MemoryQueue } from './crawlHarness'
import { adminCtx, projectCtx, publicResolver, rawAs, resetSchema, seedClient } from './helpers'

/**
 * Phase 12 (ADR-067): RushDB as a search provider, against a real local RushDB. Opt-in, because CI has no RushDB:
 *
 *   RUSHDB_URL=http://127.0.0.1:3100 RUSHDB_TOKEN=… [RUSHDB_CAPABILITY_SECRET=…] npm run test:int -- rushdb
 *
 * The server must run with --multitenant. Every website gets its own tenant; results are read back from Postgres in
 * the website's scope, so neither a stale copy nor a chunk of another website can come out.
 */

const url = process.env.RUSHDB_URL
const token = process.env.RUSHDB_TOKEN
const capabilitySecret = process.env.RUSHDB_CAPABILITY_SECRET

const MODES: RushDbMode[] = ['hybrid', 'vector-exact', 'vector-ann', 'text']
const params = { candidates: 40, limit: 24, textSearchConfigs: [] }

describe.skipIf(!url || !token)('RushDB search provider (local RushDB)', () => {
  const client = createRushDbClient({ url: url ?? '', token: token ?? '' })
  let A = ''
  let B = ''
  let space: SpaceInfo

  async function addDoc(projectId: string, pageUrl: string, title: string, body: string) {
    await withProjectTx(projectCtx(projectId), async (db) => {
      const sourceId = await ensureWebsiteSource(db, projectId)
      await upsertWebsiteDocument(db, {
        sourceId,
        normalizedUrl: pageUrl,
        sourceUrl: pageUrl,
        title,
        language: 'en',
        body,
        metadata: {},
        contentHash: createHash('sha256').update(title + body).digest(),
        etag: null,
        lastModified: null,
        crawlJobId: '0',
      })
    })
  }

  const sync = (projectId: string) => withProjectTx(projectCtx(projectId), (db) => syncWebsiteToRushDb(db, space, client))

  async function search(projectId: string, query: string, mode: RushDbMode) {
    const { vector } = await embedQueryWithUsage(embeddingProviderFor(space), query)
    return withProjectTx(projectCtx(projectId), (db) => rushDbSearchProvider(client, mode).search(db, space, vector, query, params))
  }

  beforeEach(async () => {
    await resetSchema()
    registerEmbeddingProvider('bedrock', (s) => createFakeEmbedder({ dimensions: s.dimensions, model: s.model }))
    const queue = new MemoryQueue()
    A = (await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)).website.projectId
    B = (await createWebsite(adminCtx(), await seedClient(), { name: 'Beta', websiteUrl: 'https://beta.example' }, publicResolver)).website.projectId
    await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)
    await addDoc(A, 'https://acme.example/shipping', 'Acme shipping', '## Shipping\n\nAcme standard shipping takes 3 business days. Express shipping costs 15 dollars.')
    await addDoc(A, 'https://acme.example/widget', 'XJ-9000 widget', '## XJ-9000\n\nThe XJ-9000 widget weighs 2 kilograms and has a 5 year warranty.')
    await addDoc(B, 'https://beta.example/shipping', 'Beta shipping', '## Shipping\n\nBeta standard shipping takes 9 business days. Express shipping costs 40 dollars.')
    await drain(queue, { queue } as never)
    space = (await withProjectTx(projectCtx(A), async (db) => getSpace(db, (await getOwnWebsite(db))!.activeEmbeddingSpace)))!
  })

  afterEach(() => clearEmbeddingProviders())
  afterAll(async () => {
    for (const id of [A, B]) if (id) await client.execute(tenantOf(id), { kind: 'purgeTenant' }).catch(() => {})
  })

  it("copies each website's live chunks into its own tenant, and every mode returns only that website's chunks", async () => {
    expect(await sync(A)).toBe(2)
    expect(await sync(B)).toBe(1)
    for (const mode of MODES) {
      const a = await search(A, 'express shipping cost', mode)
      expect(a.length, mode).toBeGreaterThan(0)
      expect(a.every((c) => c.sourceUrl.startsWith('https://acme.example/')), mode).toBe(true)
      const b = await search(B, 'express shipping cost', mode)
      expect(b.map((c) => c.sourceUrl), mode).toEqual(['https://beta.example/shipping'])
    }
    // Keyword search finds the product code; the vector leg alone (fake embedder) need not.
    expect((await search(A, 'XJ-9000', 'text')).map((c) => c.sourceUrl)).toEqual(['https://acme.example/widget'])
    const hybrid = await search(A, 'XJ-9000 warranty', 'hybrid')
    expect(hybrid[0]).toMatchObject({ sourceUrl: 'https://acme.example/widget', keywordRank: expect.any(Number) })
  })

  it('a stale copy or a planted chunk of another website never comes out: results are re-read from Postgres', async () => {
    await sync(A)
    await sync(B)
    // Postgres moves the widget page to another generation (as a re-index does); RushDB still holds the old chunk.
    await rawAs({ scope: 'platform' }, `UPDATE rag_documents SET live_generation = live_generation + 100 WHERE project_id = $1 AND source_url LIKE '%/widget'`, [A])
    expect(await search(A, 'XJ-9000', 'text')).toEqual([])

    // A record naming Beta's chunk is planted in Acme's tenant: RushDB returns it, Postgres (Acme's scope) drops it.
    const [beta] = await rawAs<{ id: string }>({ scope: 'platform' }, `SELECT id::text FROM rag_document_chunks WHERE project_id = $1`, [B])
    await client.execute(tenantOf(A), {
      kind: 'ingest',
      ingest: { kind: 'documents', label: 'Chunk', documents: [{ chunkId: beta!.id, documentId: '0', text: 'planted Beta standard shipping 9 business days' }], options: {} },
    })
    const planted = await search(A, 'planted Beta shipping', 'text')
    expect(planted.map((c) => c.sourceUrl)).not.toContain('https://beta.example/shipping')
  })

  it.skipIf(!capabilitySecret)("RushDB itself enforces the tenant: a read token for one website can't read another or write", async () => {
    await sync(A)
    await sync(B)
    const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    const claims = b64(JSON.stringify({ sub: 'test', scope: 'read', tenant: tenantOf(A), iat: now, exp: now + 300 }))
    const cap = `${claims}.${b64(createHmac('sha256', Buffer.from(capabilitySecret!, 'hex')).update(claims).digest())}`
    const readOnlyA = createRushDbClient({ url: url!, token: cap })
    const records = { kind: 'query', query: { kind: 'records', query: { labels: ['Chunk'], limit: 10 } } }
    await expect(readOnlyA.execute<{ total: number }>(tenantOf(A), records)).resolves.toMatchObject({ total: 2 })
    await expect(readOnlyA.execute(tenantOf(B), records)).rejects.toMatchObject({ status: 401 })
    await expect(readOnlyA.execute(tenantOf(A), { kind: 'purgeTenant' })).rejects.toMatchObject({ status: 401 })
  })
})
