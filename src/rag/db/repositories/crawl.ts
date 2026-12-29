import type { PlatformDb, ProjectDb } from '../tx'

/**
 * Crawl jobs, the URL frontier and website documents. Worker-side functions take a ProjectDb (the worker builds a
 * system ProjectContext after re-checking that the client is active); admin listings take a PlatformDb.
 */

export type CrawlKind = 'initial' | 'full' | 'incremental' | 'scheduled'
export type CrawlState = 'queued' | 'running' | 'paused' | 'cancelled' | 'completed' | 'failed'
export type UrlStatus = 'pending' | 'fetching' | 'done' | 'unchanged' | 'skipped' | 'failed' | 'blocked' | 'gone'
export const TERMINAL_URL_STATUSES: UrlStatus[] = ['done', 'unchanged', 'skipped', 'failed', 'blocked', 'gone']

export type CrawlJob = {
  id: string
  projectId: string
  kind: CrawlKind
  state: CrawlState
  seedUrl: string
  maxPages: number
  maxDepth: number
  robotsStatus: number | null
  crawlDelayMs: number
  frontierTruncated: boolean
  total: number
  processed: number
  unchanged: number
  failed: number
  skipped: number
  /** Pages whose text came from the page as rendered in the browser (ADR-064). */
  rendered: number
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  createdBy: string
  createdAt: string
}

type JobRow = {
  id: string
  project_id: string
  kind: CrawlKind
  state: CrawlState
  seed_url: string
  max_pages: number
  max_depth: number
  robots_status: number | null
  crawl_delay_ms: number
  frontier_truncated: boolean
  total: number
  processed: number
  unchanged: number
  failed: number
  skipped: number
  rendered: number
  started_at: Date | null
  finished_at: Date | null
  error: string | null
  created_by: string
  created_at: Date
}

export const JOB_COLUMNS = `id::text, project_id, kind, state, seed_url, max_pages, max_depth, robots_status, crawl_delay_ms,
  frontier_truncated, total, processed, unchanged, failed, skipped, rendered, started_at, finished_at, error, created_by, created_at`

export function toJob(r: JobRow): CrawlJob {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    state: r.state,
    seedUrl: r.seed_url,
    maxPages: r.max_pages,
    maxDepth: r.max_depth,
    robotsStatus: r.robots_status,
    crawlDelayMs: r.crawl_delay_ms,
    frontierTruncated: r.frontier_truncated,
    total: r.total,
    processed: r.processed,
    unchanged: r.unchanged,
    failed: r.failed,
    skipped: r.skipped,
    rendered: r.rendered,
    startedAt: r.started_at?.toISOString() ?? null,
    finishedAt: r.finished_at?.toISOString() ?? null,
    error: r.error,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
  }
}

// --- jobs ----------------------------------------------------------------------------------------------------------

export async function insertCrawlJob(
  db: PlatformDb | ProjectDb,
  j: { projectId: string; kind: CrawlKind; seedUrl: string; maxPages: number; maxDepth: number; createdBy: string },
): Promise<CrawlJob> {
  const { rows } = await db.query<JobRow>(
    `INSERT INTO rag_crawl_jobs (project_id, kind, seed_url, max_pages, max_depth, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${JOB_COLUMNS}`,
    [j.projectId, j.kind, j.seedUrl, j.maxPages, j.maxDepth, j.createdBy],
  )
  return toJob(rows[0]!)
}

export async function getCrawlJob(db: ProjectDb, jobId: string, opts: { forUpdate?: boolean } = {}): Promise<(CrawlJob & { robotsTxt: string | null }) | null> {
  const { rows } = await db.query<JobRow & { robots_txt: string | null }>(
    `SELECT ${JOB_COLUMNS}, robots_txt FROM rag_crawl_jobs WHERE project_id = $1 AND id = $2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [db.ctx.projectId, jobId],
  )
  return rows[0] ? { ...toJob(rows[0]), robotsTxt: rows[0].robots_txt } : null
}

export async function getCrawlJobAdmin(db: PlatformDb, jobId: string, opts: { forUpdate?: boolean } = {}): Promise<CrawlJob | null> {
  const { rows } = await db.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM rag_crawl_jobs WHERE id = $1 ${opts.forUpdate ? 'FOR UPDATE' : ''}`, [jobId])
  return rows[0] ? toJob(rows[0]) : null
}

export async function listCrawlJobs(db: PlatformDb, projectId: string, limit: number): Promise<CrawlJob[]> {
  const { rows } = await db.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM rag_crawl_jobs WHERE project_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [projectId, limit],
  )
  return rows.map(toJob)
}

