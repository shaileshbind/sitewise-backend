import type { SpaceInfo } from '../../ai/registry'
import type { Chunk } from '../../chunking/chunker'
import type { AnyDb, PlatformDb, ProjectDb } from '../tx'

/**
 * Chunks, embedding spaces and vectors. Vector tables are chosen from the rag_embedding_spaces registry, and their
 * names are validated against a strict pattern before they are ever put into SQL; nothing from a request can name
 * a table.
 */

const SPACE_TABLE = /^rag_chunk_vectors_s[0-9]{1,3}$/

export function assertSpaceTable(name: string): string {
  if (!SPACE_TABLE.test(name)) throw new Error(`invalid embedding space table: ${name}`)
  return name
}

type SpaceRow = { id: number; provider: string; model: string; dimensions: number; model_version: string; table_name: string; status: string }
const toSpace = (r: SpaceRow): SpaceInfo & { status: string } => ({
  id: r.id,
  provider: r.provider,
  model: r.model,
  dimensions: r.dimensions,
  modelVersion: r.model_version,
  tableName: assertSpaceTable(r.table_name),
  status: r.status,
})

export async function listSpaces(db: AnyDb): Promise<(SpaceInfo & { status: string })[]> {
  const { rows } = await db.query<SpaceRow>(`SELECT id, provider, model, dimensions, model_version, table_name, status FROM rag_embedding_spaces ORDER BY id`)
  return rows.map(toSpace)
}

export async function getSpace(db: AnyDb, id: number): Promise<(SpaceInfo & { status: string }) | null> {
  const { rows } = await db.query<SpaceRow>(`SELECT id, provider, model, dimensions, model_version, table_name, status FROM rag_embedding_spaces WHERE id = $1`, [id])
  return rows[0] ? toSpace(rows[0]) : null
}

/** What gets embedded for a stored chunk (same rule as the chunker). */
export const embedTextOf = (c: { heading_context: string | null; content: string }) => (c.heading_context ? `${c.heading_context}\n\n${c.content}` : c.content)

// --- indexing ledger -----------------------------------------------------------------------------------------------

/**
 * Claims pending documents of indexable websites (active website, active or pending client) whose active embedding space can run now. A claim older than
 * `staleSeconds` (a crashed or throttled task) can be claimed again.
 */
export async function claimPendingDocuments(db: PlatformDb, limit: number, availableSpaces: number[], staleSeconds = 120): Promise<{ projectId: string; documentId: string }[]> {
  if (availableSpaces.length === 0) return []
  const { rows } = await db.query<{ project_id: string; id: string }>(
    `UPDATE rag_documents SET index_claimed_at = now()
     WHERE id IN (
       SELECT d.id FROM rag_documents d JOIN rag_websites c ON c.project_id = d.project_id JOIN rag_clients k ON k.client_id = c.client_id
       WHERE d.status = 'pending' AND c.status = 'active' AND k.status IN ('active', 'pending') AND c.active_embedding_space = ANY($2::smallint[])
         AND (d.index_claimed_at IS NULL OR d.index_claimed_at < now() - make_interval(secs => $3))
       ORDER BY d.index_claimed_at NULLS FIRST, d.id
       LIMIT $1 FOR UPDATE OF d SKIP LOCKED)
     RETURNING project_id, id::text`,
    [limit, availableSpaces, staleSeconds],
  )
  return rows.map((r) => ({ projectId: r.project_id, documentId: r.id }))
}

export type DocumentForIndex = {
  id: string
  status: string
  title: string | null
  body: string
  sourceType: 'website' | 'payload'
  sourceUrl: string
  language: string | null
  contentHash: Buffer
  indexAttempts: number
  currentVersion: number
  liveGeneration: number | null
  buildGeneration: number | null
  buildVersion: number | null
}

