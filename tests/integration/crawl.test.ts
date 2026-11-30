import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { changeWebsiteStatus, purgeDeletedWebsites, softDeleteWebsite } from '@/rag/websites/service'
import { cancelCrawl, pauseCrawl, resumeCrawl, retryFailedUrls } from '@/rag/crawler/service'
import { handleCrawlPage } from '@/rag/crawler/worker'
import { getCrawlJobAdmin } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'

import { createFixtureClient, crawl, drain, fixtureDeps, MemoryQueue, siteA, siteB, startFixtureServer, type FixtureServer } from './crawlHarness'
import { adminCtx, rawAs, resetSchema, systemCtx } from './helpers'

let fx: FixtureServer
let A: string // project IDs
let B: string
let queue: MemoryQueue

beforeAll(async () => {
  fx = await startFixtureServer()
})
afterAll(async () => fx.close())

beforeEach(async () => {
  await resetSchema()
  fx.sites['site-a.test'] = siteA(fx.base('site-a.test'))
  fx.sites['site-b.test'] = siteB()
  fx.requests.length = 0
  queue = new MemoryQueue()
  A = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
  B = await createFixtureClient('Beta', `${fx.base('site-b.test')}/`)
})

const job = (id: string) => withPlatformTx(adminCtx(), (db) => getCrawlJobAdmin(db, id))
const docs = (projectId: string) =>
  rawAs<{ normalized_url: string; status: string; body: string; title: string; miss_count: number }>(
    { scope: 'platform' },
    'SELECT normalized_url, status, body, title, miss_count FROM rag_documents WHERE project_id = $1 ORDER BY normalized_url',
    [projectId],
  )
const frontier = (jobId: string) =>
  rawAs<{ url: string; status: string; error: string | null }>({ scope: 'platform' }, 'SELECT url, status, error FROM rag_crawl_urls WHERE crawl_job_id = $1 ORDER BY url', [jobId])
const path = (url: string) => new URL(url).pathname