export async function activeCrawlJob(db: PlatformDb | ProjectDb, projectId: string): Promise<CrawlJob | null> {
  const { rows } = await db.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM rag_crawl_jobs WHERE project_id = $1 AND state IN ('queued', 'running', 'paused')`,
    [projectId],
  )
  return rows[0] ? toJob(rows[0]) : null
}

/** State change with an allowed-from guard; null if the job was not in one of those states. */
export async function transitionJob(
  db: PlatformDb | ProjectDb,
  projectId: string,
  jobId: string,
  from: CrawlState[],
  to: CrawlState,
  extra: { dispatch?: boolean; error?: string | null; finished?: boolean; started?: boolean } = {},
): Promise<CrawlJob | null> {
  const { rows } = await db.query<JobRow>(
    `UPDATE rag_crawl_jobs SET state = $4, updated_at = now(),
       dispatch_requested_at = CASE WHEN $5 THEN now() WHEN $4 IN ('paused', 'cancelled', 'completed', 'failed') THEN NULL ELSE dispatch_requested_at END,
       error = coalesce($6, error),
       finished_at = CASE WHEN $7 THEN now() ELSE finished_at END,
       started_at = CASE WHEN $8 AND started_at IS NULL THEN now() ELSE started_at END
     WHERE project_id = $1 AND id = $2 AND state = ANY($3)
     RETURNING ${JOB_COLUMNS}`,
    [projectId, jobId, from, to, extra.dispatch ?? false, extra.error ?? null, extra.finished ?? false, extra.started ?? false],
  )
  return rows[0] ? toJob(rows[0]) : null
}

export async function saveRobots(db: ProjectDb, jobId: string, r: { status: number | null; body: string | null; crawlDelayMs: number }): Promise<void> {
  await db.query(
    `UPDATE rag_crawl_jobs SET robots_status = $3, robots_txt = $4, crawl_delay_ms = $5, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, jobId, r.status, r.body?.slice(0, 512_000) ?? null, r.crawlDelayMs],
  )
}

export async function requestDispatch(db: PlatformDb | ProjectDb, projectId: string, jobId: string): Promise<void> {
  await db.query(`UPDATE rag_crawl_jobs SET dispatch_requested_at = now() WHERE project_id = $1 AND id = $2`, [projectId, jobId])
}

/** Claims jobs whose work must be (re)enqueued (transactional outbox). Platform scope: the dispatcher serves all clients. */
export async function claimDispatches(db: PlatformDb, limit: number): Promise<{ id: string; projectId: string; state: CrawlState }[]> {
  const { rows } = await db.query<{ id: string; project_id: string; state: CrawlState }>(
    `UPDATE rag_crawl_jobs SET dispatch_requested_at = NULL
     WHERE id IN (SELECT id FROM rag_crawl_jobs WHERE dispatch_requested_at IS NOT NULL AND dispatch_requested_at <= now()
                  ORDER BY dispatch_requested_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id::text, project_id, state`,
    [limit],
  )
  return rows.map((r) => ({ id: r.id, projectId: r.project_id, state: r.state }))
}

// --- frontier ------------------------------------------------------------------------------------------------------

export type FrontierUrl = {
  id: string
  url: string
  depth: number
  status: UrlStatus
  attempts: number
  sitemapLastmod: Date | null
}

export type NewFrontierUrl = { url: string; depth: number; discoveredFrom: 'seed' | 'sitemap' | 'link'; sitemapLastmod?: Date | null }

/**
 * Adds URLs up to the job's page cap. Must be called with the job row locked (getCrawlJob forUpdate) so concurrent
 * page tasks can't overshoot the cap. Returns the IDs of newly added URLs, and whether any were dropped by the cap.
 */
export async function addToFrontier(db: ProjectDb, job: CrawlJob, urls: NewFrontierUrl[]): Promise<{ added: string[]; truncated: boolean }> {
  if (urls.length === 0) return { added: [], truncated: false }
  const { rows: countRows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM rag_crawl_urls WHERE project_id = $1 AND crawl_job_id = $2`,
    [db.ctx.projectId, job.id],
  )
  const room = job.maxPages - countRows[0]!.n
  if (room <= 0) return { added: [], truncated: true }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO rag_crawl_urls (project_id, crawl_job_id, url, depth, discovered_from, sitemap_lastmod)
     SELECT $1, $2, u.url, u.depth, u.src, u.lastmod
     FROM unnest($3::text[], $4::smallint[], $5::text[], $6::timestamptz[]) AS u(url, depth, src, lastmod)
     ORDER BY u.depth
     LIMIT $7
     ON CONFLICT (project_id, crawl_job_id, url) DO NOTHING
     RETURNING id::text`,
    [
      db.ctx.projectId,
      job.id,
      urls.map((u) => u.url),
      urls.map((u) => u.depth),
      urls.map((u) => u.discoveredFrom),
      urls.map((u) => u.sitemapLastmod ?? null),
      room,
    ],
  )
  // Conservative: if the cap cut anything off, the crawl didn't see the whole site.
  const truncated = urls.length > room
  await db.query(
    `UPDATE rag_crawl_jobs SET total = total + $3, frontier_truncated = frontier_truncated OR $4, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, job.id, rows.length, truncated],
  )
  return { added: rows.map((r) => r.id), truncated }
}

export async function pendingUrlIds(db: PlatformDb | ProjectDb, projectId: string, jobId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id::text FROM rag_crawl_urls WHERE project_id = $1 AND crawl_job_id = $2 AND status = 'pending' ORDER BY depth, id`,
    [projectId, jobId],
  )
  return rows.map((r) => r.id)
}

