import type { PlatformDb, ProjectDb } from '../tx'

/** rag_documents: one row per indexed page or CMS record, always within the context project. */

export type DocumentStatus = 'pending' | 'indexed' | 'superseded' | 'tombstoned' | 'failed'

export type WebsiteDocState = {
  id: string
  contentHash: Buffer
  status: DocumentStatus
  etag: string | null
  lastModified: string | null
  lastFetchedAt: Date | null
  missCount: number
}

export async function findWebsiteDocument(db: ProjectDb, normalizedUrl: string, opts: { forUpdate?: boolean } = {}): Promise<WebsiteDocState | null> {
  const { rows } = await db.query<{
    id: string
    content_hash: Buffer
    status: DocumentStatus
    http_etag: string | null
    http_last_modified: string | null
    last_fetched_at: Date | null
    miss_count: number
  }>(
    `SELECT id::text, content_hash, status, http_etag, http_last_modified, last_fetched_at, miss_count FROM rag_documents
     WHERE project_id = $1 AND source_type = 'website' AND normalized_url = $2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [db.ctx.projectId, normalizedUrl],
  )
  const r = rows[0]
  return r
    ? {
        id: r.id,
        contentHash: r.content_hash,
        status: r.status,
        etag: r.http_etag,
        lastModified: r.http_last_modified,
        lastFetchedAt: r.last_fetched_at,
        missCount: r.miss_count,
      }
    : null
}

export type WebsitePage = {
  sourceId: string
  normalizedUrl: string
  sourceUrl: string
  title: string | null
  language: string | null
  body: string
  metadata: Record<string, unknown>
  contentHash: Buffer
  etag: string | null
  lastModified: string | null
  crawlJobId: string
}

/**
 * Inserts or updates a crawled page. Unchanged content keeps its status (no re-indexing); changed content, or a page
 * that comes back after being tombstoned, goes to 'pending' for chunking. A page superseded by a CMS record stays
 * superseded (the CMS copy wins, section 7).
 */
export async function upsertWebsiteDocument(db: ProjectDb, p: WebsitePage): Promise<{ id: string; changed: boolean }> {
  const { rows } = await db.query<{ id: string; changed: boolean }>(
    `WITH prev AS (
       SELECT content_hash, status FROM rag_documents
       WHERE project_id = $1 AND source_type = 'website' AND normalized_url = $3
     )
     INSERT INTO rag_documents (project_id, source_id, source_type, source_url, normalized_url, title, language, body, metadata,
                                content_hash, http_etag, http_last_modified, status, last_seen_crawl_id, last_fetched_at)
     VALUES ($1, $2, 'website', $4, $3, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, now())
     ON CONFLICT (project_id, normalized_url) WHERE source_type = 'website' DO UPDATE SET
       source_url = EXCLUDED.source_url,
       title = EXCLUDED.title,
       language = EXCLUDED.language,
       body = EXCLUDED.body,
       metadata = EXCLUDED.metadata,
       content_hash = EXCLUDED.content_hash,
       http_etag = EXCLUDED.http_etag,
       http_last_modified = EXCLUDED.http_last_modified,
       status = CASE
         WHEN rag_documents.status = 'superseded' THEN 'superseded'
         WHEN rag_documents.content_hash = EXCLUDED.content_hash AND rag_documents.status IN ('pending', 'indexed') THEN rag_documents.status
         ELSE 'pending' END,
       tombstoned_at = NULL,
       miss_count = 0,
       error = NULL,
       last_seen_crawl_id = EXCLUDED.last_seen_crawl_id,
       last_fetched_at = now(),
       updated_at = now()
     RETURNING id::text,
       NOT EXISTS (SELECT 1 FROM prev WHERE prev.content_hash = $9 AND prev.status IN ('pending', 'indexed', 'superseded')) AS changed`,
    [
      db.ctx.projectId,
      p.sourceId,
      p.normalizedUrl,
      p.sourceUrl,
      p.title,
      p.language,
      p.body,
      p.metadata,
      p.contentHash,
      p.etag,
      p.lastModified,
      p.crawlJobId,
    ],
  )
  return rows[0]!
}

/** The page was confirmed unchanged (304, or sitemap lastmod not newer): it counts as seen in this crawl. */
export async function markDocumentSeen(db: ProjectDb, documentId: string, crawlJobId: string, opts: { fetched: boolean }): Promise<void> {
  await db.query(
    `UPDATE rag_documents SET last_seen_crawl_id = $3, miss_count = 0,
       last_fetched_at = CASE WHEN $4 THEN now() ELSE last_fetched_at END, updated_at = now()
     WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, documentId, crawlJobId, opts.fetched],
  )
}

/**
 * A page that is gone (404/410, noindex, or not found by a complete crawl): hidden from search at once (tombstoned),
 * and deleted only after `threshold` consecutive misses, so one transient error can't wipe content.
 * Returns 'deleted' | 'tombstoned' | null (no such document).
 */