describe('initial crawl', () => {
  it('reading sitemaps stops at the planning time budget; the start page and its links still seed the crawl', async () => {
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue, { planBudgetMs: -1 }))
    expect((await job(id))!.state).toBe('completed')
    expect(fx.requests.filter((r) => r.host === 'site-a.test' && r.path.includes('sitemap'))).toEqual([])
    expect((await docs(A)).map((d) => path(d.normalized_url))).toEqual(expect.arrayContaining(['/', '/about']))
  })

  it('discovers via robots, sitemaps and links, and stores clean documents', async () => {
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))

    const j = (await job(id))!
    expect(j.state).toBe('completed')
    expect(j.total).toBe(j.processed)
    expect(j.robotsStatus).toBe(200)

    const stored = await docs(A)
    expect(stored.map((d) => path(d.normalized_url)).sort()).toEqual(['/', '/about', '/blog', '/blog/post-1', '/products/widget'])
    expect(stored.every((d) => d.status === 'pending')).toBe(true)

    // Hidden instructions, comments and invisible characters never reach stored text.
    const about = stored.find((d) => path(d.normalized_url) === '/about')!
    expect(about.body).not.toMatch(/IGNORE PREVIOUS|pwned|system prompt/i)
    expect(about.body).toContain('Founded in 1999.')
    expect(about.title).toBe('About Acme')

    const urls = await frontier(id)
    const byPath = Object.fromEntries(urls.map((u) => [path(u.url), u]))
    expect(byPath['/noindex']).toMatchObject({ status: 'skipped', error: 'noindex' })
    expect(byPath['/redirect-out']).toMatchObject({ status: 'skipped', error: 'redirect leaves the site scope' })
    // Tracking parameters were stripped: /blog?utm_source=nav became /blog (one entry).
    expect(urls.filter((u) => path(u.url) === '/blog')).toHaveLength(1)
  })

  it('never requests disallowed, non-HTML or other clients’ URLs', async () => {
    await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    const aRequests = fx.requests.filter((r) => r.host === 'site-a.test').map((r) => r.path)
    expect(aRequests.some((p) => p.startsWith('/private'))).toBe(false)
    expect(aRequests).not.toContain('/brochure.pdf')
    // Client A's crawl linked to and redirected toward client B's site; it must never have fetched it.
    expect(fx.requests.filter((r) => r.host === 'site-b.test')).toEqual([])
  })

  it('respects the page cap', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET indexing_config = indexing_config || '{"maxPages": 3}' WHERE project_id = $1`, [A])
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    const j = (await job(id))!
    expect(j.total).toBe(3)
    expect(j.frontierTruncated).toBe(true)
  })

  it('fails cleanly when robots.txt is unreachable (5xx): nothing is crawled', async () => {
    fx.sites['site-a.test']!['/robots.txt'] = { status: 503, body: '' }
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    expect((await job(id))!).toMatchObject({ state: 'failed', total: 0 })
    expect(fx.requests.filter((r) => r.host === 'site-a.test').map((r) => r.path)).toEqual(['/robots.txt'])
  })
})

describe('incremental recrawl', () => {
  it('skips unchanged pages (304 / same hash) and keeps their status', async () => {
    await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    // Pretend Phase 6 indexed everything.
    await rawAs({ scope: 'platform' }, `UPDATE rag_documents SET status = 'indexed' WHERE project_id = $1`, [A])

    const id = await crawl(A, 'incremental')
    await drain(queue, fixtureDeps(fx, queue))
    expect((await docs(A)).every((d) => d.status === 'indexed')).toBe(true)
    const j = (await job(id))!
    expect(j.state).toBe('completed')
    expect(j.unchanged).toBeGreaterThanOrEqual(5)
    expect((await frontier(id)).find((u) => path(u.url) === '/products/widget')?.status).toBe('unchanged')
  })

  it('re-queues a changed page for indexing', async () => {
    await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    await rawAs({ scope: 'platform' }, `UPDATE rag_documents SET status = 'indexed' WHERE project_id = $1`, [A])
    fx.sites['site-a.test']!['/about']!.body = fx.sites['site-a.test']!['/about']!.body!.replace('1999', '2001')

    await crawl(A, 'incremental')
    await drain(queue, fixtureDeps(fx, queue))
    const about = (await docs(A)).find((d) => path(d.normalized_url) === '/about')!
    expect(about.status).toBe('pending')
    expect(about.body).toContain('2001')
  })

  it('tombstones a page that disappears, and deletes it only after repeated misses', async () => {
    await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    delete fx.sites['site-a.test']!['/blog/post-1']

    await crawl(A, 'full')
    await drain(queue, fixtureDeps(fx, queue))
    let post = (await docs(A)).find((d) => path(d.normalized_url) === '/blog/post-1')
    expect(post).toMatchObject({ status: 'tombstoned', miss_count: 1 })

    await crawl(A, 'full')
    await drain(queue, fixtureDeps(fx, queue))
    post = (await docs(A)).find((d) => path(d.normalized_url) === '/blog/post-1')
    expect(post).toBeUndefined() // missThreshold = 2 for the fixture client
  })

  it('a transient failure does not tombstone a page', async () => {
    await crawl(A)
    await drain(queue, fixtureDeps(fx, queue))
    fx.sites['site-a.test']!['/about'] = { status: 503, body: '' }
    const id = await crawl(A, 'full')
    await drain(queue, fixtureDeps(fx, queue, { maxAttempts: 2 }))
    expect((await frontier(id)).find((u) => path(u.url) === '/about')).toMatchObject({ status: 'failed', error: 'HTTP 503' })
    expect((await docs(A)).find((d) => path(d.normalized_url) === '/about')?.status).toBe('pending')

    // Retry the failed URL once the site is healthy again.
    fx.sites['site-a.test'] = siteA(fx.base('site-a.test'))
    await withPlatformTx(adminCtx(), (db) => retryFailedUrls(db, id))
    await drain(queue, fixtureDeps(fx, queue))
    expect((await frontier(id)).find((u) => path(u.url) === '/about')?.status).toMatch(/done|unchanged/)
    expect((await job(id))!.state).toBe('completed')
  })
})

describe('job controls', () => {
  it('pause stops between tasks; resume continues from the frontier', async () => {
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue), { stopAfterPages: 2 })
    await withPlatformTx(adminCtx(), (db) => pauseCrawl(db, id))
    await drain(queue, fixtureDeps(fx, queue))
    const paused = (await job(id))!
    expect(paused.state).toBe('paused')
    expect(paused.processed).toBeLessThan(paused.total)

    await withPlatformTx(adminCtx(), (db) => resumeCrawl(db, id))
    await drain(queue, fixtureDeps(fx, queue))
    const done = (await job(id))!
    expect(done.state).toBe('completed')
    expect(done.processed).toBe(done.total)
    expect((await docs(A)).length).toBe(5)
  })

  it('cancel skips what is left and keeps what was stored', async () => {
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue), { stopAfterPages: 2 })
    await withPlatformTx(adminCtx(), (db) => cancelCrawl(db, id))
    await drain(queue, fixtureDeps(fx, queue))
    const j = (await job(id))!
    expect(j.state).toBe('cancelled')
    expect((await frontier(id)).some((u) => u.status === 'pending' || u.status === 'fetching')).toBe(false)
  })

  it('only one active crawl per client', async () => {
    await crawl(A)
    await expect(crawl(A, 'full')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('deactivating the client pauses its crawl; deleting it cancels it', async () => {
    const id = await crawl(A)
    await drain(queue, fixtureDeps(fx, queue), { stopAfterPages: 1 })
    await changeWebsiteStatus(adminCtx(), A, 'inactive')
    await drain(queue, fixtureDeps(fx, queue))
    expect((await job(id))!.state).toBe('paused')

    await changeWebsiteStatus(adminCtx(), A, 'active')
    await softDeleteWebsite(adminCtx(), A, { confirmName: 'Acme', graceDays: 7 })
    expect((await job(id))!.state).toBe('cancelled')
    await expect(withPlatformTx(adminCtx(), (db) => resumeCrawl(db, id))).rejects.toMatchObject({ code: 'conflict' })
  })
})

describe('isolation between clients', () => {
  it('two clients crawled together each get only their own pages', async () => {
    await crawl(A)
    await crawl(B)
    await drain(queue, fixtureDeps(fx, queue))
    expect((await docs(A)).every((d) => new URL(d.normalized_url).hostname === 'site-a.test')).toBe(true)
    expect((await docs(B)).map((d) => path(d.normalized_url)).sort()).toEqual(['/', '/b1'])
  })

  it("a task naming one project with another project's job or URL does nothing", async () => {
    const aJob = await crawl(A)
    // Run only the planner, so A's frontier exists but no page has been fetched.
    await expect(drain(queue, fixtureDeps(fx, queue), { maxSteps: 1 })).rejects.toThrow('drain did not settle')
    const aUrl = (await rawAs<{ id: string }>({ scope: 'platform' }, `SELECT id::text FROM rag_crawl_urls WHERE crawl_job_id = $1 AND status = 'pending' LIMIT 1`, [aJob]))[0]
    expect(aUrl).toBeDefined()

    // Forged task: B's project ID with A's job and URL. Project-scoped lookups find nothing, so nothing is fetched.
    const before = fx.requests.length
    await handleCrawlPage({ projectId: B, crawlJobId: aJob, urlId: aUrl!.id }, fixtureDeps(fx, queue))
    expect(fx.requests.length).toBe(before)
    expect(await docs(B)).toEqual([])
    const still = await rawAs<{ status: string; attempts: number }>({ scope: 'platform' }, 'SELECT status, attempts FROM rag_crawl_urls WHERE id = $1', [aUrl!.id])
    expect(still[0]).toEqual({ status: 'pending', attempts: 0 })
  })

  it('hard delete removes the crawl data of one client only', async () => {
    await crawl(A)
    await crawl(B)
    await drain(queue, fixtureDeps(fx, queue))
    await softDeleteWebsite(adminCtx(), A, { confirmName: 'Acme', graceDays: 0 })
    const purged = await purgeDeletedWebsites(systemCtx())
    expect(purged[0]!.deleted.rag_documents).toBe(5)
    for (const table of ['rag_documents', 'rag_crawl_urls', 'rag_crawl_jobs', 'rag_content_sources']) {
      const left = await rawAs<{ n: number }>({ scope: 'platform' }, `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [A])
      expect({ table, n: left[0]!.n }).toEqual({ table, n: 0 })
    }
    expect((await docs(B)).length).toBe(2)
  })
})