export async function loadDocumentForIndex(db: ProjectDb, documentId: string, opts: { forUpdate?: boolean } = {}): Promise<DocumentForIndex | null> {
  const { rows } = await db.query<{
    id: string
    status: string
    title: string | null
    body: string
    source_type: 'website' | 'payload'
    source_url: string
    language: string | null
    content_hash: Buffer
    index_attempts: number
    current_version: number
    live_generation: number | null
    build_generation: number | null
    build_version: number | null
  }>(
    `SELECT id::text, status, title, body, source_type, source_url, language, content_hash, index_attempts,
            current_version, live_generation, build_generation, build_version
     FROM rag_documents WHERE project_id = $1 AND id = $2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [db.ctx.projectId, documentId],
  )
  const r = rows[0]
  return r
    ? {
        id: r.id,
        status: r.status,
        title: r.title,
        body: r.body,
        sourceType: r.source_type,
        sourceUrl: r.source_url,
        language: r.language,
        contentHash: r.content_hash,
        indexAttempts: r.index_attempts,
        currentVersion: r.current_version,
        liveGeneration: r.live_generation,
        buildGeneration: r.build_generation,
        buildVersion: r.build_version,
      }
    : null
}

/** Chunk hashes of the document's unfinished build, in order (to resume it instead of starting over). */
export async function buildChunkHashes(db: ProjectDb, doc: DocumentForIndex): Promise<string[]> {
  if (doc.buildGeneration === null) return []
  const { rows } = await db.query<{ h: string }>(
    `SELECT encode(content_hash, 'hex') AS h FROM rag_document_chunks WHERE project_id = $1 AND document_id = $2 AND generation = $3 ORDER BY chunk_index`,
    [db.ctx.projectId, doc.id, doc.buildGeneration],
  )
  return rows.map((r) => r.h)
}

/**
 * Starts a new index generation for the document's current version (ADR-045). Chunks of earlier unfinished builds
 * are dropped; the live generation stays and keeps serving searches; the new chunks are stored under the next
 * generation number and the build is recorded on the document. Vectors are filled afterwards, reusing stored ones
 * by content hash (reuseVectorsByHash), so unchanged chunks cost no provider call. Returns the generation.
 */
export async function startBuild(db: ProjectDb, doc: DocumentForIndex, chunks: Chunk[], tsConfig: string): Promise<number> {
  await db.query(`DELETE FROM rag_document_chunks WHERE project_id = $1 AND document_id = $2 AND generation IS DISTINCT FROM $3`, [
    db.ctx.projectId,
    doc.id,
    doc.liveGeneration,
  ])
  // Numbers only go up (a discarded build's number is never reused), so a stale task can't mistake a new build for its own.
  const generation = Math.max(doc.liveGeneration ?? 0, doc.buildGeneration ?? 0) + 1
  if (chunks.length) {
    await db.query(
      `INSERT INTO rag_document_chunks (project_id, document_id, generation, chunk_index, content, heading_context, title, source_type, source_url,
                                        content_hash, token_estimate, ts_config)
       SELECT $1, $2, $3, u.idx, u.content, nullif(u.heading, ''), $4, $5, $6, u.hash, u.tokens, $7::regconfig
       FROM unnest($8::int[], $9::text[], $10::text[], $11::bytea[], $12::int[]) AS u(idx, content, heading, hash, tokens)
       ORDER BY u.idx`,
      [
        db.ctx.projectId,
        doc.id,
        generation,
        doc.title,
        doc.sourceType,
        doc.sourceUrl,
        tsConfig,
        chunks.map((c) => c.index),
        chunks.map((c) => c.content),
        chunks.map((c) => c.headingContext),
        chunks.map((c) => c.contentHash),
        chunks.map((c) => c.tokenEstimate),
      ],
    )
  }
  await db.query(`UPDATE rag_documents SET build_generation = $3, build_version = current_version WHERE project_id = $1 AND id = $2`, [
    db.ctx.projectId,
    doc.id,
    generation,
  ])
  return generation
}

/** Stores vectors (pgvector text form) for chunks of the context project. */
export async function insertVectors(db: ProjectDb, space: SpaceInfo, rows: { chunkId: string; vector: string }[]): Promise<void> {
  if (rows.length === 0) return
  const t = assertSpaceTable(space.tableName)
  await db.query(
    `INSERT INTO ${t} (chunk_id, project_id, embedding, embedding_model, embedding_dimensions, model_version)
     SELECT u.id, $1, u.v::vector, $2, $3, $4 FROM unnest($5::bigint[], $6::text[]) AS u(id, v)
     ON CONFLICT (chunk_id) DO NOTHING`,
    [db.ctx.projectId, space.model, space.dimensions, space.modelVersion, rows.map((r) => r.chunkId), rows.map((r) => r.vector)],
  )
}

/**
 * Exact-duplicate chunks (the same boilerplate on many pages) reuse a vector already stored for the same text in
 * this project instead of calling the provider again. Returns how many were filled.
 */
export async function reuseVectorsByHash(db: ProjectDb, space: SpaceInfo, documentId: string | null): Promise<number> {
  const t = assertSpaceTable(space.tableName)
  const r = await db.query(
    `INSERT INTO ${t} (chunk_id, project_id, embedding, embedding_model, embedding_dimensions, model_version)
     SELECT DISTINCT ON (c.id) c.id, c.project_id, v.embedding, v.embedding_model, v.embedding_dimensions, v.model_version
     FROM rag_document_chunks c
     JOIN rag_document_chunks c2 ON c2.project_id = c.project_id AND c2.content_hash = c.content_hash AND c2.id <> c.id
     JOIN ${t} v ON v.project_id = c2.project_id AND v.chunk_id = c2.id AND v.model_version = $3
     WHERE c.project_id = $1 AND ($2::bigint IS NULL OR c.document_id = $2)
       AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.chunk_id = c.id)
     ON CONFLICT (chunk_id) DO NOTHING`,
    [db.ctx.projectId, documentId, space.modelVersion],
  )
  return r.rowCount ?? 0
}

export type ChunkToEmbed = { id: string; text: string; tokens: number }

/** Chunks (of one document, or the whole project) that have no vector in `space` yet. */
export async function chunksMissingVectors(db: ProjectDb, space: SpaceInfo, documentId: string | null, limit: number): Promise<ChunkToEmbed[]> {
  const t = assertSpaceTable(space.tableName)
  const { rows } = await db.query<{ id: string; content: string; heading_context: string | null; token_estimate: number }>(
    `SELECT c.id::text, c.content, c.heading_context, c.token_estimate FROM rag_document_chunks c
     WHERE c.project_id = $1 AND ($2::bigint IS NULL OR c.document_id = $2)
       AND NOT EXISTS (SELECT 1 FROM ${t} v WHERE v.chunk_id = c.id)
     ORDER BY c.document_id, c.chunk_index LIMIT $3`,
    [db.ctx.projectId, documentId, limit],
  )
  return rows.map((r) => ({ id: r.id, text: embedTextOf(r), tokens: r.token_estimate }))
}

/**
 * Makes a finished build live, in one transaction: the document switches to the new generation and the chunks of
 * every other generation go (their vectors cascade). Only if the build is still the document's latest content; a
 * document that changed meanwhile stays pending and its next run builds the newer version.
 */
export async function completeBuild(db: ProjectDb, documentId: string, generation: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE rag_documents SET live_generation = build_generation, live_version = build_version, build_generation = NULL, build_version = NULL,
       status = 'indexed', last_indexed_at = now(), index_claimed_at = NULL, index_attempts = 0, error = NULL, updated_at = now()
     WHERE project_id = $1 AND id = $2 AND status = 'pending' AND build_generation = $3 AND build_version = current_version`,
    [db.ctx.projectId, documentId, generation],
  )
  if (!rowCount) return false
  await db.query(`DELETE FROM rag_document_chunks WHERE project_id = $1 AND document_id = $2 AND generation <> $3`, [db.ctx.projectId, documentId, generation])
  return true
}

