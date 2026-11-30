import { getCoreEnv } from '../rag/config/env'
import { handleCmsSyncPage, handleCmsSyncRecord } from '../rag/cms/worker'
import { createBrowserRenderer } from '../rag/crawler/browser'
import { handleCrawlPage, handleCrawlPlan, type CrawlerDeps } from '../rag/crawler/worker'
import { handleDocIndex, handleReembed } from '../rag/indexing/worker'
import { handlePageRefresh } from '../rag/sync/refresh'
import { handleDomainVerify } from '../rag/verification/service'
import { getPool } from '../rag/db/pool'
import {
  dispatchPending,
  recoverStuckWork,
  runHardDeletes,
  runPrune,
  runRetention,
  runRollups,
  scheduleCmsReconciles,
  scheduleRecrawls,
  scheduleVerificationChecks,
} from '../rag/jobs/maintenance'
import { createBoss, pgBossQueue } from '../rag/jobs/pgBossQueue'
import type { JobPayloads } from '../rag/jobs/queue'
import { log } from '../rag/logging/logger'
import { checkReadiness } from '../rag/ops/readiness'

/**
 * Background worker: `npm run worker`. Runs separately from the web server (long crawls, no request time limits).
 *
 * - crawl.plan / crawl.page, page.refresh (site webhooks), domain.verify and cms.sync-record / cms.sync-page from
 *   pg-boss, with per-project fairness (groupConcurrency) and a global cap.
 * - A dispatcher loop that turns database requests (transactional outbox) into queued work.
 * - Scheduled maintenance: hard deletes, scheduled recrawls, stuck-task recovery, rate-limit pruning, usage roll-ups.
 */

const PAGE_CONCURRENCY = 8 // global, per worker process
const PER_PROJECT_CONCURRENCY = 2 // across all worker processes
const DISPATCH_INTERVAL_MS = 2_000

async function main(): Promise<void> {
  const env = getCoreEnv()
  const ready = await checkReadiness()
  if (!ready.ok) {
    log.error('worker not starting: readiness checks failed', { checks: ready.checks })
    process.exit(1)
  }

  const boss = await createBoss(env.DATABASE_URL)
  boss.on('error', (err) => log.error('queue error', { err }))
  const queue = pgBossQueue(boss)
  // The headless browser starts on the first page that needs rendering and closes again when idle (ADR-064).
  const renderer =
    env.CRAWLER_RENDER_CONCURRENCY > 0
      ? createBrowserRenderer({ concurrency: env.CRAWLER_RENDER_CONCURRENCY, userAgent: env.CRAWLER_USER_AGENT, sandbox: env.CRAWLER_RENDER_SANDBOX })
      : undefined
  const deps: CrawlerDeps = { queue, renderer }

  // One plan per website at a time, so a slow (or stalling) site can't hold both planning slots.
  await boss.work<JobPayloads['crawl.plan']>('crawl.plan', { batchSize: 1, localConcurrency: 2, groupConcurrency: 1 }, async ([job]) => {
    if (job) await handleCrawlPlan(job.data, deps)
  })
  await boss.work<JobPayloads['crawl.page']>(
    'crawl.page',
    { batchSize: 1, localConcurrency: PAGE_CONCURRENCY, groupConcurrency: PER_PROJECT_CONCURRENCY },
    async ([job]) => {
      if (job) await handleCrawlPage(job.data, deps)
    },
  )

  await boss.work<JobPayloads['cms.sync-record']>('cms.sync-record', { batchSize: 1, localConcurrency: 4, groupConcurrency: PER_PROJECT_CONCURRENCY }, async ([job]) => {
    if (job) await handleCmsSyncRecord(job.data, deps)
  })
  await boss.work<JobPayloads['cms.sync-page']>('cms.sync-page', { batchSize: 1, localConcurrency: 2, groupConcurrency: 1 }, async ([job]) => {
    if (job) await handleCmsSyncPage(job.data, deps)
  })

  // A single URL from a site webhook; politeness is shared with crawls through the per-host limit.
  await boss.work<JobPayloads['page.refresh']>('page.refresh', { batchSize: 1, localConcurrency: 4, groupConcurrency: PER_PROJECT_CONCURRENCY }, async ([job]) => {
    if (job) await handlePageRefresh(job.data, deps)
  })
  // Ownership checks: DNS lookups and two small fetches each.
  await boss.work<JobPayloads['domain.verify']>('domain.verify', { batchSize: 1, localConcurrency: 4, groupConcurrency: 1 }, async ([job]) => {
    if (job) await handleDomainVerify(job.data)
  })

  // Embedding calls share the platform-wide provider budget (rag/ai/budget.ts); per-project fairness as above.
  await boss.work<JobPayloads['doc.index']>('doc.index', { batchSize: 1, localConcurrency: 4, groupConcurrency: PER_PROJECT_CONCURRENCY }, async ([job]) => {
    if (job) await handleDocIndex(job.data, deps)
  })
  await boss.work<JobPayloads['embed.reembed']>('embed.reembed', { batchSize: 1, localConcurrency: 1, groupConcurrency: 1 }, async ([job]) => {
    if (job) await handleReembed(job.data, deps)
  })

  const maintenance: [string, string, () => Promise<number>][] = [
    ['maint.hard-delete', '*/15 * * * *', runHardDeletes],
    ['maint.schedule-recrawls', '*/15 * * * *', scheduleRecrawls],
    ['maint.recover', '*/5 * * * *', () => recoverStuckWork()],
    ['maint.prune', '7 * * * *', runPrune],
    ['maint.cms-reconcile', '20 * * * *', () => scheduleCmsReconciles()],
    ['maint.retention', '40 3 * * *', runRetention],
    ['maint.verify-domains', '25 * * * *', scheduleVerificationChecks],
    ['maint.usage-rollup', '12 * * * *', runRollups],
  ]
  for (const [name, cron, fn] of maintenance) {
    await boss.schedule(name, cron, {}, { singletonKey: name })
    await boss.work(name, { batchSize: 1 }, async () => {
      const n = await fn()
      if (n) log.info('maintenance', { task: name, count: n })
    })
  }

  let stopping = false
  const tick = async () => {
    if (stopping) return
    try {
      await dispatchPending(queue)
    } catch (err) {
      log.error('dispatch failed', { err })
    }
    if (!stopping) setTimeout(tick, DISPATCH_INTERVAL_MS)
  }
  void tick()

  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('worker stopping', { signal })
    await boss.stop({ graceful: true, timeout: 30_000 })
    await renderer?.close()
    await getPool().end()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  log.info('worker started', { pageConcurrency: PAGE_CONCURRENCY, perProjectConcurrency: PER_PROJECT_CONCURRENCY, renderConcurrency: env.CRAWLER_RENDER_CONCURRENCY })
}

main().catch((err) => {
  log.error('worker crashed', { err })
  process.exit(1)
})
