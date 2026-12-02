import { createHash } from 'node:crypto'

import { runUsageRollup } from '../analytics/service'
import { purgeDeletedWebsites } from '../websites/service'
import { providerAvailable } from '../ai/registry'
import { enqueueRunPages } from '../cms/worker'
import { startCrawl } from '../crawler/service'
import { enqueuePages } from '../crawler/worker'
import { claimPendingDocuments, listSpaces } from '../db/repositories/chunks'
import { claimRunDispatches, claimSyncRequests, insertCmsRun, pruneWebhookNonces } from '../db/repositories/cms'
import { claimDispatches, pendingUrlIds, recoverStuckUrls, requestDispatch } from '../db/repositories/crawl'
import { pruneClientLogins } from '../db/repositories/clientUsers'
import { pruneVersions } from '../db/repositories/documents'
import { pruneSearchLogs } from '../db/repositories/search'
import { claimRefreshRequests, pruneRefreshRequests } from '../db/repositories/sync'
import { claimVerificationChecks, requestDueChecks } from '../db/repositories/verifications'
import { withPlatformTx } from '../db/tx'
import { pruneRateLimits } from '../http/rateLimit'
import { log } from '../logging/logger'
import { createAdminContext, type AdminContext } from '../tenancy/context'
import type { JobQueue } from './queue'

/** Worker-side housekeeping. These are the only worker paths that use platform scope, because they serve all clients. */

export const systemAdmin = (job: string): AdminContext => createAdminContext({ actor: { type: 'system', job }, meta: { requestId: `job_${job}`, ip: null } })

/**
 * Transactional outbox → queue. Jobs flagged by admin actions, the planner or recovery get their work (re)enqueued.
 * Sends happen inside the claiming transaction: if a send fails the claim rolls back and is retried next tick;
 * a duplicate send is harmless because page tasks only act on URLs still pending.
 */
export async function dispatchPending(queue: JobQueue, batch = 20): Promise<number> {
  return withPlatformTx(systemAdmin('dispatch'), async (db) => {
    const claimed = await claimDispatches(db, batch)
    for (const job of claimed) {
      if (job.state === 'queued') {
        await queue.send('crawl.plan', { projectId: job.projectId, crawlJobId: job.id }, { singletonKey: `plan:${job.id}`, groupId: job.projectId })
      } else if (job.state === 'running') {
        const ids = await pendingUrlIds(db, job.projectId, job.id)
        await enqueuePages(queue, job.projectId, job.id, ids.map((id) => ({ id })))
      }
    }
    // CMS: queued sync runs start their first page per collection; webhook requests become record syncs.
    const runs = await claimRunDispatches(db, batch)
    for (const run of runs) await enqueueRunPages(queue, run)
    const requests = await claimSyncRequests(db, 200)
    if (requests.length) {
      await queue.sendMany(
        'cms.sync-record',
        requests.map((r) => ({ data: r, opts: { singletonKey: `cmsrec:${r.sourceId}:${r.collection}:${r.recordId}:${Date.now()}`, groupId: r.projectId } })),
      )
    }
    // Indexing: pending documents of clients whose embedding provider can run now; model changes in progress.
    const spaces = await listSpaces(db)
    const available = spaces.filter((s) => s.status !== 'retired' && providerAvailable(s)).map((s) => s.id)
    const docs = await claimPendingDocuments(db, 50, available)
    if (docs.length) {
      await queue.sendMany('doc.index', docs.map((d) => ({ data: d, opts: { singletonKey: `index:${d.documentId}:${Date.now()}`, groupId: d.projectId } })))
    }
    // Domain verification checks ("check now" and due re-checks) and single-page refreshes from site webhooks.
    const checks = await claimVerificationChecks(db, batch)
    if (checks.length) {
      await queue.sendMany('domain.verify', checks.map((c) => ({ data: c, opts: { singletonKey: `verify:${c.verificationId}:${Date.now()}`, groupId: c.projectId } })))
    }
    const refreshes = await claimRefreshRequests(db, 200)
    if (refreshes.length) {
      await queue.sendMany(
        'page.refresh',
        // One job per claimed row: a row stays claimed until its job settles it, so a URL is never in two jobs.
        refreshes.map((r) => ({ data: r, opts: { singletonKey: `refresh:${r.projectId}:${createHash('sha256').update(r.url).digest('hex').slice(0, 32)}:${r.requestedAt}`, groupId: r.projectId } })),
      )
    }
    const { rows: reembeds } = await db.query<{ project_id: string; reembed_target_space: number }>(
      `SELECT w.project_id, w.reembed_target_space FROM rag_websites w JOIN rag_clients k ON k.client_id = w.client_id
       WHERE w.reembed_target_space = ANY($1::smallint[]) AND w.status = 'active' AND k.status IN ('active', 'pending')`,
      [available],
    )
    for (const r of reembeds) {
      await queue.send('embed.reembed', { projectId: r.project_id, spaceId: r.reembed_target_space }, { singletonKey: `reembed:${r.project_id}`, groupId: r.project_id })
    }
    return claimed.length + runs.length + requests.length + docs.length + checks.length + refreshes.length + reembeds.length
  })
}

/** Hourly: queues domain verification checks that are due (weekly re-checks, failed and new records; ADR-056). */
export async function scheduleVerificationChecks(): Promise<number> {
  return withPlatformTx(systemAdmin('verify-domains'), (db) => requestDueChecks(db))
}

