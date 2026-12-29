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
  /** The page's meta description, for a source preview when the passage has no sentence of its own. */
  pageDescription?: string | null
  /** The page's own canonical URL, even on another host (public source links, domain/siteProfile.ts). */
  canonicalUrl?: string | null
  /** The kind of page (crawler/pageFacts.ts), null for CMS records and pages read before it was stored. */
  pageType?: string | null
  /** The passage's index within its page. */
  chunkIndex?: number
}

export type HybridParams = { candidates: number; limit: number; textSearchConfigs: string[] }

const TS_CONFIGS = new Set(['simple', 'english', 'french', 'german', 'spanish', 'italian', 'portuguese', 'dutch'])

/**
 * The exact SQL, exported so tests can EXPLAIN it.
 *
 * The query vector ($2) is written directly into the vector scan, not joined in from a CTE: pgvector can use the
 * HNSW index only when ORDER BY compares against a constant or parameter (verified with EXPLAIN; see
 * docs/rag/RETRIEVAL.md).
 *
 * The keyword leg matches ANY word of the question, weighted by how rare the word is on this website (BM25's IDF):
 * a natural question carries words like "campaign" or the site's own name that most pages share, and requiring every
 * word (websearch_to_tsquery) missed the one passage naming "VISA" and "Cyrus Broacha". A word of four letters or more
 * also matches the words it begins ("founded" → "found…" → "Founder", "Co-founder"), which stemming alone keeps apart.
 * Ties go to the chunk where
 * the words sit closest together (half of ts_rank_cd). Each word is looked up in its own LATERAL scan, so it reaches
 * the GIN index as a parameter; words on more than half of the chunks are left out. On a client's staging site (107
 * pages, 214 generated queries) the first chunk came from the right page for 89.7% of natural questions and 86.9% of
 * keyword searches, against 86.0% and 84.1% with all words required (ADR-068).
 */
