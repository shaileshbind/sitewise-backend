import type { SpaceInfo } from '../ai/registry'
import { assertSpaceTable } from '../db/repositories/chunks'
import type { ProjectDb } from '../db/tx'
import type { RetrievedChunk } from './hybrid'
import type { SearchProvider } from './provider'

/**
 * RushDB 3.x as a SearchProvider: evaluation only (optional Phase 12, ADR-067). Nothing in the search path selects
 * it; the evaluation script and its tests do.
 *
 * - One RushDB tenant per website (`website:<id>`), so its keyspace isolation stands where row-level security stands
 *   in Postgres. Every request names the tenant twice (header and envelope), as RushDB requires.
 * - Postgres stays the source of truth. A website's live chunks are copied with their vectors (the embeddings are
 *   ours: RushDB never calls a model), with the title, heading and text in one field for BM25.
 * - Results are read back from Postgres by chunk ID in the website's own project scope, with the same live-generation
 *   rule as the SQL search. A chunk that RushDB still holds but Postgres no longer serves (or that belongs to another
 *   website) is dropped, so the provider keeps the SearchProvider contract even when the copy is stale.
 */

export type RushDbConfig = {
  url: string
  token: string
  timeoutMs?: number
  /** Called with the server's own time for each request (serverTimingMs), for the evaluation. */
  onServerTiming?: (ms: number) => void
}
export type RushDbMode = 'hybrid' | 'vector-exact' | 'vector-ann' | 'text'
/** Hybrid fusion: reciprocal rank (default, k = 60, as in Postgres) or score-based (DBSF); and the text leg's weight. */
export type HybridTuning = { fusion?: 'rrf' | 'dbsf'; textWeight?: number }

export class RushDbError extends Error {
  override name = 'RushDbError'
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
  }
}

export const LABEL = 'Chunk'
export const TEXT_INDEX = 'chunk-text'
export const vectorIndexName = (space: Pick<SpaceInfo, 'id'>) => `chunk-vec-s${space.id}`
export const tenantOf = (projectId: string) => `website:${projectId}`

export type RushDbClient = { execute<T = Record<string, unknown>>(scope: string, operation: Record<string, unknown>): Promise<T> }

