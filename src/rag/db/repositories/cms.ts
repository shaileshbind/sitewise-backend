import type { AuthDb, PlatformDb, ProjectDb } from '../tx'

/**
 * CMS sources, sync runs, the webhook outbox and CMS documents. Worker functions take a ProjectDb; the webhook's
 * pre-authentication lookup takes an AuthDb (read-only); cross-project dispatch takes a PlatformDb.
 */

export type CmsSourceRow = {
  id: string
  publicId: string
  projectId: string
  config: unknown
  enabled: boolean
  tokenEnc: Buffer | null
  tokenKv: number | null
  webhookSecretEnc: Buffer | null
  webhookSecretKv: number | null
  lastSyncedAt: string | null
  createdAt: string
}

type SourceDbRow = {
  id: string
  public_id: string
  project_id: string
  config: unknown
  enabled: boolean
  token_enc: Buffer | null
  token_kv: number | null
  webhook_secret_enc: Buffer | null
  webhook_secret_kv: number | null
  last_synced_at: Date | null
  created_at: Date
}

const SOURCE_COLUMNS = `id::text, public_id, project_id, config, enabled, token_enc, token_kv, webhook_secret_enc, webhook_secret_kv, last_synced_at, created_at`

const toSource = (r: SourceDbRow): CmsSourceRow => ({
  id: r.id,
  publicId: r.public_id,
  projectId: r.project_id,
  config: r.config,
  enabled: r.enabled,
  tokenEnc: r.token_enc,
  tokenKv: r.token_kv,
  webhookSecretEnc: r.webhook_secret_enc,
  webhookSecretKv: r.webhook_secret_kv,
  lastSyncedAt: r.last_synced_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
})

