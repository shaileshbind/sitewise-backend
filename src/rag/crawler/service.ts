import { getCoreEnv } from '../config/env'
import { audit } from '../db/repositories/audit'
import { getClient } from '../db/repositories/clients'
import { canIndex, getWebsite } from '../db/repositories/websites'
import {
  activeCrawlJob,
  getCrawlJobAdmin,
  insertCrawlJob,
  resetFailedUrls,
  skipOpenUrls,
  transitionJob,
  ensureWebsiteSource,
  type CrawlJob,
  type CrawlKind,
} from '../db/repositories/crawl'
import type { PlatformDb, ProjectDb } from '../db/tx'
import { pageCap } from '../domain/limits'
import { ApiError } from '../http/errors'

/**
 * Crawl control for administrators and the scheduler. These only change rows; the worker's dispatcher picks the
 * change up (transactional outbox), so the web process never needs a queue connection and a request can't leave
 * half-queued work behind.
 */

const isUniqueViolation = (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

function actorName(db: PlatformDb): string {
  const a = db.ctx.actor
  return a.type === 'admin' ? `admin:${a.userId}` : `system:${a.job}`
}

export async function startCrawl(db: PlatformDb, projectId: string, kind: CrawlKind): Promise<CrawlJob> {
  const website = await getWebsite(db, projectId, { forUpdate: true })
  if (!website) throw new ApiError('not_found', 'Website not found')
  if (!canIndex(website)) throw new ApiError('conflict', 'Only an active website of an active or pending client can be crawled')
  if (!website.verification.verified) {
    throw new ApiError('conflict', `Verify ownership of the domain first (still to prove: ${website.verification.missing.join(', ')}). See the website's Verification tab.`)
  }
  const client = await getClient(db, website.clientId)
  if (!client) throw new ApiError('not_found', 'Client not found')
  const env = getCoreEnv()
  await ensureWebsiteSource(db, projectId)
  try {
    const job = await insertCrawlJob(db, {
      projectId,
      kind,
      seedUrl: website.websiteUrl,
      maxPages: pageCap(env.CRAWLER_MAX_PAGES, client.limits, website.indexingConfig.maxPages),
      maxDepth: Math.min(env.CRAWLER_MAX_DEPTH, website.indexingConfig.maxDepth ?? env.CRAWLER_MAX_DEPTH),
      createdBy: actorName(db),
    })
    await audit(db, { action: 'crawl.start', targetType: 'crawl', targetId: job.id, projectId, details: { kind } })
    return job
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError('conflict', 'A crawl is already queued, running or paused for this website')
    throw err
  }
}

async function loadJob(db: PlatformDb, jobId: string): Promise<CrawlJob> {
  const job = await getCrawlJobAdmin(db, jobId, { forUpdate: true })
  if (!job) throw new ApiError('not_found', 'Crawl not found')
  return job
}

export async function pauseCrawl(db: PlatformDb, jobId: string): Promise<CrawlJob> {
  const job = await loadJob(db, jobId)
  const paused = await transitionJob(db, job.projectId, job.id, ['queued', 'running'], 'paused')
  if (!paused) throw new ApiError('conflict', `A ${job.state} crawl can't be paused`)
  await audit(db, { action: 'crawl.pause', targetType: 'crawl', targetId: job.id, projectId: job.projectId })
  return paused
}

export async function resumeCrawl(db: PlatformDb, jobId: string): Promise<CrawlJob> {
  const job = await loadJob(db, jobId)
  if (job.state !== 'paused') throw new ApiError('conflict', `A ${job.state} crawl can't be resumed`)
  const website = await getWebsite(db, job.projectId)
  if (!website || !canIndex(website)) throw new ApiError('conflict', 'Activate the website (and its client) before resuming its crawl')
  if (!website.verification.verified) throw new ApiError('conflict', 'Verify ownership of the domain before resuming its crawl (Verification tab)')
  // Never planned (paused while queued) → back to queued; otherwise running, and the dispatcher re-enqueues pending URLs.
  const resumed = await transitionJob(db, job.projectId, job.id, ['paused'], job.startedAt && job.robotsStatus !== null ? 'running' : 'queued', {
    dispatch: true,
  })
  await audit(db, { action: 'crawl.resume', targetType: 'crawl', targetId: job.id, projectId: job.projectId })
  return resumed!
}

export async function cancelCrawl(db: PlatformDb, jobId: string): Promise<CrawlJob> {
  const job = await loadJob(db, jobId)
  const cancelled = await transitionJob(db, job.projectId, job.id, ['queued', 'running', 'paused'], 'cancelled', { finished: true })
  if (!cancelled) throw new ApiError('conflict', `A ${job.state} crawl can't be cancelled`)
  await skipOpenUrls(db, job.projectId, job.id, 'crawl cancelled')
  await audit(db, { action: 'crawl.cancel', targetType: 'crawl', targetId: job.id, projectId: job.projectId })
  return (await getCrawlJobAdmin(db, job.id))!
}

/** Re-opens a finished crawl to try its failed URLs again. */
export async function retryFailedUrls(db: PlatformDb, jobId: string): Promise<CrawlJob> {
  const job = await loadJob(db, jobId)
  if (job.state !== 'completed' && job.state !== 'failed') throw new ApiError('conflict', 'Only a finished crawl can retry its failed URLs')
  if (job.failed === 0) throw new ApiError('conflict', 'This crawl has no failed URLs')
  const active = await activeCrawlJob(db, job.projectId)
  if (active) throw new ApiError('conflict', 'Another crawl is already queued, running or paused for this website')
  const website = await getWebsite(db, job.projectId)
  if (!website || !canIndex(website)) throw new ApiError('conflict', 'Only an active website of an active or pending client can be crawled')
  if (!website.verification.verified) throw new ApiError('conflict', 'Verify ownership of the domain first (Verification tab)')
  const n = await resetFailedUrls(db, job.projectId, job.id)
  try {
    await db.query(`UPDATE rag_crawl_jobs SET state = 'running', finished_at = NULL, error = NULL, dispatch_requested_at = now() WHERE id = $1`, [job.id])
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError('conflict', 'Another crawl is already active for this website')
    throw err
  }
  await audit(db, { action: 'crawl.retry_failed', targetType: 'crawl', targetId: job.id, projectId: job.projectId, details: { urls: n } })
  return (await getCrawlJobAdmin(db, job.id))!
}

export const DEFAULT_RECRAWL_HOURS = 168

export type CrawlSchedule = {
  /** The website's setting (default weekly); 0 = off. */
  recrawlIntervalHours: number
  /** What the scheduler uses: the setting, but never below the client's plan minimum; 0 = off. */
  effectiveHours: number
  minRecrawlHours: number
  lastCompletedAt: string | null
  /** When the next scheduled crawl is due (checked every 15 minutes); null when none will start. */
  nextRunAt: string | null
  blockedBy: 'off' | 'not_verified' | 'inactive' | 'crawl_unfinished' | null
}

/** The website's recrawl schedule as the scheduler (maint.schedule-recrawls) sees it. */
export async function crawlSchedule(db: PlatformDb | ProjectDb, projectId: string): Promise<CrawlSchedule> {
  const website = await getWebsite(db, projectId)
  if (!website) throw new ApiError('not_found', 'Website not found')
  const client = await getClient(db, website.clientId)
  if (!client) throw new ApiError('not_found', 'Client not found')
  const { rows } = await db.query<{ last: Date | null; open: boolean }>(
    `SELECT (SELECT max(finished_at) FROM rag_crawl_jobs WHERE project_id = $1 AND state = 'completed') AS last,
            EXISTS (SELECT 1 FROM rag_crawl_jobs WHERE project_id = $1 AND state IN ('queued', 'running', 'paused')) AS open`,
    [projectId],
  )
  const hours = website.indexingConfig.recrawlIntervalHours ?? DEFAULT_RECRAWL_HOURS
  const effectiveHours = hours === 0 ? 0 : Math.max(hours, client.limits.minRecrawlHours)
  const last = rows[0]!.last
  const blockedBy: CrawlSchedule['blockedBy'] =
    effectiveHours === 0 ? 'off' : !canIndex(website) ? 'inactive' : !website.verification.verified ? 'not_verified' : rows[0]!.open ? 'crawl_unfinished' : null
  return {
    recrawlIntervalHours: hours,
    effectiveHours,
    minRecrawlHours: client.limits.minRecrawlHours,
    lastCompletedAt: last?.toISOString() ?? null,
    nextRunAt: blockedBy ? null : new Date(last ? last.getTime() + effectiveHours * 3_600_000 : Date.now()).toISOString(),
    blockedBy,
  }
}

/** Website or client deactivated → its unfinished crawl pauses; deleted → cancelled. Called inside that change. */
export async function stopWebsiteCrawls(db: PlatformDb, projectId: string, how: 'pause' | 'cancel'): Promise<void> {
  const job = await activeCrawlJob(db, projectId)
  if (!job) return
  if (how === 'pause') {
    await transitionJob(db, projectId, job.id, ['queued', 'running'], 'paused', { error: 'Website or client inactive' })
  } else {
    await transitionJob(db, projectId, job.id, ['queued', 'running', 'paused'], 'cancelled', { finished: true, error: 'Website deleted' })
    await skipOpenUrls(db, projectId, job.id, 'website deleted')
  }
}