export async function recordMiss(db: ProjectDb, documentId: string, threshold: number, seenByCrawlId: string | null = null): Promise<'deleted' | 'tombstoned' | null> {
  // A page found gone by this crawl counts as seen by it, so the end-of-crawl sweep doesn't count the same miss twice.
  const { rows } = await db.query<{ miss_count: number }>(
    `UPDATE rag_documents SET miss_count = miss_count + 1, status = 'tombstoned', tombstoned_at = coalesce(tombstoned_at, now()),
       last_seen_crawl_id = coalesce($3, last_seen_crawl_id), updated_at = now()
     WHERE project_id = $1 AND id = $2 AND status <> 'superseded'
     RETURNING miss_count`,
    [db.ctx.projectId, documentId, seenByCrawlId],
  )
  if (!rows[0]) return null
  if (rows[0].miss_count >= threshold) {
    await db.query(`DELETE FROM rag_documents WHERE project_id = $1 AND id = $2`, [db.ctx.projectId, documentId])
    return 'deleted'
  }
  return 'tombstoned'
}

/** After a complete (not truncated, not cancelled) crawl: website documents it didn't see get one miss each. */
export async function missUnseenWebsiteDocuments(db: ProjectDb, crawlJobId: string, threshold: number): Promise<{ tombstoned: number; deleted: number }> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id::text FROM rag_documents
     WHERE project_id = $1 AND source_type = 'website' AND status <> 'superseded'
       AND (last_seen_crawl_id IS DISTINCT FROM $2)`,
    [db.ctx.projectId, crawlJobId],
  )
  let tombstoned = 0
  let deleted = 0
  for (const r of rows) {
    const outcome = await recordMiss(db, r.id, threshold)
    if (outcome === 'deleted') deleted++
    else if (outcome === 'tombstoned') tombstoned++
  }
  return { tombstoned, deleted }
}

export type DocumentSummary = {
  id: string
  sourceType: string
  sourceUrl: string
  title: string | null
  status: DocumentStatus
  language: string | null
  bodyChars: number
  chunkCount: number
  missCount: number
  lastFetchedAt: string | null
  lastIndexedAt: string | null
  updatedAt: string
}

export async function listDocuments(
  db: PlatformDb,
  projectId: string,
  f: { status?: DocumentStatus; q?: string; limit: number; offset: number },
): Promise<{ items: DocumentSummary[]; total: number }> {
  const values: unknown[] = [projectId]
  const where = ['project_id = $1']
  if (f.status) {
    values.push(f.status)
    where.push(`status = $${values.length}`)
  }
  if (f.q) {
    values.push(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
    where.push(`(title ILIKE $${values.length} OR source_url ILIKE $${values.length})`)
  }
  const total = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_documents WHERE ${where.join(' AND ')}`, values)
  values.push(f.limit, f.offset)
  const { rows } = await db.query<{
    id: string
    source_type: string
    source_url: string
    title: string | null
    status: DocumentStatus
    language: string | null
    body_chars: number
    chunk_count: number
    miss_count: number
    last_fetched_at: Date | null
    last_indexed_at: Date | null
    updated_at: Date
  }>(
    `SELECT id::text, source_type, source_url, title, status, language, length(body) AS body_chars,
            (SELECT count(*)::int FROM rag_document_chunks c WHERE c.project_id = rag_documents.project_id AND c.document_id = rag_documents.id) AS chunk_count,
            miss_count, last_fetched_at,
            last_indexed_at, updated_at
     FROM rag_documents WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  )
  return {
    total: total.rows[0]!.n,
    items: rows.map((r) => ({
      id: r.id,
      sourceType: r.source_type,
      sourceUrl: r.source_url,
      title: r.title,
      status: r.status,
      language: r.language,
      bodyChars: r.body_chars,
      chunkCount: r.chunk_count,
      missCount: r.miss_count,
      lastFetchedAt: r.last_fetched_at?.toISOString() ?? null,
      lastIndexedAt: r.last_indexed_at?.toISOString() ?? null,
      updatedAt: r.updated_at.toISOString(),
    })),
  }
}

export async function getDocument(db: PlatformDb, documentId: string): Promise<(DocumentSummary & { projectId: string; body: string; metadata: Record<string, unknown> }) | null> {
  const { rows } = await db.query<{
    id: string
    project_id: string
    source_type: string
    source_url: string
    title: string | null
    status: DocumentStatus
    language: string | null
    body: string
    metadata: Record<string, unknown>
    chunk_count: number
    miss_count: number
    last_fetched_at: Date | null
    last_indexed_at: Date | null
    updated_at: Date
  }>(
    `SELECT id::text, project_id, source_type, source_url, title, status, language, body, metadata,
            (SELECT count(*)::int FROM rag_document_chunks c WHERE c.project_id = rag_documents.project_id AND c.document_id = rag_documents.id) AS chunk_count,
            miss_count, last_fetched_at,
            last_indexed_at, updated_at
     FROM rag_documents WHERE id = $1`,
    [documentId],
  )
  const r = rows[0]
  if (!r) return null
  return {
    id: r.id,
    projectId: r.project_id,
    sourceType: r.source_type,
    sourceUrl: r.source_url,
    title: r.title,
    status: r.status,
    language: r.language,
    body: r.body,
    bodyChars: r.body.length,
    chunkCount: r.chunk_count,
    metadata: r.metadata,
    missCount: r.miss_count,
    lastFetchedAt: r.last_fetched_at?.toISOString() ?? null,
    lastIndexedAt: r.last_indexed_at?.toISOString() ?? null,
    updatedAt: r.updated_at.toISOString(),
  }
}