export function hybridSql(space: SpaceInfo, configCount: number): string {
  const vectors = assertSpaceTable(space.tableName)
  const lexemes = Array.from({ length: configCount }, (_, i) => `SELECT lexeme FROM unnest(to_tsvector($${6 + i}::regconfig, $3))`).join(' UNION ')
  return /* sql */ `
WITH n AS MATERIALIZED (
  SELECT count(*)::float8 AS total FROM rag_document_chunks WHERE project_id = $1
),
terms AS MATERIALIZED (
  SELECT x.q, ln(1 + (n.total - d.df + 0.5) / (d.df + 0.5)) AS idf
  FROM (SELECT DISTINCT CASE WHEN length(w.lexeme) >= 4 THEN to_tsquery('simple', quote_literal(w.lexeme) || ':*')
                             ELSE plainto_tsquery('simple', w.lexeme) END AS q
        FROM (${lexemes}) w) x
  CROSS JOIN n
  CROSS JOIN LATERAL (SELECT count(*)::float8 AS df FROM rag_document_chunks c WHERE c.project_id = $1 AND c.tsv @@ x.q) d
  WHERE numnode(x.q) > 0 AND d.df > 0 AND d.df <= greatest(5, n.total * 0.5)
),
vec AS MATERIALIZED (
  SELECT s.chunk_id, s.dist, row_number() OVER (ORDER BY s.dist) AS r
  FROM (SELECT v.chunk_id, v.embedding <=> $2::vector AS dist
        FROM ${vectors} v
        WHERE v.project_id = $1
        ORDER BY v.embedding <=> $2::vector
        LIMIT $4) s
),
kw AS MATERIALIZED (
  SELECT s.id AS chunk_id, s.rank, row_number() OVER (ORDER BY s.rank DESC) AS r
  FROM (SELECT m.id, sum(t.idf) + 0.5 * max(ts_rank_cd(m.tsv, anyq.q)) AS rank
        FROM terms t
        CROSS JOIN (SELECT string_agg(q::text, ' | ')::tsquery AS q FROM terms) anyq
        CROSS JOIN LATERAL (SELECT c.id, c.tsv FROM rag_document_chunks c WHERE c.project_id = $1 AND c.tsv @@ t.q) m
        GROUP BY m.id
        ORDER BY rank DESC, m.id
        LIMIT $4) s
),
fused AS (
  SELECT chunk_id, sum(1.0 / (60 + r)) AS rrf
  FROM (SELECT chunk_id, r FROM vec UNION ALL SELECT chunk_id, r FROM kw) u
  GROUP BY chunk_id
)
SELECT ${CHUNK_COLUMNS},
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

/** What every retrieval statement returns about a chunk and its page (`c` the chunk, `d` its document). */
const CHUNK_COLUMNS = `c.id::text AS chunk_id, c.document_id::text AS document_id, c.chunk_index, c.content, c.heading_context, d.title, d.source_url,
       c.source_type, encode(c.content_hash, 'hex') AS content_hash, d.metadata->>'description' AS page_description,
       d.metadata->>'canonicalUrl' AS canonical_url, d.metadata->>'pageType' AS page_type`

type ChunkRow = {
  chunk_id: string
  document_id: string
  chunk_index: number
  content: string
  heading_context: string | null
  title: string | null
  source_url: string
  source_type: string
  content_hash: string
  page_description: string | null
  canonical_url: string | null
  page_type: string | null
  similarity: number | null
  keyword_rank: number | null
  rrf: string | number
}

const toChunk = (r: ChunkRow): RetrievedChunk => ({
  chunkId: r.chunk_id,
  documentId: r.document_id,
  chunkIndex: r.chunk_index,
  content: r.content,
  headingContext: r.heading_context,
  title: r.title,
  sourceUrl: r.source_url,
  sourceType: r.source_type,
  contentHash: r.content_hash,
  pageDescription: r.page_description,
  canonicalUrl: r.canonical_url,
  pageType: r.page_type,
  similarity: r.similarity === null ? null : Number(r.similarity),
  keywordRank: r.keyword_rank === null ? null : Number(r.keyword_rank),
  rrf: Number(r.rrf),
})

export async function hybridSearch(db: ProjectDb, space: SpaceInfo, queryVector: number[], queryText: string, p: HybridParams): Promise<RetrievedChunk[]> {
  const configs = [...new Set(p.textSearchConfigs.filter((c) => TS_CONFIGS.has(c)))]
  if (configs.length === 0) configs.push('simple')
  await db.query(`SET LOCAL hnsw.ef_search = 100`)
  await db.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
  await db.query(`SET LOCAL hnsw.max_scan_tuples = 20000`)
  const { rows } = await db.query<ChunkRow>(hybridSql(space, configs.length), [db.ctx.projectId, toVectorLiteral(queryVector), queryText, p.candidates, p.limit, ...configs])
  return rows.map(toChunk)
}

/** Live chunks of live pages only, as in hybridSql. */
const LIVE = `c.generation = d.live_generation AND d.status IN ('indexed', 'pending', 'failed')`

/**
 * For a list question ("which FMCG brands…"): every page with a passage containing all the filter terms, best passage
 * of each, at most `limit` pages. A ranked top-k would stop at the few closest passages; a list needs them all.
 * Matched in each chunk's own text-search configuration, so "services" finds "service".
 */
export async function pagesMatchingAll(db: ProjectDb, terms: string[], limit = 30): Promise<RetrievedChunk[]> {
  if (terms.length === 0) return []
  // Pages whose own label/value panel names a term ("Industry: FMCG", crawler/pageFacts.ts) come first: they are
  // of that kind, where a listing page only mentions it.
  const { rows } = await db.query<ChunkRow & { tagged: boolean }>(
    `SELECT * FROM (
       SELECT DISTINCT ON (c.document_id) ${CHUNK_COLUMNS}, NULL::float8 AS similarity,
              ts_rank_cd(c.tsv, plainto_tsquery(c.ts_config, $2)) AS keyword_rank, 0 AS rrf,
              EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.metadata->'facets') = 'array' THEN d.metadata->'facets' ELSE '[]' END) f,
                                    jsonb_array_elements_text(CASE WHEN jsonb_typeof(f->'values') = 'array' THEN f->'values' ELSE '[]' END) v
                      WHERE lower(v) = ANY($4::text[])) AS tagged
       FROM rag_document_chunks c
       JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id AND ${LIVE}
       WHERE c.project_id = $1 AND c.tsv @@ plainto_tsquery(c.ts_config, $2)
       ORDER BY c.document_id, ts_rank_cd(c.tsv, plainto_tsquery(c.ts_config, $2)) DESC, c.chunk_index
     ) m
     ORDER BY tagged DESC, keyword_rank DESC, document_id
     LIMIT $3`,
    [db.ctx.projectId, terms.join(' '), limit, terms.map((t) => t.toLowerCase())],
  )
  return rows.map(toChunk)
}

/**
 * For a follow-up ("what were the results of that?"): the pages the previous answer cited, two passages each, those
 * sharing most words with the question first. Only this website's live pages, as everywhere.
 */
export async function passagesOfPages(db: ProjectDb, documentIds: string[], query: string, perPage = 2): Promise<RetrievedChunk[]> {
  if (documentIds.length === 0) return []
  const { rows } = await db.query<ChunkRow>(
    `SELECT * FROM (
       SELECT ${CHUNK_COLUMNS}, NULL::float8 AS similarity, ts_rank_cd(c.tsv, x.q) AS keyword_rank, 0 AS rrf,
              row_number() OVER (PARTITION BY c.document_id ORDER BY ts_rank_cd(c.tsv, x.q) DESC, c.chunk_index) AS n
       FROM rag_document_chunks c
       JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id AND ${LIVE}
       CROSS JOIN LATERAL (
         SELECT to_tsquery(c.ts_config, coalesce(nullif(array_to_string(ARRAY(SELECT quote_literal(l) FROM unnest(tsvector_to_array(to_tsvector(c.ts_config, $3))) l), ' | '), ''), '''x''')) AS q
       ) x
       WHERE c.project_id = $1 AND c.document_id = ANY($2::bigint[])
     ) p
     WHERE n <= $4
     ORDER BY array_position($2::bigint[], document_id::bigint), n`,
    [db.ctx.projectId, documentIds, query, perPage],
  )
  return rows.map(toChunk)
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** The address of a page that lists news, posts or events: its last part names the kind ("/media/news", "/blog"). */
const LISTING_URL_RE = '/(news|newsroom|blogs?|articles?|insights|stories|events?|press|press-releases|media|media-[a-z]+|updates|announcements)/?$'

/**
 * For a question about a time ("in November 2026", "latest news"): pages published then, or naming the month in their
 * title or address. For "latest": the pages that list news and posts, which show every item with its date, then the
 * newest articles with a known date. An article without a date is no evidence of what is new, so it isn't offered as
 * such (it can still be found by the search itself). First passage of each, at most five.
 */
export async function pagesForPeriod(db: ProjectDb, period: string): Promise<RetrievedChunk[]> {
  const latest = period === 'latest'
  const [year, month] = latest ? [null, null] : period.split('-')
  const monthName = month ? MONTHS[Number(month) - 1]! : null
  const { rows } = await db.query<ChunkRow>(
    `SELECT ${CHUNK_COLUMNS}, NULL::float8 AS similarity, NULL::float8 AS keyword_rank, 0 AS rrf
     FROM rag_documents d
     JOIN rag_document_chunks c ON c.project_id = $1 AND c.document_id = d.id AND c.chunk_index = 0 AND ${LIVE}
     WHERE d.project_id = $1 AND (
       ($2::boolean AND d.metadata->>'pageType' = 'blog' AND (d.metadata->>'publishedAt' IS NOT NULL OR d.normalized_url ~* $5))
       OR ($3::text IS NOT NULL AND coalesce(d.metadata->>'publishedAt', '') LIKE $3 || '%')
       OR ($4::text IS NOT NULL AND (d.title ILIKE '%' || $4 || '%' OR d.normalized_url ILIKE '%' || $4 || '%'))
     )
     ORDER BY ($2::boolean AND d.normalized_url ~* $5) DESC, coalesce(d.metadata->>'publishedAt', d.metadata->>'modifiedAt', '') DESC, d.id DESC
     LIMIT 5`,
    [db.ctx.projectId, latest, latest ? null : month ? `${year}-${month}` : year, monthName, LISTING_URL_RE],
  )
  return rows.map(toChunk)
}

/**
 * Several ranked lists (one per search query) as one, by reciprocal rank fusion again (k = 60): a passage several
 * queries found rises. `first` lists go in front unranked (pages a list or time question must see).
 */
export function fuseRankings(lists: RetrievedChunk[][], first: RetrievedChunk[] = []): RetrievedChunk[] {
  const byId = new Map<string, { chunk: RetrievedChunk; score: number }>()
  for (const list of lists) {
    list.forEach((chunk, rank) => {
      const seen = byId.get(chunk.chunkId)
      const score = 1 / (60 + rank + 1)
      if (seen) {
        seen.score += score
        if (chunk.similarity !== null && (seen.chunk.similarity === null || chunk.similarity > seen.chunk.similarity)) seen.chunk = { ...seen.chunk, similarity: chunk.similarity }
      } else byId.set(chunk.chunkId, { chunk, score })
    })
  }
  const ranked = [...byId.values()].sort((a, b) => b.score - a.score).map(({ chunk, score }) => ({ ...chunk, rrf: score }))
  const front = first.filter((c, i) => first.findIndex((x) => x.chunkId === c.chunkId) === i)
  const frontIds = new Set(front.map((c) => c.chunkId))
  return [...front.map((c) => byId.get(c.chunkId)?.chunk ?? c), ...ranked.filter((c) => !frontIds.has(c.chunkId))]
}

/** A page this short is given to the model whole when any passage of it matches (offices, a team list, an FAQ). */
export const WHOLE_PAGE_TOKENS = 900
/** Otherwise the matching passage's section, up to this size around it. */
export const SECTION_TOKENS = 700

type PageChunk = { documentId: string; chunkIndex: number; headingContext: string | null; content: string; tokens: number; pageTokens: number }

/** The words two neighbouring passages share (the chunker's overlap), taken off the second. */
function withoutOverlap(previous: string, next: string): string {
  for (let k = Math.min(previous.length, next.length, 800); k >= 20; k--) {
    if (previous.endsWith(next.slice(0, k))) return next.slice(k).trimStart()
  }
  return next
}

/**
 * Passages joined in page order without the chunker's overlap. When they come from several sections, each section
 * starts with its heading path (without the page title) as a Markdown heading.
 */
function joinPassages(chunks: PageChunk[]): string {
  const sections = new Set(chunks.map((c) => c.headingContext))
  const out: string[] = []
  let heading: string | null | undefined
  let previous = ''
  for (const c of chunks) {
    const path = c.headingContext?.split(' > ').slice(1).join(' > ') || null
    if (sections.size > 1 && path && path !== heading) out.push(`## ${path}`)
    out.push(heading !== undefined && c.headingContext === chunks[chunks.indexOf(c) - 1]?.headingContext ? withoutOverlap(previous, c.content) : c.content)
    heading = path
    previous = c.content
  }
  return out.filter(Boolean).join('\n\n')
}