/** A failed attempt: retried later (the claim expires) until `maxAttempts`, then the document is marked failed. */
export async function markIndexFailure(db: ProjectDb, documentId: string, error: string, opts: { permanent: boolean; maxAttempts: number }): Promise<'retry' | 'failed'> {
  const { rows } = await db.query<{ status: string }>(
    `UPDATE rag_documents SET index_attempts = index_attempts + 1,
       status = CASE WHEN $4 OR index_attempts + 1 >= $5 THEN 'failed' ELSE status END,
       error = $3, index_claimed_at = CASE WHEN $4 OR index_attempts + 1 >= $5 THEN NULL ELSE now() END, updated_at = now()
     WHERE project_id = $1 AND id = $2 AND status = 'pending'
     RETURNING status`,
    [db.ctx.projectId, documentId, error.slice(0, 1000), opts.permanent, opts.maxAttempts],
  )
  return rows[0]?.status === 'failed' ? 'failed' : 'retry'
}

export async function releaseIndexClaim(db: ProjectDb, documentId: string): Promise<void> {
  await db.query(`UPDATE rag_documents SET index_claimed_at = NULL WHERE project_id = $1 AND id = $2`, [db.ctx.projectId, documentId])
}

// --- re-embedding (model change) -------------------------------------------------------------------------------------

/**
 * Switches the project's active space once every chunk has a vector in the target space; atomic. A calibrated
 * similarity threshold belongs to the old model's score scale, so it is cleared until the website is recalibrated.
 */
