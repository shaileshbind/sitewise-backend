import { purgeDeletedClients } from '../clients/service'
import { startCrawl } from '../crawler/service'
import { enqueuePages } from '../crawler/worker'
import { claimDispatches, pendingUrlIds, recoverStuckUrls, requestDispatch } from '../db/repositories/crawl'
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
    return claimed.length
  })
}

/** Client crawls whose recrawl interval has passed get a scheduled (incremental) crawl. */
export async function scheduleRecrawls(): Promise<number> {
  const admin = systemAdmin('schedule-recrawls')
  const due = await withPlatformTx(admin, async (db) => {
    const { rows } = await db.query<{ project_id: string }>(
      `SELECT c.project_id FROM rag_clients c
       WHERE c.status = 'active'
         AND coalesce((c.indexing_config->>'recrawlIntervalHours')::int, 168) > 0
         AND NOT EXISTS (SELECT 1 FROM rag_crawl_jobs j WHERE j.project_id = c.project_id AND j.state IN ('queued', 'running', 'paused'))
         AND coalesce((SELECT max(j.finished_at) FROM rag_crawl_jobs j WHERE j.project_id = c.project_id AND j.state = 'completed'), '-infinity')
             < now() - make_interval(hours => coalesce((c.indexing_config->>'recrawlIntervalHours')::int, 168))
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
  return (await purgeDeletedClients(systemAdmin('hard-delete'))).length
}

export async function runPrune(): Promise<number> {
  return pruneRateLimits()
}