/** Every 6 h: a reconciliation run per enabled CMS source, repairing drift that webhooks missed. */
export async function scheduleCmsReconciles(minHours = 6): Promise<number> {
  return withPlatformTx(systemAdmin('cms-reconcile'), async (db) => {
    const { rows } = await db.query<{ id: string; project_id: string; config: { collections?: { slug: string }[] } }>(
      `SELECT s.id::text, s.project_id, s.config FROM rag_content_sources s JOIN rag_websites c ON c.project_id = s.project_id
         JOIN rag_clients k ON k.client_id = c.client_id
       WHERE s.kind = 'payload_remote' AND s.enabled AND s.token_enc IS NOT NULL AND c.status = 'active' AND k.status IN ('active', 'pending')
         AND NOT EXISTS (SELECT 1 FROM rag_cms_sync_runs r WHERE r.source_id = s.id AND r.state IN ('queued', 'running'))
         AND coalesce((SELECT max(r.created_at) FROM rag_cms_sync_runs r WHERE r.source_id = s.id), '-infinity') < now() - make_interval(hours => $1)
       LIMIT 50`,
      [minHours],
    )
    for (const s of rows) {
      const collections = (s.config.collections ?? []).map((c) => c.slug)
      if (collections.length) await insertCmsRun(db, { projectId: s.project_id, sourceId: s.id, kind: 'reconcile', collections, createdBy: 'system:cms-reconcile' })
    }
    return rows.length
  })
}

/**
 * Websites whose recrawl interval has passed get a scheduled (incremental) crawl. The interval is the website's
 * setting (default weekly, 0 = off), never shorter than its client's plan allows (a plan may have changed since).
 * Only websites with a verified domain (startCrawl checks the full coverage).
 */
export async function scheduleRecrawls(): Promise<number> {
  const admin = systemAdmin('schedule-recrawls')
  const due = await withPlatformTx(admin, async (db) => {
    const { rows } = await db.query<{ project_id: string }>(
      `SELECT c.project_id FROM rag_websites c
         JOIN rag_clients k ON k.client_id = c.client_id
         JOIN rag_plans p ON p.id = k.plan_id
         CROSS JOIN LATERAL (SELECT coalesce((c.indexing_config->>'recrawlIntervalHours')::int, 168) AS hours) cfg
       WHERE c.status = 'active' AND k.status IN ('active', 'pending')
         AND cfg.hours > 0
         AND EXISTS (SELECT 1 FROM rag_domain_verifications v WHERE v.project_id = c.project_id AND v.status = 'verified')
         AND NOT EXISTS (SELECT 1 FROM rag_crawl_jobs j WHERE j.project_id = c.project_id AND j.state IN ('queued', 'running', 'paused'))
         AND coalesce((SELECT max(j.finished_at) FROM rag_crawl_jobs j WHERE j.project_id = c.project_id AND j.state = 'completed'), '-infinity')
             < now() - make_interval(hours => greatest(cfg.hours, coalesce(k.min_recrawl_hours, p.min_recrawl_hours)))
       LIMIT 50`,
    )
    return rows.map((r) => r.project_id)
  })
  let started = 0
  for (const projectId of due) {
    try {
      await withPlatformTx(admin, (db) => startCrawl(db, projectId, 'scheduled'))
      started++
    } catch (err) {
      log.warn('scheduled crawl not started', { projectId, err })
    }
  }
  return started
}

/** URLs stuck in 'fetching' (a worker died mid-task) go back to pending and their jobs are re-dispatched. */
export async function recoverStuckWork(olderThanSeconds = 600): Promise<number> {
  return withPlatformTx(systemAdmin('recover'), async (db) => {
    const jobs = await recoverStuckUrls(db, olderThanSeconds)
    for (const j of jobs) await requestDispatch(db, j.projectId, j.jobId)
    return jobs.length
  })
}

export async function runHardDeletes(): Promise<number> {
  return (await purgeDeletedWebsites(systemAdmin('hard-delete'))).length
}

/** Daily: search logs older than each client's retention period are deleted (section 11). */
export async function runRetention(): Promise<number> {
  return withPlatformTx(systemAdmin('retention'), (db) => pruneSearchLogs(db))
}

/** Hourly: today's and yesterday's usage and search roll-ups (UTC); fills every day on the first run (ADR-050). */
export async function runRollups(): Promise<number> {
  return runUsageRollup(systemAdmin('usage-rollup'))
}

/**
 * Hourly: old webhook nonces, finished rate-limit windows, Markdown versions beyond each website's limit, page
 * refresh requests an inactive website left behind for a week, and client dashboard sessions and links that ended
 * more than a day ago.
 */
export async function runPrune(): Promise<number> {
  const nonces = await withPlatformTx(systemAdmin('prune'), (db) => pruneWebhookNonces(db, 3600))
  const versions = await withPlatformTx(systemAdmin('prune'), (db) => pruneVersions(db))
  const refreshes = await withPlatformTx(systemAdmin('prune'), (db) => pruneRefreshRequests(db))
  const logins = await withPlatformTx(systemAdmin('prune'), (db) => pruneClientLogins(db))
  return (await pruneRateLimits()) + nonces + versions + refreshes + logins.sessions + logins.links
}