export async function completeReembedIfReady(db: ProjectDb, target: SpaceInfo): Promise<boolean> {
  const t = assertSpaceTable(target.tableName)
  const { rows } = await db.query<{ chunks: number; vectors: number }>(
    `SELECT (SELECT count(*)::int FROM rag_document_chunks WHERE project_id = $1) AS chunks,
            (SELECT count(*)::int FROM ${t} WHERE project_id = $1) AS vectors`,
    [db.ctx.projectId],
  )
  const { chunks, vectors } = rows[0]!
  if (vectors < chunks) return false
  const r = await db.query(
    `UPDATE rag_websites SET active_embedding_space = $2, reembed_target_space = NULL,
            retrieval_config = retrieval_config - 'similarityThreshold', updated_at = now()
     WHERE project_id = $1 AND reembed_target_space = $2`,
    [db.ctx.projectId, target.id],
  )
  return (r.rowCount ?? 0) > 0
}

export async function requestReindex(db: PlatformDb, projectId: string, documentId?: string): Promise<number> {
  const r = await db.query(
    `UPDATE rag_documents SET status = 'pending', index_attempts = 0, index_claimed_at = NULL, error = NULL, build_version = NULL, updated_at = now()
     WHERE project_id = $1 AND ($2::bigint IS NULL OR id = $2) AND status IN ('indexed', 'failed', 'pending')`,
    [projectId, documentId ?? null],
  )
  return r.rowCount ?? 0
}

// --- usage ---------------------------------------------------------------------------------------------------------

/** Who caused an AI call (PLAN_V2 §13): the kind of key, the admin playground, or indexing. */
export type UsageVia = 'secret' | 'publishable' | 'token' | 'playground' | 'indexing'

/**
 * One AI call. inputTokens/outputTokens are only what the provider reported (null = not reported); our own
 * estimate goes in estimatedInputTokens, so nothing is presented as reported when it wasn't.
 */
export async function recordUsage(
  db: ProjectDb,
  u: {
    kind: 'embed_document' | 'embed_query' | 'generate' | 'rewrite_query'
    provider: string
    model: string
    requests: number
    inputTokens: number | null
    outputTokens?: number | null
    estimatedInputTokens?: number | null
    credentialId?: string | null
    via: UsageVia
  },
): Promise<void> {
  await db.query(
    `INSERT INTO rag_usage_events (project_id, kind, provider, model, requests, input_tokens, output_tokens, estimated_input_tokens, credential_id, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [db.ctx.projectId, u.kind, u.provider, u.model, u.requests, u.inputTokens, u.outputTokens ?? null, u.estimatedInputTokens ?? null, u.credentialId ?? null, u.via],
  )
}

// --- admin views ---------------------------------------------------------------------------------------------------

export async function indexStatus(db: PlatformDb, projectId: string) {
  const docs = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM rag_documents WHERE project_id = $1 GROUP BY status`, [projectId])
  // Live chunks only: an unfinished build's chunks don't serve searches yet.
  const chunks = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM rag_document_chunks c JOIN rag_documents d ON d.project_id = c.project_id AND d.id = c.document_id
     WHERE c.project_id = $1 AND c.generation = d.live_generation`,
    [projectId],
  )
  const client = await db.query<{ active_embedding_space: number; reembed_target_space: number | null }>(
    `SELECT active_embedding_space, reembed_target_space FROM rag_websites WHERE project_id = $1`,
    [projectId],
  )
  const vectors: Record<string, number> = {}
  for (const space of await listSpaces(db)) {
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${assertSpaceTable(space.tableName)} WHERE project_id = $1`, [projectId])
    vectors[String(space.id)] = rows[0]!.n
  }
  return {
    documents: Object.fromEntries(docs.rows.map((r) => [r.status, r.n])),
    chunks: chunks.rows[0]!.n,
    vectorsBySpace: vectors,
    activeEmbeddingSpace: client.rows[0]?.active_embedding_space ?? null,
    reembedTargetSpace: client.rows[0]?.reembed_target_space ?? null,
  }
}

export async function listChunksOfDocument(db: PlatformDb, documentId: string) {
  const { rows } = await db.query<{ id: string; chunk_index: number; heading_context: string | null; content: string; token_estimate: number; ts_config: string }>(
    `SELECT c.id::text, c.chunk_index, c.heading_context, c.content, c.token_estimate, c.ts_config::text
     FROM rag_document_chunks c JOIN rag_documents d ON d.project_id = c.project_id AND d.id = c.document_id
     WHERE c.document_id = $1 AND c.generation = coalesce(d.live_generation, d.build_generation) ORDER BY c.chunk_index`,
    [documentId],
  )
  return rows.map((r) => ({ id: r.id, index: r.chunk_index, headingContext: r.heading_context, content: r.content, tokenEstimate: r.token_estimate, textSearchConfig: r.ts_config }))
}