export async function getFrontierUrl(db: ProjectDb, jobId: string, urlId: string): Promise<FrontierUrl | null> {
  const { rows } = await db.query<{ id: string; url: string; depth: number; status: UrlStatus; attempts: number; sitemap_lastmod: Date | null }>(
    `SELECT id::text, url, depth, status, attempts, sitemap_lastmod FROM rag_crawl_urls
     WHERE project_id = $1 AND crawl_job_id = $2 AND id = $3 FOR UPDATE`,
    [db.ctx.projectId, jobId, urlId],
  )
  const r = rows[0]
  return r ? { id: r.id, url: r.url, depth: r.depth, status: r.status, attempts: r.attempts, sitemapLastmod: r.sitemap_lastmod } : null
}

export async function markUrlFetching(db: ProjectDb, urlId: string): Promise<void> {
  await db.query(
    `UPDATE rag_crawl_urls SET status = 'fetching', attempts = attempts + 1, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, urlId],
  )
}

export async function setUrlPending(db: ProjectDb, urlId: string, opts: { refundAttempt?: boolean; error?: string | null } = {}): Promise<void> {
  await db.query(
    `UPDATE rag_crawl_urls SET status = 'pending', attempts = greatest(0, attempts - CASE WHEN $3 THEN 1 ELSE 0 END),
       error = $4, updated_at = now()
     WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, urlId, opts.refundAttempt ?? false, opts.error ?? null],
  )
}

const COUNTER_FOR: Partial<Record<UrlStatus, 'unchanged' | 'failed' | 'skipped'>> = {
  unchanged: 'unchanged',
  failed: 'failed',
  skipped: 'skipped',
  blocked: 'skipped',
}

/** Final status for a URL and the matching job counters, in one step. */
export async function finishUrl(
  db: ProjectDb,
  jobId: string,
  urlId: string,
  r: { status: UrlStatus; httpStatus?: number | null; finalUrl?: string | null; documentId?: string | null; error?: string | null; rendered?: boolean },
): Promise<void> {
  const rendered = r.rendered === true
  const { rowCount } = await db.query(
    `UPDATE rag_crawl_urls SET status = $3, http_status = $4, final_url = $5, document_id = $6, error = $7, rendered = $8, updated_at = now()
     WHERE project_id = $1 AND id = $2 AND status = 'fetching'`,
    [db.ctx.projectId, urlId, r.status, r.httpStatus ?? null, r.finalUrl ?? null, r.documentId ?? null, r.error?.slice(0, 500) ?? null, rendered],
  )
  if (!rowCount) return
  const counter = COUNTER_FOR[r.status]
  await db.query(
    `UPDATE rag_crawl_jobs SET processed = processed + 1 ${counter ? `, ${counter} = ${counter} + 1` : ''}${rendered ? ', rendered = rendered + 1' : ''}, updated_at = now()
     WHERE project_id = $1 AND id = $2`,
    [db.ctx.projectId, jobId],
  )
}