export function createRushDbClient(cfg: RushDbConfig, fetchImpl: typeof fetch = fetch): RushDbClient {
  const base = cfg.url.replace(/\/+$/, '')
  return {
    async execute<T>(scope: string, operation: Record<string, unknown>): Promise<T> {
      let res: Response
      try {
        res = await fetchImpl(`${base}/protocol/v1/execute`, {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.token}`, 'x-rushdb-tenant': scope, 'content-type': 'application/json' },
          body: JSON.stringify({ protocolVersion: 1, context: { scope }, operation }),
          signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000),
        })
      } catch (err) {
        throw new RushDbError(0, 'unreachable', `RushDB is not reachable: ${err instanceof Error ? err.message : String(err)}`, true)
      }
      const body = (await res.json().catch(() => null)) as { response?: T; serverTimingMs?: number; error?: { code?: string; message?: string; retryable?: boolean } | string } | null
      if (typeof body?.serverTimingMs === 'number') cfg.onServerTiming?.(body.serverTimingMs)
      if (!res.ok || !body?.response) {
        const e = typeof body?.error === 'object' ? body.error : { code: typeof body?.error === 'string' ? body.error : 'unexpected_response' }
        throw new RushDbError(res.status, e.code ?? 'unexpected_response', e.message ?? `RushDB answered ${res.status}`, e.retryable ?? false)
      }
      return body.response
    },
  }
}

// --- copying a website's live chunks ---------------------------------------------------------------------------------

type ChunkRow = { chunk_id: string; document_id: string; title: string | null; heading_context: string | null; content: string; embedding: string }

/** Title, heading and text in one field: BM25 here has no field weights (Postgres weights them A, B, C). */
export const searchableText = (c: { title: string | null; headingContext: string | null; content: string }) =>
  [c.title, c.headingContext, c.content].filter((s): s is string => !!s && s.trim().length > 0).join('\n')

const LIVE = `c.generation = d.live_generation AND d.status IN ('indexed', 'pending', 'failed')`

async function waitForTextIndex(client: RushDbClient, scope: string, deadlineMs = 120_000): Promise<void> {
  const until = Date.now() + deadlineMs
  for (;;) {
    try {
      await client.execute(scope, { kind: 'query', query: { kind: 'text', index: TEXT_INDEX, query: 'warmup', limit: 1 } })
      return
    } catch (err) {
      if (!(err instanceof RushDbError) || !err.retryable || Date.now() > until) throw err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

/**
 * Replaces the website's tenant with its current live chunks and their vectors from `space`. Returns how many chunks
 * were copied. The caller's transaction is the website's own project scope, so only its rows are read.
 */
export async function syncWebsiteToRushDb(db: ProjectDb, space: SpaceInfo, client: RushDbClient, opts: { batch?: number } = {}): Promise<number> {
  const scope = tenantOf(db.ctx.projectId)
  const vectors = assertSpaceTable(space.tableName)
  await client.execute(scope, { kind: 'purgeTenant' })
  await client.execute(scope, { kind: 'index', index: { kind: 'create', definition: { name: TEXT_INDEX, label: LABEL, property: 'text', kind: 'text', consistency: 'immediate' } } })
  await client.execute(scope, {
    kind: 'index',
    index: { kind: 'createVector', definition: { name: vectorIndexName(space), label: LABEL, property: 'embedding', dimensions: space.dimensions, similarity: 'cosine', model: space.model } },
  })

  const batch = opts.batch ?? 100
  let copied = 0
  for (let after = '0'; ; ) {
    const { rows } = await db.query<ChunkRow>(
      `SELECT c.id::text AS chunk_id, c.document_id::text AS document_id, d.title, c.heading_context, c.content, v.embedding::text AS embedding
       FROM rag_document_chunks c
       JOIN rag_documents d ON d.project_id = c.project_id AND d.id = c.document_id AND ${LIVE}
       JOIN ${vectors} v ON v.project_id = c.project_id AND v.chunk_id = c.id
       WHERE c.project_id = $1 AND c.id > $2::bigint
       ORDER BY c.id LIMIT $3`,
      [db.ctx.projectId, after, batch],
    )
    if (rows.length === 0) break
    await client.execute(scope, {
      kind: 'ingest',
      ingest: {
        kind: 'documents',
        label: LABEL,
        documents: rows.map((r) => ({
          chunkId: r.chunk_id,
          documentId: r.document_id,
          text: searchableText({ title: r.title, headingContext: r.heading_context, content: r.content }),
          $vectors: [{ propertyName: 'embedding', vector: JSON.parse(r.embedding) as number[], index: vectorIndexName(space) }],
        })),
        options: {},
      },
    })
    copied += rows.length
    after = rows[rows.length - 1]!.chunk_id
  }
  await waitForTextIndex(client, scope)
  return copied
}

// --- searching -------------------------------------------------------------------------------------------------------

type Hit = { chunkId: string; score: number; vectorScore: number | null; textScore: number | null }
type RecordHit = { id: string; properties?: { chunkId?: unknown }; score?: number; vectorScore?: number; textScore?: number }

async function rushDbHits(
  client: RushDbClient,
  scope: string,
  space: SpaceInfo,
  queryVector: number[],
  queryText: string,
  mode: RushDbMode,
  candidates: number,
  tuning: HybridTuning,
): Promise<Hit[]> {
  const vectorLeg = { property: 'embedding', vector: queryVector, index: vectorIndexName(space) }
  const fromRecords = (records: RecordHit[], kind: 'hybrid' | 'vector'): Hit[] =>
    records
      .filter((r) => typeof r.properties?.chunkId === 'string')
      .map((r) => ({
        chunkId: r.properties!.chunkId as string,
        score: r.score ?? 0,
        vectorScore: kind === 'vector' ? (r.score ?? null) : (r.vectorScore ?? null),
        textScore: kind === 'vector' ? null : (r.textScore ?? null),
      }))
  if (mode === 'text') {
    // A hybrid query with only its text leg returns whole records (query.text returns record IDs only); with one
    // leg the score is that leg's own BM25 score.
    const { records } = await client.execute<{ records: RecordHit[] }>(scope, {
      kind: 'query',
      query: { kind: 'hybrid', query: { labels: [LABEL], text: { index: TEXT_INDEX, query: queryText, prefetchLimit: candidates }, limit: candidates } },
    })
    return records
      .filter((r) => typeof r.properties?.chunkId === 'string')
      .map((r) => ({ chunkId: r.properties!.chunkId as string, score: r.score ?? 0, vectorScore: null, textScore: r.textScore ?? r.score ?? null }))
  }
  if (mode === 'hybrid') {
    const { records } = await client.execute<{ records: RecordHit[] }>(scope, {
      kind: 'query',
      query: {
        kind: 'hybrid',
        query: {
          labels: [LABEL],
          vector: { ...vectorLeg, prefetchLimit: candidates },
          text: { index: TEXT_INDEX, query: queryText, prefetchLimit: candidates, ...(tuning.textWeight !== undefined ? { weight: tuning.textWeight } : {}) },
          limit: candidates,
          ...(tuning.fusion === 'dbsf' ? { fusion: 'dbsf' } : { rrfK: 60 }),
        },
      },
    })
    return fromRecords(records, 'hybrid')
  }
  const { records } = await client.execute<{ records: RecordHit[] }>(scope, {
    kind: 'query',
    query: { kind: 'vector', query: { labels: [LABEL], ...vectorLeg, limit: candidates, mode: mode === 'vector-ann' ? 'ann' : 'exact' } },
  })
  return fromRecords(records, 'vector')
}

/** The hits as RetrievedChunks, read from Postgres in the website's scope; anything not live there is dropped. */
async function hydrate(db: ProjectDb, hits: Hit[], limit: number): Promise<RetrievedChunk[]> {
  if (hits.length === 0) return []
  const { rows } = await db.query<{
    chunk_id: string
    document_id: string
    content: string
    heading_context: string | null
    title: string | null
    source_url: string
    source_type: string
    content_hash: string
  }>(
    `SELECT c.id::text AS chunk_id, c.document_id::text AS document_id, c.content, c.heading_context, d.title, d.source_url, c.source_type,
            encode(c.content_hash, 'hex') AS content_hash
     FROM rag_document_chunks c
     JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id AND ${LIVE}
     WHERE c.project_id = $1 AND c.id = ANY($2::bigint[])`,
    [db.ctx.projectId, hits.map((h) => h.chunkId).filter((id) => /^\d{1,18}$/.test(id))],
  )
  const byId = new Map(rows.map((r) => [r.chunk_id, r]))
  const out: RetrievedChunk[] = []
  for (const h of hits) {
    const r = byId.get(h.chunkId)
    if (!r) continue
    out.push({
      chunkId: r.chunk_id,
      documentId: r.document_id,
      content: r.content,
      headingContext: r.heading_context,
      title: r.title,
      sourceUrl: r.source_url,
      sourceType: r.source_type,
      contentHash: r.content_hash,
      similarity: h.vectorScore,
      keywordRank: h.textScore,
      rrf: h.score,
    })
    if (out.length >= limit) break
  }
  return out
}

export function rushDbSearchProvider(client: RushDbClient, mode: RushDbMode = 'hybrid', tuning: HybridTuning = {}, name = `rushdb-${mode}`): SearchProvider {
  return {
    name,
    async search(db, space, queryVector, queryText, params) {
      const hits = await rushDbHits(client, tenantOf(db.ctx.projectId), space, queryVector, queryText, mode, params.candidates, tuning)
      return hydrate(db, hits, params.limit)
    },
  }
}
