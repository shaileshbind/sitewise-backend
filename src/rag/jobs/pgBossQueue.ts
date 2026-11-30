import { PgBoss } from 'pg-boss'

import type { JobName, JobQueue, SendOptions } from './queue'

/**
 * pg-boss on the existing Postgres (ADR-004), in its own `pgboss` schema. Only the worker process uses it.
 *
 * - crawl.page: standard queue. Idempotency comes from the database (a task acts only on a URL still pending), so
 *   duplicates are harmless; per-project fairness comes from pg-boss groups (`groupConcurrency`).
 * - crawl.plan: exclusive queue keyed by crawl job, so a job is never planned twice at once.
 * - cms.sync-record / cms.sync-page: standard queues; a record re-read is idempotent, run progress is row-locked.
 * - domain.verify / page.refresh: standard queues; a check or a single-page refresh is idempotent.
 * Unexpected handler errors are retried with backoff; after the limit the job lands in the dead-letter queue.
 */

export const DEAD_LETTER_QUEUE = 'rag.dead-letter'
export const MAINTENANCE_QUEUES = [
  'maint.hard-delete',
  'maint.prune',
  'maint.schedule-recrawls',
  'maint.recover',
  'maint.cms-reconcile',
  'maint.retention',
  'maint.verify-domains',
  'maint.usage-rollup',
] as const

export const QUEUE_CONFIG: Record<JobName, { policy: 'standard' | 'exclusive'; retryLimit: number; expireInSeconds: number }> = {
  'crawl.plan': { policy: 'exclusive', retryLimit: 3, expireInSeconds: 600 },
  'crawl.page': { policy: 'standard', retryLimit: 3, expireInSeconds: 120 },
  'cms.sync-record': { policy: 'standard', retryLimit: 5, expireInSeconds: 120 },
  'cms.sync-page': { policy: 'standard', retryLimit: 3, expireInSeconds: 300 },
  'doc.index': { policy: 'standard', retryLimit: 2, expireInSeconds: 600 },
  'embed.reembed': { policy: 'exclusive', retryLimit: 2, expireInSeconds: 900 },
  'domain.verify': { policy: 'standard', retryLimit: 2, expireInSeconds: 120 },
  'page.refresh': { policy: 'standard', retryLimit: 3, expireInSeconds: 120 },
}

export async function createBoss(connectionString: string): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString, schema: 'pgboss', application_name: 'rag-ai-search-worker' })
  boss.on('error', () => {
    // Surfaced through the worker's own logging in worker/index.ts.
  })
  await boss.start()
  await ensureQueue(boss, DEAD_LETTER_QUEUE, { policy: 'standard' })
  for (const [name, cfg] of Object.entries(QUEUE_CONFIG)) {
    await ensureQueue(boss, name, {
      policy: cfg.policy,
      retryLimit: cfg.retryLimit,
      retryBackoff: true,
      retryDelay: 5,
      retryDelayMax: 300,
      expireInSeconds: cfg.expireInSeconds,
      deadLetter: DEAD_LETTER_QUEUE,
    })
  }
  for (const name of MAINTENANCE_QUEUES) await ensureQueue(boss, name, { policy: 'exclusive', retryLimit: 1 })
  return boss
}

async function ensureQueue(boss: PgBoss, name: string, options: Parameters<PgBoss['createQueue']>[1]): Promise<void> {
  if (!(await boss.getQueue(name))) await boss.createQueue(name, options)
}

const toInsert = (data: object, o: SendOptions) => ({
  data,
  singletonKey: o.singletonKey,
  startAfter: o.startAfterSeconds && o.startAfterSeconds > 0 ? o.startAfterSeconds : undefined,
  group: o.groupId ? { id: o.groupId } : undefined,
})

export function pgBossQueue(boss: PgBoss): JobQueue {
  return {
    async send(name, data, opts) {
      await boss.send(name, data, toInsert(data, opts))
    },
    async sendMany(name, jobs) {
      for (let i = 0; i < jobs.length; i += 500) {
        await boss.insert(name, jobs.slice(i, i + 500).map((j) => toInsert(j.data, j.opts)))
      }
    },
  }
}