export async function openUrlCount(db: ProjectDb, jobId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM rag_crawl_urls WHERE project_id = $1 AND crawl_job_id = $2 AND status IN ('pending', 'fetching')`,
    [db.ctx.projectId, jobId],
  )
  return rows[0]!.n
}

/** Pages the website's sitemaps list that this crawl couldn't index (gone, skipped, blocked or failed), a few named. */
export async function sitemapUrlsNotIndexed(db: ProjectDb, jobId: string): Promise<{ count: number; examples: { url: string; status: string; error: string | null }[] }> {
  const { rows } = await db.query<{ url: string; status: string; error: string | null; total: number }>(
    `SELECT url, status, error, count(*) OVER ()::int AS total FROM rag_crawl_urls
     WHERE project_id = $1 AND crawl_job_id = $2 AND discovered_from = 'sitemap' AND status NOT IN ('done', 'unchanged', 'pending', 'fetching')
     ORDER BY id LIMIT 10`,
    [db.ctx.projectId, jobId],
  )
  return { count: rows[0]?.total ?? 0, examples: rows.map(({ url, status, error }) => ({ url, status, error })) }
}

export async function skipOpenUrls(db: PlatformDb | ProjectDb, projectId: string, jobId: string, reason: string): Promise<number> {
  const r = await db.query(
    `UPDATE rag_crawl_urls SET status = 'skipped', error = $3, updated_at = now()
     WHERE project_id = $1 AND crawl_job_id = $2 AND status IN ('pending', 'fetching')`,
    [projectId, jobId, reason],
  )
  const n = r.rowCount ?? 0
  if (n) {
    await db.query(
      `UPDATE rag_crawl_jobs SET skipped = skipped + $3, processed = processed + $3, updated_at = now() WHERE project_id = $1 AND id = $2`,
      [projectId, jobId, n],
    )
  }
  return n
}

/** Failed URLs back to pending for "retry failed"; returns how many. */
export async function resetFailedUrls(db: PlatformDb, projectId: string, jobId: string): Promise<number> {
  const r = await db.query(
    `UPDATE rag_crawl_urls SET status = 'pending', attempts = 0, error = NULL, updated_at = now()
     WHERE project_id = $1 AND crawl_job_id = $2 AND status = 'failed'`,
    [projectId, jobId],
  )
  const n = r.rowCount ?? 0
  await db.query(
    `UPDATE rag_crawl_jobs SET failed = failed - $3, processed = processed - $3, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [projectId, jobId, n],
  )
  return n
}

/** URLs left in 'fetching' by a crashed worker go back to pending. Platform scope: runs for all clients. */
export async function recoverStuckUrls(db: PlatformDb, olderThanSeconds: number): Promise<{ projectId: string; jobId: string }[]> {
  const { rows } = await db.query<{ project_id: string; crawl_job_id: string }>(
    `UPDATE rag_crawl_urls SET status = 'pending', updated_at = now()
     WHERE status = 'fetching' AND updated_at < now() - make_interval(secs => $1)
     RETURNING project_id, crawl_job_id::text`,
    [olderThanSeconds],
  )
  const seen = new Map<string, { projectId: string; jobId: string }>()
  for (const r of rows) seen.set(r.crawl_job_id, { projectId: r.project_id, jobId: r.crawl_job_id })
  return [...seen.values()]
}

export type FrontierRow = FrontierUrl & {
  httpStatus: number | null
  finalUrl: string | null
  documentId: string | null
  error: string | null
  updatedAt: string
  discoveredFrom: string
  rendered: boolean
}

export async function listFrontier(db: PlatformDb, jobId: string, f: { status?: UrlStatus; limit: number; offset: number }): Promise<{ items: FrontierRow[]; total: number }> {
  const values: unknown[] = [jobId]
  let where = 'crawl_job_id = $1'
  if (f.status) {
    values.push(f.status)
    where += ` AND status = $2`
  }
  const total = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_crawl_urls WHERE ${where}`, values)
  values.push(f.limit, f.offset)
  const { rows } = await db.query<{
    id: string
    url: string
    depth: number
    status: UrlStatus
    attempts: number
    sitemap_lastmod: Date | null
    http_status: number | null
    final_url: string | null
    document_id: string | null
    error: string | null
    updated_at: Date
    discovered_from: string
    rendered: boolean
  }>(
    `SELECT id::text, url, depth, status, attempts, sitemap_lastmod, http_status, final_url, document_id::text, error, updated_at, discovered_from, rendered
     FROM rag_crawl_urls WHERE ${where} ORDER BY id LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  )
  return {
    total: total.rows[0]!.n,
    items: rows.map((r) => ({
      id: r.id,
      url: r.url,
      depth: r.depth,
      status: r.status,
      attempts: r.attempts,
      sitemapLastmod: r.sitemap_lastmod,
      httpStatus: r.http_status,
      finalUrl: r.final_url,
      documentId: r.document_id,
      error: r.error,
      updatedAt: r.updated_at.toISOString(),
      discoveredFrom: r.discovered_from,
      rendered: r.rendered,
    })),
  }
}

// --- sources -------------------------------------------------------------------------------------------------------

export async function ensureWebsiteSource(db: PlatformDb | ProjectDb, projectId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO rag_content_sources (project_id, kind) VALUES ($1, 'website')
       ON CONFLICT (project_id) WHERE kind = 'website' DO NOTHING RETURNING id::text
     )
     SELECT id FROM ins UNION ALL SELECT id::text FROM rag_content_sources WHERE project_id = $1 AND kind = 'website' LIMIT 1`,
    [projectId],
  )
  return rows[0]!.id
}