/**
 * Parent expansion (after selection): a short page is given whole, so a question about one office or one team
 * member sees the page around it; on a long page, the passage's whole section (its neighbours under the same heading,
 * up to SECTION_TOKENS). Two passages of one short page become one source. Content only grows; everything else
 * (ids, scores, URL) stays the matched passage's.
 */
export async function expandToSections(db: ProjectDb, chunks: RetrievedChunk[]): Promise<RetrievedChunk[]> {
  if (chunks.length === 0) return chunks
  const { rows } = await db.query<{ document_id: string; chunk_index: number; heading_context: string | null; content: string; token_estimate: number; page_tokens: number }>(
    `WITH pages AS (
       SELECT d.id, d.live_generation,
              (SELECT coalesce(sum(x.token_estimate), 0) FROM rag_document_chunks x
               WHERE x.project_id = $1 AND x.document_id = d.id AND x.generation = d.live_generation)::int AS page_tokens
       FROM rag_documents d WHERE d.project_id = $1 AND d.id = ANY($2::bigint[])
     )
     SELECT c.document_id::text, c.chunk_index, c.heading_context, c.content, c.token_estimate, p.page_tokens
     FROM pages p
     JOIN rag_document_chunks c ON c.project_id = $1 AND c.document_id = p.id AND c.generation = p.live_generation
     WHERE p.page_tokens <= $3 OR c.heading_context = ANY($4::text[])
     ORDER BY c.document_id, c.chunk_index`,
    [db.ctx.projectId, [...new Set(chunks.map((c) => c.documentId))], WHOLE_PAGE_TOKENS, [...new Set(chunks.map((c) => c.headingContext).filter((h): h is string => !!h))]],
  )
  const byPage = new Map<string, PageChunk[]>()
  for (const r of rows) {
    const list = byPage.get(r.document_id) ?? []
    list.push({ documentId: r.document_id, chunkIndex: r.chunk_index, headingContext: r.heading_context, content: r.content, tokens: r.token_estimate, pageTokens: r.page_tokens })
    byPage.set(r.document_id, list)
  }
  const out: RetrievedChunk[] = []
  const wholePagesGiven = new Set<string>()
  for (const chunk of chunks) {
    const page = byPage.get(chunk.documentId) ?? []
    if (page.length && page[0]!.pageTokens <= WHOLE_PAGE_TOKENS) {
      if (wholePagesGiven.has(chunk.documentId)) continue
      wholePagesGiven.add(chunk.documentId)
      if (page.length === 1) out.push(chunk)
      // Several sections: each is named inside the passage, so the matched one's section isn't the source's.
      else out.push({ ...chunk, content: joinPassages(page), headingContext: new Set(page.map((c) => c.headingContext)).size > 1 ? null : chunk.headingContext })
      continue
    }
    const section = page.filter((c) => c.headingContext === chunk.headingContext)
    const at = section.findIndex((c) => c.chunkIndex === chunk.chunkIndex)
    if (section.length <= 1 || at < 0) {
      out.push(chunk)
      continue
    }
    // Grow around the matched passage, nearest neighbours first, within the section budget.
    let lo = at
    let hi = at
    let tokens = section[at]!.tokens
    while (true) {
      const below = lo > 0 ? section[lo - 1]! : null
      const above = hi < section.length - 1 ? section[hi + 1]! : null
      const next = !below ? above : !above ? below : at - lo <= hi - at ? below : above
      if (!next || tokens + next.tokens > SECTION_TOKENS) break
      tokens += next.tokens
      if (next === below) lo--
      else hi++
    }
    out.push({ ...chunk, content: joinPassages(section.slice(lo, hi + 1)) })
  }
  return out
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
