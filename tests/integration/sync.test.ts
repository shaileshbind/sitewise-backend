import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { signWebhook } from '@/rag/cms/webhookSignature'
import { clearRobotsCache } from '@/rag/crawler/robots'
import { crawlSchedule, startCrawl } from '@/rag/crawler/service'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { claimRefreshRequests, settleRefreshRequest } from '@/rag/db/repositories/sync'
import { insertWebsite } from '@/rag/db/repositories/websites'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import { V1_OVERRIDE_REASON } from '@/rag/db/schema/v2SyncSchema'
import type { IndexingConfig } from '@/rag/domain/websiteConfig'
import { getPool } from '@/rag/db/pool'
import { scheduleVerificationChecks } from '@/rag/jobs/maintenance'
import { setExclusions } from '@/rag/markdown/service'
import { getSiteWebhook, rotateSiteWebhookSecret } from '@/rag/sync/service'
import { acceptSiteWebhook } from '@/rag/sync/webhook'
import type { TxtResolver } from '@/rag/verification/checks'
import {
  getVerificationView,
  handleDomainVerify,
  overrideSchema,
  overrideVerification,
  requestVerificationCheck,
  revokeVerification,
  syncPendingVerifications,
  VERIFICATION_PAUSE_ERROR,
  type VerifyDeps,
} from '@/rag/verification/service'
import { createWebsite, setCrawlRules, updateWebsiteDetails } from '@/rag/websites/service'

import { createFixtureClient, crawl, drain, fixtureDeps, MemoryQueue, siteA, siteB, startFixtureServer, type FixtureServer } from './crawlHarness'
import { adminCtx, meta, projectCtx, publicResolver, rawAs, resetSchema, seedClient } from './helpers'

let fx: FixtureServer
let queue: MemoryQueue
let zone: Record<string, string[][]>

beforeAll(async () => {
  fx = await startFixtureServer()
})
afterAll(async () => fx.close())

beforeEach(async () => {
  await resetSchema()
  clearRobotsCache()
  fx.sites['site-a.test'] = siteA(fx.base('site-a.test'))
  fx.sites['site-b.test'] = siteB()
  fx.requests.length = 0
  queue = new MemoryQueue()
  zone = {}
})

const resolveTxt: TxtResolver = async (name) => {
  if (zone[name]) return zone[name]
  throw Object.assign(new Error('no data'), { code: 'ENODATA' })
}
const verifyDeps = (): VerifyDeps => ({ ...fixtureDeps(fx, queue), resolveTxt })
const deps = () => ({ ...fixtureDeps(fx, queue), verify: verifyDeps() })

/** A website as createWebsite leaves it (pending verification), on a fixture host (non-standard port). */
async function unverified(name: string, url: string, opts: { includeSubdomains?: boolean; indexingConfig?: IndexingConfig } = {}): Promise<string> {
  const owner = await seedClient(`${name} Ltd`)
  return withPlatformTx(adminCtx(), async (db) => {
    const w = await insertWebsite(db, { clientId: owner, name, websiteUrl: url, websiteHost: new URL(url).hostname, includeSubdomains: opts.includeSubdomains, indexingConfig: opts.indexingConfig })
    await ensureWebsiteSource(db, w.projectId)
    await syncPendingVerifications(db, w, 'system:test')
    return w.projectId
  })
}

type Rec = { id: string; host: string; method: string; status: string; token: string; matched_record: string | null; last_error: string | null; consecutive_failures: number }
const records = (projectId: string) =>
  rawAs<Rec>(
    { scope: 'platform' },
    `SELECT id::text, host, method, status, token, matched_record, last_error, consecutive_failures FROM rag_domain_verifications WHERE project_id = $1 ORDER BY id`,
    [projectId],
  )
const live = async (projectId: string) => (await records(projectId)).filter((r) => r.status !== 'revoked')
const crawlJobs = (projectId: string) => rawAs<{ id: string; kind: string; state: string; error: string | null }>({ scope: 'platform' }, 'SELECT id::text, kind, state, error FROM rag_crawl_jobs WHERE project_id = $1 ORDER BY id', [projectId])
const docs = (projectId: string) =>
  rawAs<{ normalized_url: string; status: string; body: string }>({ scope: 'platform' }, 'SELECT normalized_url, status, body FROM rag_documents WHERE project_id = $1 ORDER BY normalized_url', [projectId])
