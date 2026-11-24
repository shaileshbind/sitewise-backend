import type { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handleCrawlPage, handleCrawlPlan } from '@/rag/crawler/worker'
import { getCrawlJobAdmin } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'
import { dispatchPending } from '@/rag/jobs/maintenance'
import { createBoss, pgBossQueue } from '@/rag/jobs/pgBossQueue'
import type { JobPayloads } from '@/rag/jobs/queue'

import { createFixtureClient, crawl, fixtureDeps, MemoryQueue, siteA, startFixtureServer, type FixtureServer } from './crawlHarness'
import { adminCtx, rawAs, resetSchema } from './helpers'

/** The production queue path: pg-boss workers, the outbox dispatcher, and the crawl handlers together. */

let boss: PgBoss
let fx: FixtureServer

beforeAll(async () => {
  await resetSchema()
  await rawAs({}, 'DROP SCHEMA IF EXISTS pgboss CASCADE')
  boss = await createBoss(process.env.DATABASE_URL!)
  fx = await startFixtureServer()
})

afterAll(async () => {
  await boss.stop({ graceful: false, close: true })
  await fx.close()
})

describe('pg-boss queue', () => {
  it('deduplicates crawl.plan by job, and not crawl.page', async () => {
    const q = pgBossQueue(boss)
    await q.send('crawl.plan', { projectId: 'p', crawlJobId: '999999' }, { singletonKey: 'plan:999999' })
    await q.send('crawl.plan', { projectId: 'p', crawlJobId: '999999' }, { singletonKey: 'plan:999999' })
    await q.sendMany('crawl.page', [
      { data: { projectId: 'p', crawlJobId: '1', urlId: '9' }, opts: { singletonKey: 'page:9:0', groupId: 'p' } },
      { data: { projectId: 'p', crawlJobId: '1', urlId: '9' }, opts: { singletonKey: 'page:9:0', groupId: 'p' } },
    ])
    const plans = await boss.fetch('crawl.plan', { batchSize: 10 })
    expect(plans.length).toBe(1)
    const pages = await boss.fetch<JobPayloads['crawl.page']>('crawl.page', { batchSize: 10 })
    expect(pages.length).toBe(2)
    expect(pages[0]!.groupId).toBe('p')
    await boss.complete('crawl.plan', plans.map((j) => j.id))
    await boss.complete('crawl.page', pages.map((j) => j.id))
  })

  it('runs a whole crawl through real workers', async () => {
    fx.sites['site-a.test'] = siteA(fx.base('site-a.test'))
    const projectId = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
    const queue = pgBossQueue(boss)
    const deps = { ...fixtureDeps(fx, new MemoryQueue()), queue }
    await boss.work<JobPayloads['crawl.plan']>('crawl.plan', { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
      if (job) await handleCrawlPlan(job.data, deps)
    })
    await boss.work<JobPayloads['crawl.page']>('crawl.page', { batchSize: 1, localConcurrency: 4, groupConcurrency: 2, pollingIntervalSeconds: 0.5 }, async ([job]) => {
      if (job) await handleCrawlPage(job.data, deps)
    })

    const jobId = await crawl(projectId)
    const deadline = Date.now() + 60_000
    let state = ''
    while (Date.now() < deadline) {
      await dispatchPending(queue)
      state = (await withPlatformTx(adminCtx(), (db) => getCrawlJobAdmin(db, jobId)))!.state
      if (state === 'completed' || state === 'failed') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(state).toBe('completed')
    const docs = await rawAs<{ n: number }>({ scope: 'platform' }, 'SELECT count(*)::int AS n FROM rag_documents WHERE project_id = $1', [projectId])
    expect(docs[0]!.n).toBe(5)
  }, 90_000)
})
