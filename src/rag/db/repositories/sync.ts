import type { AuthDb, PlatformDb, ProjectDb } from '../tx'

/** Site webhooks (PLAN_V2 §10): the website's own content source, and the per-URL refresh outbox. */

export type RefreshEvent = 'page.created' | 'page.updated' | 'page.deleted'

export type SiteWebhookSource = { id: string; projectId: string; secretEnc: Buffer | null; secretKv: number | null }

/** Pre-authentication lookup of a website source by its public ID (scope 'auth', read only). */
export async function findSiteSourceForWebhook(db: AuthDb, publicId: string): Promise<SiteWebhookSource | null> {
  const { rows } = await db.query<{ id: string; project_id: string; webhook_secret_enc: Buffer | null; webhook_secret_kv: number | null }>(
    `SELECT id::text, project_id, webhook_secret_enc, webhook_secret_kv FROM rag_content_sources WHERE public_id = $1 AND kind = 'website'`,
    [publicId],
  )
  const r = rows[0]
  return r ? { id: r.id, projectId: r.project_id, secretEnc: r.webhook_secret_enc, secretKv: r.webhook_secret_kv } : null
}

export type SiteSourceRow = { id: string; publicId: string; hasSecret: boolean }

export async function getSiteSource(db: PlatformDb | ProjectDb, projectId: string): Promise<SiteSourceRow | null> {
  const { rows } = await db.query<{ id: string; public_id: string; has_secret: boolean }>(
    `SELECT id::text, public_id, webhook_secret_enc IS NOT NULL AS has_secret FROM rag_content_sources WHERE project_id = $1 AND kind = 'website'`,
    [projectId],
  )
  const r = rows[0]
  return r ? { id: r.id, publicId: r.public_id, hasSecret: r.has_secret } : null
}

/**
 * Queues URLs for a refresh. A URL already queued only moves to the latest event (events coalesce); one being
 * refreshed right now is refreshed once more when its job ends. Refused as a whole, returning null, when the
 * website's queue (waiting and in flight) would exceed `maxQueued` URLs.
 */
export async function enqueueRefreshes(db: ProjectDb, items: { url: string; event: RefreshEvent }[], maxQueued: number): Promise<number | null> {
  if (items.length === 0) return 0
  // Serialises concurrent webhooks of one website, so the cap can't be overrun by a race.
  await db.query(`SELECT 1 FROM rag_websites WHERE project_id = $1 FOR UPDATE`, [db.ctx.projectId])
  const urls = items.map((i) => i.url)
  const { rows } = await db.query<{ queued: number; fresh: number }>(
    `SELECT (SELECT count(*)::int FROM rag_page_refresh_requests WHERE project_id = $1) AS queued,
            (SELECT count(*)::int FROM unnest($2::text[]) u(url)
              WHERE NOT EXISTS (SELECT 1 FROM rag_page_refresh_requests r WHERE r.project_id = $1 AND r.url = u.url)) AS fresh`,
    [db.ctx.projectId, [...new Set(urls)]],
  )
  if (rows[0]!.queued + rows[0]!.fresh > maxQueued) return null
  await db.query(
    `INSERT INTO rag_page_refresh_requests (project_id, url, event)
     SELECT DISTINCT ON (u.url) $1, u.url, u.event FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS u(url, event, n) ORDER BY u.url, u.n DESC
     ON CONFLICT (project_id, url) DO UPDATE SET event = EXCLUDED.event, requested_at = now(), not_before = NULL`,
    [db.ctx.projectId, urls, items.map((i) => i.event)],
  )
  return new Set(urls).size
}

/** A dispatched row whose job hasn't reported back in this long is dispatched again (a crashed worker). */
const REDISPATCH_AFTER = `interval '30 minutes'`
const claimable = (r: string) => `(${r}.dispatched_at IS NULL OR ${r}.dispatched_at < now() - ${REDISPATCH_AFTER}) AND (${r}.not_before IS NULL OR ${r}.not_before <= now())`

/**
 * Outbox → queue: marks refresh requests of websites that may be crawled now as dispatched, oldest first and at most
 * `perWebsite` per website per call, so one website's flood can't fill every slot. Rows stay until their job ends.
 */
export async function claimRefreshRequests(db: PlatformDb, limit: number, perWebsite = 20): Promise<{ projectId: string; url: string; event: RefreshEvent; requestedAt: string }[]> {
  const { rows } = await db.query<{ project_id: string; url: string; event: RefreshEvent; requested_at: string }>(
    `UPDATE rag_page_refresh_requests r SET dispatched_at = now()
     FROM (
       SELECT project_id, url FROM (
         SELECT q.project_id, q.url, q.requested_at, row_number() OVER (PARTITION BY q.project_id ORDER BY q.requested_at) AS n
         FROM rag_page_refresh_requests q
           JOIN rag_websites w ON w.project_id = q.project_id JOIN rag_clients k ON k.client_id = w.client_id
         WHERE w.status = 'active' AND k.status IN ('active', 'pending') AND ${claimable('q')}
       ) c WHERE c.n <= $2 ORDER BY c.requested_at LIMIT $1
     ) pick
     -- Re-checked on the row itself, so two dispatchers racing can't both claim it.
     WHERE r.project_id = pick.project_id AND r.url = pick.url AND ${claimable('r')}
     -- As text: microsecond precision, compared exactly when the job settles the row.
     RETURNING r.project_id, r.url, r.event, r.requested_at::text`,
    [limit, perWebsite],
  )
  return rows.map((r) => ({ projectId: r.project_id, url: r.url, event: r.event, requestedAt: r.requested_at }))
}

/**
 * A refresh job is done: its row goes, unless the URL was requested again meanwhile, in which case it is released
 * for one more refresh.
 */
export async function settleRefreshRequest(db: ProjectDb, url: string, requestedAt: string | undefined): Promise<void> {
  const gone = await db.query(
    `DELETE FROM rag_page_refresh_requests WHERE project_id = $1 AND url = $2 AND ($3::timestamptz IS NULL OR requested_at <= $3::timestamptz)`,
    [db.ctx.projectId, url, requestedAt ?? null],
  )
  if (!gone.rowCount) await db.query(`UPDATE rag_page_refresh_requests SET dispatched_at = NULL WHERE project_id = $1 AND url = $2`, [db.ctx.projectId, url])
}

/** Waiting for a politeness slot: the row goes back to the outbox until `seconds` have passed (no extra job). */
export async function deferRefreshRequest(db: ProjectDb, url: string, seconds: number): Promise<void> {
  await db.query(
    `UPDATE rag_page_refresh_requests SET dispatched_at = NULL, not_before = now() + make_interval(secs => $3) WHERE project_id = $1 AND url = $2`,
    [db.ctx.projectId, url, seconds],
  )
}

export async function countRefreshRequests(db: PlatformDb | ProjectDb, projectId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_page_refresh_requests WHERE project_id = $1`, [projectId])
  return rows[0]!.n
}

/** Requests left behind by an inactive website are dropped after a week. */
export async function pruneRefreshRequests(db: PlatformDb, olderThanDays = 7): Promise<number> {
  const r = await db.query(`DELETE FROM rag_page_refresh_requests WHERE requested_at < now() - make_interval(days => $1)`, [olderThanDays])
  return r.rowCount ?? 0
}