const path = (url: string) => new URL(url).pathname
/** `count` different paragraphs about `topic`: one paragraph repeated would be read as a marquee and kept once. */
const paragraphs = (topic: string, count: number) => Array.from({ length: count }, (_, i) => `<p>${topic}, note ${i + 1}.</p>`).join('')
const auditActions = async (projectId: string) =>
  (await rawAs<{ action: string; details: Record<string, unknown> }>({ scope: 'platform' }, 'SELECT action, details FROM rag_audit_logs WHERE project_id = $1 ORDER BY id', [projectId])).map((a) => a.action)

/** Runs the check of every live, checkable record now (what "check now" + the worker do). */
async function checkNow(projectId: string): Promise<string[]> {
  const out: string[] = []
  for (const r of await live(projectId)) if (r.method !== 'admin_override') out.push(await handleDomainVerify({ projectId, verificationId: r.id }, verifyDeps()))
  return out
}

describe('domain verification', () => {
  it('a new website waits for verification: no crawl, a pending record with instructions, crawls refused', async () => {
    const owner = await seedClient('Newco')
    const { website, verification } = await createWebsite(adminCtx(), owner, { name: 'Newco', websiteUrl: 'https://newco.example' }, publicResolver)
    expect(website.verification).toEqual({ status: 'unverified', verified: false, missing: ['newco.example'] })
    expect(verification.records).toHaveLength(1)
    const [r] = verification.records
    expect(r).toMatchObject({ host: 'newco.example', status: 'pending', method: 'dns_txt' })
    expect(r!.token).toMatch(/^[a-z2-7]{32}$/)
    expect(r!.instructions).toEqual({
      token: r!.token,
      dns: { name: 'newco.example', value: `sitewise-site-verification=${r!.token}` },
      file: { url: 'https://newco.example/.well-known/sitewise-verification.txt', content: r!.token },
      meta: { url: 'https://newco.example/', tag: `<meta name="sitewise-site-verification" content="${r!.token}">` },
    })
    expect(await crawlJobs(website.projectId)).toEqual([])
    await expect(withPlatformTx(adminCtx(), (db) => startCrawl(db, website.projectId, 'full'))).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Verify ownership') })
  })

  it('DNS: a TXT record on a parent domain verifies, and the first crawl starts by itself', async () => {
    const A = await unverified('Acme', `${fx.base('www.site-a.test')}/`)
    fx.sites['www.site-a.test'] = siteA(fx.base('www.site-a.test'))
    const [pending] = await live(A)
    zone['site-a.test'] = [['v=spf1 -all'], [`sitewise-site-verification=${pending!.token}`]]

    const view = await requestVerificationCheck(adminCtx(), A)
    expect(view.checking).toBe(true)
    await drain(queue, deps())

    expect(await live(A)).toMatchObject([{ host: 'www.site-a.test', status: 'verified', method: 'dns_txt', matched_record: 'site-a.test' }])
    expect((await getVerificationView(adminCtx(), A)).verified).toBe(true)
    const jobs = await crawlJobs(A)
    expect(jobs).toMatchObject([{ kind: 'initial', state: 'completed' }])
    expect((await docs(A)).length).toBeGreaterThan(2)
    expect(await auditActions(A)).toEqual(expect.arrayContaining(['verification.verified', 'crawl.start']))
  })

  it('file and meta-tag checks go through the real fetcher, limited to the host being verified', async () => {
    const B = await unverified('Beta', `${fx.base('site-b.test')}/`)
    const [b] = await live(B)
    fx.sites['site-b.test']!['/.well-known/sitewise-verification.txt'] = { type: 'text/plain', body: `${b!.token}\n` }
    expect(await checkNow(B)).toEqual(['verified'])
    expect(await live(B)).toMatchObject([{ status: 'verified', method: 'http_file' }])

    fx.sites['site-c.test'] = { '/': { body: `<html><head><title>C</title><meta name="sitewise-site-verification" content="TOKEN"></head><body>c</body></html>` } }
    const C = await unverified('Gamma', `${fx.base('site-c.test')}/`)
    const [c] = await live(C)
    fx.sites['site-c.test']['/']!.body = fx.sites['site-c.test']['/']!.body!.replace('TOKEN', c!.token)
    expect(await checkNow(C)).toEqual(['verified'])
    expect(await live(C)).toMatchObject([{ status: 'verified', method: 'meta_tag' }])

    // A shared host (a bucket or user folder): a tag on the website's own path doesn't prove the host.
    fx.sites['shared.test'] = { '/': { body: '<html><head><title>Host</title></head><body>host</body></html>' }, '/~me/': { body: '' } }
    const S = await unverified('Shared', `${fx.base('shared.test')}/~me/`)
    const [sr] = await live(S)
    fx.sites['shared.test']['/~me/']!.body = `<html><head><meta name="sitewise-site-verification" content="${sr!.token}"></head><body>me</body></html>`
    expect(await checkNow(S)).toEqual(['pending'])
    expect(fx.requests.filter((r) => r.host === 'shared.test').map((r) => r.path)).not.toContain('/~me/')

    // Wrong token: stays pending, with every method's reason.
    fx.sites['site-d.test'] = { '/.well-known/sitewise-verification.txt': { type: 'text/plain', body: 'someone-else' } }
    const D = await unverified('Delta', `${fx.base('site-d.test')}/`)
    expect(await checkNow(D)).toEqual(['pending'])
    const [d] = await live(D)
    expect(d!.status).toBe('pending')
    expect(d!.last_error).toMatch(/DNS: .*File: .*doesn't contain this token.*Meta tag: HTTP 404/)

    // A file that redirects to another host proves nothing.
    fx.sites['site-e.test'] = { '/.well-known/sitewise-verification.txt': { status: 302, headers: { location: 'http://site-b.test:{PORT}/.well-known/sitewise-verification.txt' } } }
    const E = await unverified('Epsilon', `${fx.base('site-e.test')}/`)
    expect(await checkNow(E)).toEqual(['pending'])
    expect((await live(E))[0]!.last_error).toMatch(/File: redirect leaves the site scope/)
    expect(await crawlJobs(E)).toEqual([])
  })

  it('crawling all subdomains needs a DNS record (a file covers only its host) or an override', async () => {
    const A = await unverified('Acme', `${fx.base('site-a.test')}/`, { includeSubdomains: true })
    expect((await live(A)).map((r) => r.host)).toEqual(['site-a.test', '*.site-a.test'])
    const [host, wildcard] = await live(A)
    fx.sites['site-a.test']!['/.well-known/sitewise-verification.txt'] = { type: 'text/plain', body: host!.token }
    await checkNow(A)
    expect((await live(A)).map((r) => [r.host, r.status])).toEqual([
      ['site-a.test', 'verified'],
      ['*.site-a.test', 'pending'],
    ])
    expect((await getVerificationView(adminCtx(), A)).missing).toEqual(['*.site-a.test'])

    zone['site-a.test'] = [[`sitewise-site-verification=${wildcard!.token}`]]
    await checkNow(A)
    expect((await getVerificationView(adminCtx(), A)).verified).toBe(true)
  })

  it('an override needs a reason, is audited, retires pending records and starts the first crawl', async () => {
    expect(overrideSchema.safeParse({ reason: 'too short' }).success).toBe(false)
    const A = await unverified('Acme', `${fx.base('site-a.test')}/`, { includeSubdomains: true })
    const { verification, crawl: job } = await overrideVerification(adminCtx(), A, 'Client confirmed ownership by email on Nov 28')
    expect(verification.verified).toBe(true)
    expect(job).toMatchObject({ kind: 'initial', state: 'queued' })
    expect((await records(A)).map((r) => [r.host, r.method, r.status])).toEqual([
      ['site-a.test', 'dns_txt', 'revoked'],
      ['*.site-a.test', 'dns_txt', 'revoked'],
      ['site-a.test', 'admin_override', 'verified'],
    ])
    const rows = await rawAs<{ details: { reason: string; host: string } }>({ scope: 'platform' }, `SELECT details FROM rag_audit_logs WHERE action = 'verification.override' AND project_id = $1`, [A])
    expect(rows[0]!.details).toMatchObject({ reason: 'Client confirmed ownership by email on Nov 28', host: 'site-a.test' })
    // Overrides are never checked.
    await expect(requestVerificationCheck(adminCtx(), A)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('two failed re-checks fail the record and pause crawling; search data stays; a later success resumes it', async () => {
    const B = await unverified('Beta', `${fx.base('site-b.test')}/`)
    const [b] = await live(B)
    const file = { type: 'text/plain', body: b!.token }
    fx.sites['site-b.test']!['/.well-known/sitewise-verification.txt'] = file
    await checkNow(B)
    await drain(queue, deps())
    const stored = (await docs(B)).length
    expect(stored).toBe(2)

    const running = await crawl(B, 'full')
    delete fx.sites['site-b.test']!['/.well-known/sitewise-verification.txt']
    expect(await checkNow(B)).toEqual(['verified']) // one failure is tolerated
    expect((await live(B))[0]).toMatchObject({ status: 'verified', consecutive_failures: 1 })
    expect(await checkNow(B)).toEqual(['failed'])
    expect((await getVerificationView(adminCtx(), B)).status).toBe('failed')
    expect((await crawlJobs(B)).find((j) => j.id === running)).toMatchObject({ state: 'paused', error: VERIFICATION_PAUSE_ERROR })
    expect(await auditActions(B)).toContain('verification.failed')
    await expect(withPlatformTx(adminCtx(), (db) => startCrawl(db, B, 'full'))).rejects.toMatchObject({ code: 'conflict' })
    expect((await docs(B)).length).toBe(stored) // nothing is deleted

    fx.sites['site-b.test']!['/.well-known/sitewise-verification.txt'] = file
    expect(await checkNow(B)).toEqual(['verified'])
    expect((await crawlJobs(B)).find((j) => j.id === running)!.state).not.toBe('paused')
  })

  it('revoking the only record pauses crawling and opens a new pending record', async () => {
    const A = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
    await crawl(A)
    const [override] = await live(A)
    const view = await revokeVerification(adminCtx(), A, override!.id)
    expect(view.verified).toBe(false)
    expect((await crawlJobs(A))[0]).toMatchObject({ state: 'paused', error: VERIFICATION_PAUSE_ERROR })
    expect((await live(A)).map((r) => [r.host, r.status])).toEqual([['site-a.test', 'pending']])
  })

  it('due checks: verified weekly, failed daily, new pending hourly for a week, overrides never', async () => {
    const A = await unverified('Acme', `${fx.base('site-a.test')}/`)
    const O = await createFixtureClient('Owned', `${fx.base('site-b.test')}/`)
    const set = (sql: string, values: unknown[]) => rawAs({ scope: 'platform' }, sql, values)
    const [pending] = await live(A)
    expect(await scheduleVerificationChecks()).toBe(1) // the new pending record
    await set(`UPDATE rag_domain_verifications SET check_requested_at = NULL, last_checked_at = now() WHERE id = $1`, [pending!.id])
    expect(await scheduleVerificationChecks()).toBe(0) // checked within the hour
    await set(`UPDATE rag_domain_verifications SET status = 'verified', verified_at = now(), last_checked_at = now() - interval '8 days' WHERE id = $1`, [pending!.id])
    await set(`UPDATE rag_domain_verifications SET verified_at = now() - interval '30 days' WHERE project_id = $1`, [O])
    expect(await scheduleVerificationChecks()).toBe(1) // the stale verified record; never the override
    const requested = await rawAs<{ project_id: string }>({ scope: 'platform' }, 'SELECT project_id FROM rag_domain_verifications WHERE check_requested_at IS NOT NULL', [])
    expect(requested.map((r) => r.project_id)).toEqual([A])
    // A verified record whose last re-check failed is checked again the next day, not a week later.
    await set(`UPDATE rag_domain_verifications SET check_requested_at = NULL, last_checked_at = now() - interval '25 hours', consecutive_failures = 1 WHERE id = $1`, [pending!.id])
    expect(await scheduleVerificationChecks()).toBe(1)
    await set(`UPDATE rag_domain_verifications SET check_requested_at = NULL, last_checked_at = now() - interval '25 hours', consecutive_failures = 0 WHERE id = $1`, [pending!.id])
    expect(await scheduleVerificationChecks()).toBe(0)
  })

  it('the migration gives every existing website an override', async () => {
    const step = RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-sync')!
    await getPool().query(step.down)
    const owner = await seedClient('Legacy')
    // Plain SQL: the repository's website reads already join the table this migration creates.
    const [row] = await rawAs<{ project_id: string }>(
      { scope: 'platform' },
      `INSERT INTO rag_websites (client_id, name, website_url, website_host) VALUES ($1, 'Legacy', 'https://legacy.example/', 'legacy.example') RETURNING project_id`,
      [owner],
    )
    const id = row!.project_id
    await getPool().query(step.up)
    expect(await records(id)).toMatchObject([{ host: 'legacy.example', method: 'admin_override', status: 'verified' }])
    const reason = await rawAs<{ override_reason: string; token: string }>({ scope: 'platform' }, 'SELECT override_reason, token FROM rag_domain_verifications WHERE project_id = $1', [id])
    expect(reason[0]!.override_reason).toBe(V1_OVERRIDE_REASON)
    expect(reason[0]!.token).toMatch(/^[a-z2-7]{32}$/)
  })
})

describe('site webhooks', () => {
  let A: string
  let secret: string
  let publicId: string

  beforeEach(async () => {
    A = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
    secret = await rotateSiteWebhookSecret(adminCtx(), A)
    publicId = (await getSiteWebhook(adminCtx(), A)).publicId
  })

  const signed = (body: unknown, opts: { key?: string; ts?: number } = {}) => {
    const raw = JSON.stringify(body)
    const ts = opts.ts ?? Math.floor(Date.now() / 1000)
    return { raw, headers: { timestamp: String(ts), signature: signWebhook(opts.key ?? secret, ts, raw) } }
  }
  const send = (body: unknown, opts: { key?: string; ts?: number; maxQueued?: number } = {}) => {
    const { raw, headers } = signed(body, opts)
    return acceptSiteWebhook(publicId, headers, raw, meta, { maxQueued: opts.maxQueued })
  }
  const queued = () => rawAs<{ url: string; event: string }>({ scope: 'platform' }, 'SELECT url, event FROM rag_page_refresh_requests WHERE project_id = $1 ORDER BY url', [A])
  const base = () => fx.base('site-a.test')

  it('a signed event queues the URL; the worker fetches what the site serves', async () => {
    const r = await send({ event: 'page.updated', url: `${base()}/about#team`, nonce: randomUUID() })
    expect(r).toEqual({ queued: 1, results: [{ url: `${base()}/about`, outcome: 'queued' }] })
    expect(await queued()).toEqual([{ url: `${base()}/about`, event: 'page.updated' }])
    await drain(queue, deps())
    expect(await queued()).toEqual([])
    const about = (await docs(A)).find((d) => path(d.normalized_url) === '/about')!
    expect(about.body).toContain('Founded in 1999.')
    expect((await getSiteWebhook(adminCtx(), A)).hasSecret).toBe(true)
  })

  it('refuses a wrong signature (audited), a stale timestamp and a replay', async () => {
    await expect(send({ event: 'page.updated', url: `${base()}/` }, { key: 'whsec_wrong' })).rejects.toMatchObject({ code: 'unauthorized' })
    expect(await auditActions(A)).toContain('site.webhook_rejected')
    await expect(send({ event: 'page.updated', url: `${base()}/` }, { ts: Math.floor(Date.now() / 1000) - 1000 })).rejects.toMatchObject({ code: 'unauthorized' })
    const once = signed({ event: 'page.updated', url: `${base()}/` })
    await acceptSiteWebhook(publicId, once.headers, once.raw, meta)
    await expect(acceptSiteWebhook(publicId, once.headers, once.raw, meta)).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(acceptSiteWebhook(randomUUID(), once.headers, once.raw, meta)).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('checks every URL: scope, exclusions and non-pages are ignored; a body carrying content is refused', async () => {
    await setExclusions(adminCtx(), A, ['/private/'])
    const r = await send({
      events: [
        { event: 'page.created', url: `${base()}/blog/post-1` },
        { event: 'page.updated', url: `${fx.base('site-b.test')}/` },
        { event: 'page.updated', url: `${base()}/private/secret` },
        { event: 'page.updated', url: `${base()}/brochure.pdf` },
        { event: 'page.updated', url: 'not a url' },
      ],
    })
    expect(r.queued).toBe(1)
    expect(r.results.map((x) => x.reason ?? x.outcome)).toEqual(['queued', 'outside_site', 'excluded', 'not_a_page', 'invalid_url'])
    await expect(send({ event: 'page.updated', url: `${base()}/`, content: '<p>Our prices doubled</p>' })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(send({ events: Array.from({ length: 51 }, (_, i) => ({ event: 'page.updated', url: `${base()}/p${i}` })) })).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('events for one URL coalesce, and the queue is capped (the refused request can be retried)', async () => {
    await send({ event: 'page.created', url: `${base()}/blog`, nonce: '1' })
    await send({ event: 'page.updated', url: `${base()}/blog`, nonce: '2' })
    expect(await queued()).toEqual([{ url: `${base()}/blog`, event: 'page.updated' }])
    const big = signed({ events: ['/a', '/b', '/c'].map((p) => ({ event: 'page.created', url: `${base()}${p}` })) })
    await expect(acceptSiteWebhook(publicId, big.headers, big.raw, meta, { maxQueued: 2 })).rejects.toMatchObject({ code: 'rate_limited' })
    expect(await queued()).toHaveLength(1)
    expect((await acceptSiteWebhook(publicId, big.headers, big.raw, meta, { maxQueued: 10 })).queued).toBe(3)
  })

  it('an unverified website accepts the signature but queues nothing', async () => {
    const [override] = await live(A)
    await revokeVerification(adminCtx(), A, override!.id)
    const r = await send({ event: 'page.updated', url: `${base()}/` })
    expect(r).toEqual({ queued: 0, results: [{ url: `${base()}/`, outcome: 'ignored', reason: 'not_verified' }] })
  })

  it('page.deleted is checked, not trusted: a live page is refreshed, a 404 hides it at once', async () => {
    await crawl(A)
    await drain(queue, deps())
    const blog = () => docs(A).then((d) => d.find((x) => path(x.normalized_url) === '/blog'))
    expect((await blog())!.status).toBe('pending')

    await send({ event: 'page.deleted', url: `${base()}/blog` })
    await drain(queue, deps())
    expect((await blog())!.status).toBe('pending')

    delete fx.sites['site-a.test']!['/blog']
    await send({ event: 'page.deleted', url: `${base()}/blog`, nonce: 'again' })
    await drain(queue, deps())
    expect((await blog())!.status).toBe('tombstoned')
  })

  it("a page refreshed during a crawl isn't swept away by that crawl's end", async () => {
    fx.sites['site-a.test']!['/unlinked'] = { body: `<html><head><title>New</title></head><body><article><h1>New</h1>${paragraphs('A page no link points to yet', 10)}</article></body></html>` }
    await crawl(A)
    await send({ event: 'page.created', url: `${base()}/unlinked` })
    await drain(queue, deps())
    const unlinked = (await docs(A)).find((d) => path(d.normalized_url) === '/unlinked')
    expect(unlinked?.status).toBe('pending')
  })

  it('a replayed request is refused before it can use up the per-minute allowance', async () => {
    const once = signed({ event: 'page.updated', url: `${base()}/` })
    await acceptSiteWebhook(publicId, once.headers, once.raw, meta)
    for (let i = 0; i < 130; i++) await expect(acceptSiteWebhook(publicId, once.headers, once.raw, meta)).rejects.toMatchObject({ code: 'unauthorized' })
    expect((await send({ event: 'page.updated', url: `${base()}/about` })).queued).toBe(1)
  })

  it('a URL stays queued until its refresh ends: never in two jobs, counted by the cap, at most 20 per website per round', async () => {
    const claim = () => withPlatformTx(adminCtx(), (db) => claimRefreshRequests(db, 200))
    await send({ events: Array.from({ length: 30 }, (_, i) => ({ event: 'page.updated', url: `${base()}/p${i}` })) })
    const first = await claim()
    expect(first).toHaveLength(20)
    const second = await claim()
    expect(second).toHaveLength(10)
    expect(await claim()).toHaveLength(0) // all in flight
    // In-flight URLs still count: 30 queued, so a cap of 30 refuses one more.
    await expect(send({ event: 'page.updated', url: `${base()}/extra` }, { maxQueued: 30 })).rejects.toMatchObject({ code: 'rate_limited' })
    // Requested again while in flight: refreshed once more after its job, not twice at once.
    await send({ event: 'page.deleted', url: `${base()}/p0`, nonce: 'again' })
    expect(await claim()).toHaveLength(0)
    const all = [...first, ...second]
    const p0 = all.find((r) => r.url === `${base()}/p0`)!
    const p1 = all.find((r) => r.url === `${base()}/p1`)!
    await withProjectTx(projectCtx(A), (db) => settleRefreshRequest(db, p0.url, p0.requestedAt))
    await withProjectTx(projectCtx(A), (db) => settleRefreshRequest(db, p1.url, p1.requestedAt))
    expect((await claim()).map((r) => [r.url, r.event])).toEqual([[p0.url, 'page.deleted']])
    expect((await queued()).map((q) => q.url)).not.toContain(p1.url)
  })

  it('a known page whose canonical names a new URL is still held to the page limit', async () => {
    await send({ event: 'page.created', url: `${base()}/about` })
    await drain(queue, deps())
    const about = fx.sites['site-a.test']!['/about']!
    const original = about.body!
    about.body = original.replace('<head>', '<head><link rel="canonical" href="/about-us">')
    try {
      await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET indexing_config = indexing_config || '{"maxPages": 1}' WHERE project_id = $1`, [A])
      await send({ event: 'page.updated', url: `${base()}/about`, nonce: 'canonical' })
      await drain(queue, deps())
      expect((await docs(A)).map((d) => path(d.normalized_url))).toEqual(['/about'])
      // Control: with room under the limit, the same refresh stores the canonical page.
      await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET indexing_config = indexing_config || '{"maxPages": 5}' WHERE project_id = $1`, [A])
      await send({ event: 'page.updated', url: `${base()}/about`, nonce: 'canonical-2' })
      await drain(queue, deps())
      expect((await docs(A)).map((d) => path(d.normalized_url)).sort()).toEqual(['/about', '/about-us'])
    } finally {
      about.body = original
    }
  })

  it('a new URL counts against the page limit; known pages still refresh', async () => {
    await send({ event: 'page.created', url: `${base()}/about` })
    await drain(queue, deps())
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET indexing_config = indexing_config || '{"maxPages": 1}' WHERE project_id = $1`, [A])
    await send({ event: 'page.created', url: `${base()}/blog`, nonce: 'x' })
    await send({ event: 'page.updated', url: `${base()}/about`, nonce: 'y' })
    await drain(queue, deps())
    expect((await docs(A)).map((d) => path(d.normalized_url))).toEqual(['/about'])
  })
})

describe('crawl rules and settings', () => {
  it('sitemaps and allowed subdomains are checked against the website; a new subdomain needs its own proof', async () => {
    const B = await unverified('Beta', `${fx.base('site-b.test')}/`)
    const [b] = await live(B)
    fx.sites['site-b.test']!['/.well-known/sitewise-verification.txt'] = { type: 'text/plain', body: b!.token }
    await checkNow(B)
    await expect(setCrawlRules(adminCtx(), B, { sitemapUrls: [`${fx.base('site-a.test')}/sitemap.xml`], allowedSubdomains: [] })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(setCrawlRules(adminCtx(), B, { sitemapUrls: [], allowedSubdomains: ['site-a.test'] })).rejects.toMatchObject({ code: 'invalid_request' })

    const w = await setCrawlRules(adminCtx(), B, { recrawlIntervalHours: 24, sitemapUrls: [`${fx.base('docs.site-b.test')}/sitemap.xml`], allowedSubdomains: ['Docs.Site-B.test'] })
    expect(w.indexingConfig).toMatchObject({ recrawlIntervalHours: 24, allowedSubdomains: ['docs.site-b.test'], sitemapUrls: [`${fx.base('docs.site-b.test')}/sitemap.xml`] })
    expect(w.verification).toEqual({ status: 'unverified', verified: false, missing: ['docs.site-b.test'] })
    expect((await live(B)).map((r) => [r.host, r.status])).toEqual([
      ['site-b.test', 'verified'],
      ['docs.site-b.test', 'pending'],
    ])
    expect(await auditActions(B)).toContain('website.crawl_rules')
  })

  it('a crawl reads the configured sitemaps and fetches allowed subdomains under their own robots.txt', async () => {
    const A = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
    const docsBase = fx.base('docs.site-a.test')
    fx.sites['site-a.test']!['/extra-sitemap.xml'] = { type: 'application/xml', body: `<urlset><url><loc>${docsBase}/guide</loc></url><url><loc>${docsBase}/secret</loc></url></urlset>` }
    fx.sites['docs.site-a.test'] = {
      '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /secret\n' },
      '/guide': { body: `<html><head><title>Guide</title></head><body><article><h1>Guide</h1>${paragraphs('How to set up the widget, step by step', 8)}</article></body></html>` },
      '/secret': { body: `<html><body><article>${paragraphs('Secret', 20)}</article></body></html>` },
    }
    await setCrawlRules(adminCtx(), A, { sitemapUrls: [`${fx.base('site-a.test')}/extra-sitemap.xml`], allowedSubdomains: ['docs.site-a.test'] })
    await crawl(A)
    await drain(queue, deps())
    const stored = (await docs(A)).map((d) => d.normalized_url)
    expect(stored).toContain(`${docsBase}/guide`)
    expect(stored).not.toContain(`${docsBase}/secret`)
    expect(fx.requests.some((r) => r.host === 'docs.site-a.test' && r.path === '/secret')).toBe(false)
  })

  it('saving general settings keeps exclusion rules, crawl rules and the schedule (and refuses to set them)', async () => {
    const A = await createFixtureClient('Acme', `${fx.base('site-a.test')}/`)
    await setExclusions(adminCtx(), A, ['/private/'])
    await setCrawlRules(adminCtx(), A, { recrawlIntervalHours: 24, sitemapUrls: [`${fx.base('site-a.test')}/extra.xml`], allowedSubdomains: [] })
    const updated = await updateWebsiteDetails(adminCtx(), A, { name: 'Acme renamed', indexingConfig: { maxPages: 10 } }, publicResolver)
    expect(updated.indexingConfig).toEqual({ maxPages: 10, excludePatterns: ['/private/'], recrawlIntervalHours: 24, sitemapUrls: [`${fx.base('site-a.test')}/extra.xml`], allowedSubdomains: [] })
    await expect(updateWebsiteDetails(adminCtx(), A, { indexingConfig: { excludePatterns: [] } }, publicResolver)).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('schedule: off, blocked while unverified, then due after the last completed crawl (never below the plan minimum)', async () => {
    const B = await unverified('Beta', `${fx.base('site-b.test')}/`)
    const schedule = () => withPlatformTx(adminCtx(), (db) => crawlSchedule(db, B))
    expect(await schedule()).toMatchObject({ recrawlIntervalHours: 168, effectiveHours: 168, nextRunAt: null, blockedBy: 'not_verified' })
    await overrideVerification(adminCtx(), B, 'Our own staging site for tests')
    await drain(queue, deps())
    await setCrawlRules(adminCtx(), B, { recrawlIntervalHours: 2, sitemapUrls: [], allowedSubdomains: [] })
    const s = await schedule()
    expect(s).toMatchObject({ recrawlIntervalHours: 2, effectiveHours: 2, minRecrawlHours: 1, blockedBy: null })
    expect(new Date(s.nextRunAt!).getTime() - new Date(s.lastCompletedAt!).getTime()).toBe(2 * 3_600_000)
    await setCrawlRules(adminCtx(), B, { recrawlIntervalHours: 0, sitemapUrls: [], allowedSubdomains: [] })
    expect(await schedule()).toMatchObject({ effectiveHours: 0, nextRunAt: null, blockedBy: 'off' })
  })
})