export async function getCmsSource(db: PlatformDb | ProjectDb, projectId: string, opts: { forUpdate?: boolean } = {}): Promise<CmsSourceRow | null> {
  const { rows } = await db.query<SourceDbRow>(
    `SELECT ${SOURCE_COLUMNS} FROM rag_content_sources WHERE project_id = $1 AND kind = 'payload_remote' ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [projectId],
  )
  return rows[0] ? toSource(rows[0]) : null
}

export async function getCmsSourceById(db: ProjectDb, sourceId: string): Promise<CmsSourceRow | null> {
  const { rows } = await db.query<SourceDbRow>(
    `SELECT ${SOURCE_COLUMNS} FROM rag_content_sources WHERE project_id = $1 AND id = $2 AND kind = 'payload_remote'`,
    [db.ctx.projectId, sourceId],
  )
  return rows[0] ? toSource(rows[0]) : null
}

export type NewCmsSource = {
  config: unknown
  enabled: boolean
  token?: { enc: Buffer; kv: number }
  webhookSecret?: { enc: Buffer; kv: number }
}

export async function upsertCmsSource(db: PlatformDb, projectId: string, s: NewCmsSource): Promise<CmsSourceRow> {
  const { rows } = await db.query<SourceDbRow>(
    `INSERT INTO rag_content_sources (project_id, kind, config, enabled, token_enc, token_kv, webhook_secret_enc, webhook_secret_kv)
     VALUES ($1, 'payload_remote', $2, $3, $4, $5, $6, $7)
     ON CONFLICT (project_id) WHERE kind = 'payload_remote' DO UPDATE SET
       config = EXCLUDED.config,
       enabled = EXCLUDED.enabled,
       token_enc = coalesce(EXCLUDED.token_enc, rag_content_sources.token_enc),
       token_kv = coalesce(EXCLUDED.token_kv, rag_content_sources.token_kv),
       webhook_secret_enc = coalesce(EXCLUDED.webhook_secret_enc, rag_content_sources.webhook_secret_enc),
       webhook_secret_kv = coalesce(EXCLUDED.webhook_secret_kv, rag_content_sources.webhook_secret_kv),
       updated_at = now()
     RETURNING ${SOURCE_COLUMNS}`,
    [projectId, s.config, s.enabled, s.token?.enc ?? null, s.token?.kv ?? null, s.webhookSecret?.enc ?? null, s.webhookSecret?.kv ?? null],
  )
  return toSource(rows[0]!)
}

export async function setWebhookSecret(db: PlatformDb, sourceId: string, secret: { enc: Buffer; kv: number }): Promise<void> {
  await db.query(`UPDATE rag_content_sources SET webhook_secret_enc = $2, webhook_secret_kv = $3, updated_at = now() WHERE id = $1`, [
    sourceId,
    secret.enc,
    secret.kv,
  ])
}

export async function deleteCmsSourceRow(db: PlatformDb, sourceId: string): Promise<void> {
  await db.query(`DELETE FROM rag_content_sources WHERE id = $1 AND kind = 'payload_remote'`, [sourceId])
}

export type WebhookSource = { id: string; projectId: string; enabled: boolean; secretEnc: Buffer | null; secretKv: number | null; indexable: boolean; config: unknown }

/** Pre-authentication lookup for the webhook (scope 'auth', read only). */
export async function findSourceForWebhook(db: AuthDb, publicId: string): Promise<WebhookSource | null> {
  const { rows } = await db.query<{ id: string; project_id: string; enabled: boolean; webhook_secret_enc: Buffer | null; webhook_secret_kv: number | null; indexable: boolean; config: unknown }>(
    `SELECT s.id::text, s.project_id, s.enabled, s.webhook_secret_enc, s.webhook_secret_kv,
            (w.status = 'active' AND k.status IN ('active', 'pending')) AS indexable, s.config
     FROM rag_content_sources s JOIN rag_websites w ON w.project_id = s.project_id JOIN rag_clients k ON k.client_id = w.client_id
     WHERE s.public_id = $1 AND s.kind = 'payload_remote'`,
    [publicId],
  )
  const r = rows[0]
  return r
    ? { id: r.id, projectId: r.project_id, enabled: r.enabled, secretEnc: r.webhook_secret_enc, secretKv: r.webhook_secret_kv, indexable: r.indexable, config: r.config }
    : null
}

/** True the first time a signature is seen for this source; false for a replay. */
export async function recordNonce(db: ProjectDb, sourceId: string, nonce: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO rag_webhook_nonces (project_id, source_id, nonce) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [db.ctx.projectId, sourceId, nonce],
  )
  return rowCount === 1
}

export async function enqueueSyncRequest(db: ProjectDb, sourceId: string, collection: string, recordId: string): Promise<void> {
  await db.query(
    `INSERT INTO rag_cms_sync_requests (project_id, source_id, collection, record_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, source_id, collection, record_id) DO UPDATE SET requested_at = now()`,
    [db.ctx.projectId, sourceId, collection, recordId],
  )
}

/** Claims and removes webhook requests (outbox → queue). */
export async function claimSyncRequests(db: PlatformDb, limit: number): Promise<{ projectId: string; sourceId: string; collection: string; recordId: string }[]> {
  const { rows } = await db.query<{ project_id: string; source_id: string; collection: string; record_id: string }>(
    `DELETE FROM rag_cms_sync_requests
     WHERE (project_id, source_id, collection, record_id) IN (
       SELECT project_id, source_id, collection, record_id FROM rag_cms_sync_requests ORDER BY requested_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING project_id, source_id::text, collection, record_id`,
    [limit],
  )
  return rows.map((r) => ({ projectId: r.project_id, sourceId: r.source_id, collection: r.collection, recordId: r.record_id }))
}

export async function pruneWebhookNonces(db: PlatformDb, olderThanSeconds: number): Promise<number> {
  const r = await db.query(`DELETE FROM rag_webhook_nonces WHERE seen_at < now() - make_interval(secs => $1)`, [olderThanSeconds])
  return r.rowCount ?? 0
}

// --- sync runs -----------------------------------------------------------------------------------------------------

export type CmsRunState = 'queued' | 'running' | 'cancelled' | 'completed' | 'failed'
export type CmsRun = {
  id: string
  projectId: string
  sourceId: string
  kind: 'backfill' | 'reconcile'
  state: CmsRunState
  collections: string[]
  publishedTotal: number
  processed: number
  indexed: number
  unchanged: number
  removed: number
  failed: number
  errors: { collection: string; recordId: string | null; reason: string }[]
  pagesPending: number
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  createdBy: string
  createdAt: string
}

type RunRow = {
  id: string
  project_id: string
  source_id: string
  kind: 'backfill' | 'reconcile'
  state: CmsRunState
  collections: string[]
  published_total: number
  processed: number
  indexed: number
  unchanged: number
  removed: number
  failed: number
  errors: CmsRun['errors']
  pages_pending: number
  started_at: Date | null
  finished_at: Date | null
  error: string | null
  created_by: string
  created_at: Date
}

const RUN_COLUMNS = `id::text, project_id, source_id::text, kind, state, collections, published_total, processed, indexed, unchanged, removed,
  failed, errors, pages_pending, started_at, finished_at, error, created_by, created_at`

const toRun = (r: RunRow): CmsRun => ({
  id: r.id,
  projectId: r.project_id,
  sourceId: r.source_id,
  kind: r.kind,
  state: r.state,
  collections: r.collections,
  publishedTotal: r.published_total,
  processed: r.processed,
  indexed: r.indexed,
  unchanged: r.unchanged,
  removed: r.removed,
  failed: r.failed,
  errors: r.errors,
  pagesPending: r.pages_pending,
  startedAt: r.started_at?.toISOString() ?? null,
  finishedAt: r.finished_at?.toISOString() ?? null,
  error: r.error,
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
})

export async function insertCmsRun(
  db: PlatformDb | ProjectDb,
  r: { projectId: string; sourceId: string; kind: 'backfill' | 'reconcile'; collections: string[]; createdBy: string },
): Promise<CmsRun> {
  const { rows } = await db.query<RunRow>(
    `INSERT INTO rag_cms_sync_runs (project_id, source_id, kind, collections, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING ${RUN_COLUMNS}`,
    [r.projectId, r.sourceId, r.kind, r.collections, r.createdBy],
  )
  return toRun(rows[0]!)
}

export async function getCmsRun(db: ProjectDb, runId: string, opts: { forUpdate?: boolean } = {}): Promise<CmsRun | null> {
  const { rows } = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM rag_cms_sync_runs WHERE project_id = $1 AND id = $2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [db.ctx.projectId, runId],
  )
  return rows[0] ? toRun(rows[0]) : null
}

export async function listCmsRuns(db: PlatformDb, projectId: string, limit: number): Promise<CmsRun[]> {
  const { rows } = await db.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM rag_cms_sync_runs WHERE project_id = $1 ORDER BY id DESC LIMIT $2`, [projectId, limit])
  return rows.map(toRun)
}

/** Claims queued runs, marks them running with one pending page per collection. */
export async function claimRunDispatches(db: PlatformDb, limit: number): Promise<CmsRun[]> {
  const { rows } = await db.query<RunRow>(
    `UPDATE rag_cms_sync_runs SET dispatch_requested_at = NULL, state = 'running', started_at = coalesce(started_at, now()),
       pages_pending = cardinality(collections), updated_at = now()
     WHERE id IN (SELECT id FROM rag_cms_sync_runs WHERE dispatch_requested_at IS NOT NULL AND state = 'queued'
                  ORDER BY dispatch_requested_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING ${RUN_COLUMNS}`,
    [limit],
  )
  return rows.map(toRun)
}

export async function addRunProgress(
  db: ProjectDb,
  runId: string,
  d: { publishedTotal?: number; processed?: number; indexed?: number; unchanged?: number; failed?: number; pagesPendingDelta?: number; errors?: CmsRun['errors'] },
): Promise<CmsRun> {
  const { rows } = await db.query<RunRow>(
    `UPDATE rag_cms_sync_runs SET
       published_total = published_total + $3, processed = processed + $4, indexed = indexed + $5, unchanged = unchanged + $6,
       failed = failed + $7, pages_pending = pages_pending + $8,
       errors = (SELECT coalesce(jsonb_agg(e), '[]') FROM (SELECT e FROM jsonb_array_elements(errors || $9::jsonb) e LIMIT 100) x),
       updated_at = now()
     WHERE project_id = $1 AND id = $2 RETURNING ${RUN_COLUMNS}`,
    [
      db.ctx.projectId,
      runId,
      d.publishedTotal ?? 0,
      d.processed ?? 0,
      d.indexed ?? 0,
      d.unchanged ?? 0,
      d.failed ?? 0,
      d.pagesPendingDelta ?? 0,
      JSON.stringify(d.errors ?? []),
    ],
  )
  return toRun(rows[0]!)
}

export async function finishCmsRun(db: ProjectDb, runId: string, state: 'completed' | 'failed' | 'cancelled', extra: { removed?: number; error?: string | null } = {}): Promise<void> {
  await db.query(
    `UPDATE rag_cms_sync_runs SET state = $3, removed = removed + $4, error = coalesce($5, error), finished_at = now(), pages_pending = 0, updated_at = now()
     WHERE project_id = $1 AND id = $2 AND state IN ('queued', 'running')`,
    [db.ctx.projectId, runId, state, extra.removed ?? 0, extra.error ?? null],
  )
}

export async function markSourceSynced(db: ProjectDb, sourceId: string): Promise<void> {
  await db.query(`UPDATE rag_content_sources SET last_synced_at = now() WHERE project_id = $1 AND id = $2`, [db.ctx.projectId, sourceId])
}

// --- CMS documents and precedence ----------------------------------------------------------------------------------

export async function findCmsDocument(db: ProjectDb, collection: string, recordId: string): Promise<{ id: string; normalizedUrl: string } | null> {
  const { rows } = await db.query<{ id: string; normalized_url: string }>(
    `SELECT id::text, normalized_url FROM rag_documents WHERE project_id = $1 AND source_type = 'payload' AND source_collection = $2 AND source_record_id = $3`,
    [db.ctx.projectId, collection, recordId],
  )
  return rows[0] ? { id: rows[0].id, normalizedUrl: rows[0].normalized_url } : null
}

export type CmsDocInput = {
  sourceId: string
  collection: string
  recordId: string
  url: string
  title: string | null
  language: string | null
  body: string
  metadata: Record<string, unknown>
  contentHash: Buffer
  runId: string | null
}

/** Insert or update a CMS record's document; unchanged content keeps its status. Then apply CMS-over-crawl precedence. */
export async function upsertCmsDocument(db: ProjectDb, d: CmsDocInput): Promise<{ id: string; changed: boolean }> {
  const { rows } = await db.query<{ id: string; changed: boolean }>(
    `WITH prev AS (
       SELECT content_hash, status FROM rag_documents
       WHERE project_id = $1 AND source_type = 'payload' AND source_collection = $3 AND source_record_id = $4
     )
     INSERT INTO rag_documents (project_id, source_id, source_type, source_collection, source_record_id, source_url, normalized_url,
                                title, language, body, metadata, content_hash, status, last_seen_run_id, last_fetched_at)
     VALUES ($1, $2, 'payload', $3, $4, $5, $5, $6, $7, $8, $9, $10, 'pending', $11, now())
     ON CONFLICT (project_id, source_collection, source_record_id) WHERE source_type = 'payload' DO UPDATE SET
       source_url = EXCLUDED.source_url,
       normalized_url = EXCLUDED.normalized_url,
       title = EXCLUDED.title,
       language = EXCLUDED.language,
       body = EXCLUDED.body,
       metadata = EXCLUDED.metadata,
       content_hash = EXCLUDED.content_hash,
       status = CASE WHEN rag_documents.content_hash = EXCLUDED.content_hash AND rag_documents.status IN ('pending', 'indexed')
                     THEN rag_documents.status ELSE 'pending' END,
       tombstoned_at = NULL,
       miss_count = 0,
       error = NULL,
       last_seen_run_id = coalesce(EXCLUDED.last_seen_run_id, rag_documents.last_seen_run_id),
       last_fetched_at = now(),
       updated_at = now()
     RETURNING id::text,
       NOT EXISTS (SELECT 1 FROM prev WHERE prev.content_hash = $10 AND prev.status IN ('pending', 'indexed')) AS changed`,
    [db.ctx.projectId, d.sourceId, d.collection, d.recordId, d.url, d.title, d.language, d.body, d.metadata, d.contentHash, d.runId],
  )
  const saved = rows[0]!
  await applyCmsPrecedence(db, saved.id, d.url)
  return saved
}

/**
 * Section 7 "Reconciling with the crawler": a CMS record wins over the crawled copy of the same canonical URL.
 * The crawled copy is marked superseded (kept, out of search). If the record's URL changed, the copy it used to
 * supersede is restored for re-indexing.
 */
export async function applyCmsPrecedence(db: ProjectDb, cmsDocId: string, url: string): Promise<void> {
  await db.query(
    `UPDATE rag_documents SET status = 'pending', superseded_by = NULL, updated_at = now()
     WHERE project_id = $1 AND superseded_by = $2 AND normalized_url <> $3`,
    [db.ctx.projectId, cmsDocId, url],
  )
  await db.query(
    `UPDATE rag_documents SET status = 'superseded', superseded_by = $2, tombstoned_at = NULL, updated_at = now()
     WHERE project_id = $1 AND source_type = 'website' AND normalized_url = $3 AND superseded_by IS DISTINCT FROM $2`,
    [db.ctx.projectId, cmsDocId, url],
  )
}

/** Crawler side: a freshly crawled page whose URL a CMS record already owns is superseded at once. */
export async function supersedeIfCmsOwned(db: ProjectDb, websiteDocId: string, url: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE rag_documents w SET status = 'superseded', superseded_by = c.id, tombstoned_at = NULL, updated_at = now()
     FROM (SELECT id FROM rag_documents WHERE project_id = $1 AND source_type = 'payload' AND normalized_url = $3 ORDER BY id LIMIT 1) c
     WHERE w.project_id = $1 AND w.id = $2 AND w.superseded_by IS DISTINCT FROM c.id`,
    [db.ctx.projectId, websiteDocId, url],
  )
  return (rowCount ?? 0) > 0
}

/** Removes a CMS record from search; the crawled copy it superseded (if any) comes back for re-indexing. */
export async function removeCmsDocument(db: ProjectDb, docId: string): Promise<void> {
  await db.query(`UPDATE rag_documents SET status = 'pending', superseded_by = NULL, updated_at = now() WHERE project_id = $1 AND superseded_by = $2`, [
    db.ctx.projectId,
    docId,
  ])
  await db.query(`DELETE FROM rag_documents WHERE project_id = $1 AND id = $2 AND source_type = 'payload'`, [db.ctx.projectId, docId])
}

/** CMS documents of this source that a complete run did not confirm (unpublished or deleted without a webhook). */
export async function cmsDocumentsNotSeen(db: ProjectDb, sourceId: string, runId: string, collections: string[]): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id::text FROM rag_documents
     WHERE project_id = $1 AND source_id = $2 AND source_type = 'payload'
       AND (source_collection <> ALL($4::text[]) OR last_seen_run_id IS DISTINCT FROM $3)`,
    [db.ctx.projectId, sourceId, runId, collections],
  )
  return rows.map((r) => r.id)
}

export async function countCmsDocuments(db: PlatformDb | ProjectDb, projectId: string, sourceId: string): Promise<Record<string, number>> {
  const { rows } = await db.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM rag_documents WHERE project_id = $1 AND source_id = $2 GROUP BY status`,
    [projectId, sourceId],
  )
  return Object.fromEntries(rows.map((r) => [r.status, r.n]))
}

/** Disconnecting a CMS: all its documents leave search and the crawled copies they superseded come back. */
export async function removeAllCmsDocuments(db: PlatformDb, projectId: string, sourceId: string): Promise<number> {
  await db.query(
    `UPDATE rag_documents SET status = 'pending', superseded_by = NULL, updated_at = now()
     WHERE project_id = $1 AND superseded_by IN (SELECT id FROM rag_documents WHERE project_id = $1 AND source_id = $2)`,
    [projectId, sourceId],
  )
  const r = await db.query(`DELETE FROM rag_documents WHERE project_id = $1 AND source_id = $2`, [projectId, sourceId])
  return r.rowCount ?? 0
}
