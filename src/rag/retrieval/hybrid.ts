import { toVectorLiteral } from '../ai/embeddings'
import type { SpaceInfo } from '../ai/registry'
import { assertSpaceTable } from '../db/repositories/chunks'
import type { ProjectDb } from '../db/tx'

/**
 * Hybrid retrieval (section 10, step 4): vector similarity and PostgreSQL full-text search in ONE statement, merged
 * by reciprocal rank fusion (k = 60). Pure vectors miss exact names and product codes; full text misses paraphrases.
 *
 * Tenant isolation, layer 3: `project_id = $1` filters every relation inside the statement (and RLS filters again).
 * Vectors of other clients are never fetched, so nothing is filtered in memory. Only the live generation of each page
 * counts (a page being re-indexed keeps answering from its previous version; removed and superseded pages don't),
 * and only the project's active embedding space is read, so vectors from two models never mix.
 *
 * pgvector 0.8 iterative index scans keep a restrictive project filter from starving the HNSW result
 * (relaxed_order, re-sorted in the outer query; max_scan_tuples bounds the work).
 */

export type RetrievedChunk = {
  chunkId: string
  documentId: string
  content: string
  headingContext: string | null
  title: string | null
  sourceUrl: string
  sourceType: string
  contentHash: string
  similarity: number | null
  keywordRank: number | null
  rrf: number
}

export type HybridParams = { candidates: number; limit: number; textSearchConfigs: string[] }

const TS_CONFIGS = new Set(['simple', 'english', 'french', 'german', 'spanish', 'italian', 'portuguese', 'dutch'])

/**
 * The exact SQL, exported so tests can EXPLAIN it.
 *
 * The query vector ($2) and the tsquery are written directly into each scan, not joined in from a CTE: pgvector
 * can use the HNSW index only when ORDER BY compares against a constant or parameter, and the GIN index likewise
 * needs the tsquery as an expression, not a joined column (verified with EXPLAIN; see docs/rag/RETRIEVAL.md).
 */
export function hybridSql(space: SpaceInfo, configCount: number): string {
  const vectors = assertSpaceTable(space.tableName)
  const tsq = `(${Array.from({ length: configCount }, (_, i) => `websearch_to_tsquery($${6 + i}::regconfig, $3)`).join(' || ')})`
  return /* sql */ `
WITH vec AS MATERIALIZED (
  SELECT s.chunk_id, s.dist, row_number() OVER (ORDER BY s.dist) AS r
  FROM (SELECT v.chunk_id, v.embedding <=> $2::vector AS dist
        FROM ${vectors} v
        WHERE v.project_id = $1
        ORDER BY v.embedding <=> $2::vector
        LIMIT $4) s
),
kw AS MATERIALIZED (
  SELECT s.id AS chunk_id, s.rank, row_number() OVER (ORDER BY s.rank DESC) AS r
  FROM (SELECT c.id, ts_rank_cd(c.tsv, ${tsq}) AS rank
        FROM rag_document_chunks c
        WHERE c.project_id = $1 AND c.tsv @@ ${tsq}
        ORDER BY rank DESC
        LIMIT $4) s
),
fused AS (
  SELECT chunk_id, sum(1.0 / (60 + r)) AS rrf
  FROM (SELECT chunk_id, r FROM vec UNION ALL SELECT chunk_id, r FROM kw) u
  GROUP BY chunk_id
)
SELECT c.id::text AS chunk_id, c.document_id::text AS document_id, c.content, c.heading_context, d.title, d.source_url,
       c.source_type, encode(c.content_hash, 'hex') AS content_hash,
       1 - vec.dist AS similarity, kw.rank AS keyword_rank, f.rrf
FROM fused f
JOIN rag_document_chunks c ON c.project_id = $1 AND c.id = f.chunk_id
JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id
  AND c.generation = d.live_generation AND d.status IN ('indexed', 'pending', 'failed')
LEFT JOIN vec ON vec.chunk_id = f.chunk_id
LEFT JOIN kw ON kw.chunk_id = f.chunk_id
ORDER BY f.rrf DESC, c.id
LIMIT $5`
}

export async function hybridSearch(db: ProjectDb, space: SpaceInfo, queryVector: number[], queryText: string, p: HybridParams): Promise<RetrievedChunk[]> {
  const configs = [...new Set(p.textSearchConfigs.filter((c) => TS_CONFIGS.has(c)))]
  if (configs.length === 0) configs.push('simple')
  await db.query(`SET LOCAL hnsw.ef_search = 100`)
  await db.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
  await db.query(`SET LOCAL hnsw.max_scan_tuples = 20000`)
  const { rows } = await db.query<{
    chunk_id: string
    document_id: string
    content: string
    heading_context: string | null
    title: string | null
    source_url: string
    source_type: string
    content_hash: string
    similarity: number | null
    keyword_rank: number | null
    rrf: string
  }>(hybridSql(space, configs.length), [db.ctx.projectId, toVectorLiteral(queryVector), queryText, p.candidates, p.limit, ...configs])
  return rows.map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    content: r.content,
    headingContext: r.heading_context,
    title: r.title,
    sourceUrl: r.source_url,
    sourceType: r.source_type,
    contentHash: r.content_hash,
    similarity: r.similarity === null ? null : Number(r.similarity),
    keywordRank: r.keyword_rank === null ? null : Number(r.keyword_rank),
    rrf: Number(r.rrf),
  }))
}

/** Full-text configurations in use for a project's chunks (usually one). */
export async function projectTextConfigs(db: ProjectDb): Promise<string[]> {
  const { rows } = await db.query<{ cfg: string }>(
    `SELECT DISTINCT ts_config::text AS cfg FROM rag_document_chunks WHERE project_id = $1 LIMIT 4`,
    [db.ctx.projectId],
  )
  return rows.map((r) => r.cfg)
}

/** Word-trigram shingles for near-duplicate detection. */
function shingles(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const out = new Set<string>()
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`)
  return out
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

/**
 * Post-processing (step 4–5): drop exact and near duplicates (the same text on several pages), keep at most
 * `perDocument` chunks from one document so one page can't fill the context, and keep the best `topK`.
 */
export function selectChunks(chunks: RetrievedChunk[], o: { perDocument: number; topK: number; nearDuplicate?: number }): RetrievedChunk[] {
  const picked: RetrievedChunk[] = []
  const seenHashes = new Set<string>()
  const pickedShingles: Set<string>[] = []
  const perDoc = new Map<string, number>()
  for (const c of chunks) {
    if (picked.length >= o.topK) break
    if (seenHashes.has(c.contentHash)) continue
    if ((perDoc.get(c.documentId) ?? 0) >= o.perDocument) continue
    const sh = shingles(c.content)
    if (pickedShingles.some((p) => jaccard(p, sh) >= (o.nearDuplicate ?? 0.9))) continue
    picked.push(c)
    seenHashes.add(c.contentHash)
    pickedShingles.push(sh)
    perDoc.set(c.documentId, (perDoc.get(c.documentId) ?? 0) + 1)
  }
  return picked
}
