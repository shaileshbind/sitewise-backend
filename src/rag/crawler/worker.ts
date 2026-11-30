import { createHash } from 'node:crypto'

import { getCoreEnv } from '../config/env'
import { canIndex, getOwnWebsite, isBeingDeleted, type Website } from '../db/repositories/websites'
import {
  addToFrontier,
  ensureWebsiteSource,
  finishUrl,
  getCrawlJob,
  getFrontierUrl,
  markUrlFetching,
  openUrlCount,
  saveRobots,
  setUrlPending,
  skipOpenUrls,
  transitionJob,
  requestDispatch,
  type CrawlJob,
  type NewFrontierUrl,
} from '../db/repositories/crawl'
import { supersedeIfCmsOwned } from '../db/repositories/cms'
import { findWebsiteDocument, markDocumentSeen, missUnseenWebsiteDocuments, recordMiss, upsertWebsiteDocument } from '../db/repositories/documents'
import { withProjectTx, type ProjectDb } from '../db/tx'
import { consumeRateLimit } from '../http/rateLimit'
import { backoffSeconds, type JobPayloads, type JobQueue } from '../jobs/queue'
import { log } from '../logging/logger'
import type { IpVerdict } from '../net/ipPolicy'
import { createSafeFetcher, FetchBlockedError, FetchFailedError, HTML_TYPES, SITEMAP_TYPES, type SafeFetcher } from '../net/safeFetch'
import type { Resolver } from '../net/websiteUrl'
import { createProjectContext, type ProjectContext } from '../tenancy/context'
import { VERIFICATION_PAUSE_ERROR } from '../verification/service'
import type { ExtractedPage } from './extract'
import { readFetchedPage, type Renderer } from './rendering'
import { fetchRobots, parseRobots, robotsForOrigin, type RobotsRules } from './robots'
import { MAX_SITEMAP_FILES, MAX_SITEMAP_URLS, parseSitemap } from './sitemap'
import { inHostScope, isExcluded, looksLikeNonHtml, normalizeCrawlUrl, websiteScope, type HostScope } from './urls'

/**
 * Crawl job handlers (section 6). Each task is small and resumable: `crawl.plan` reads robots.txt and sitemaps and
 * seeds the frontier; each `crawl.page` fetches and processes one URL. All state lives in rag_crawl_jobs /
 * rag_crawl_urls, so pause, resume, cancel and crashes are safe between tasks.
 *
 * Every task re-loads the website in a project-scoped transaction and stops if it (or its client) may no longer be indexed.
 * The fetch is scoped to the client's own host: a project ID in a payload can't point a crawl at another site,
 * because the URL always comes from that project's own rows.
 */

export type CrawlerDeps = {
  queue: JobQueue
  /** Minimum gap between requests to one host. Robots Crawl-delay raises it (capped at 10 s). */
  minDelayMs?: number
  maxAttempts?: number
  missThreshold?: number
  // Network overrides for tests (a loopback fixture site). Production uses the defaults.
  resolver?: Resolver
  checkAddress?: (ip: string) => IpVerdict
  allowedPorts?: readonly number[]
  /** Time allowed for reading sitemaps while planning a crawl (tests shorten it). */
  planBudgetMs?: number
  /** The worker's headless browser for websites that ask for JavaScript rendering (ADR-064); none: never rendered. */
  renderer?: Renderer
}

const DEFAULT_MIN_DELAY_MS = 1_000
/** Well under crawl.plan's 600 s expiry. */
const PLAN_BUDGET_MS = 240_000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_MISS_THRESHOLD = 3
const MIN_TEXT_CHARS = 50

const systemContext = (projectId: string, job: string): ProjectContext =>
  createProjectContext({ projectId, actor: { type: 'system', job }, scopes: [], meta: { requestId: `job_${job}`, ip: null } })

const scopeOf = (client: Website): HostScope => websiteScope(client)

export function fetcherFor(client: Website, deps: CrawlerDeps): SafeFetcher {
  const scope = scopeOf(client)
  return createSafeFetcher({
    userAgent: getCoreEnv().CRAWLER_USER_AGENT,
    inScope: (u) => inHostScope(u.hostname, scope),
    resolver: deps.resolver,
    checkAddress: deps.checkAddress,
    allowedPorts: deps.allowedPorts,
  })
}

export const pageSingletonKey = (urlId: string, attempt: number) => `page:${urlId}:${attempt}`

export async function enqueuePages(queue: JobQueue, projectId: string, crawlJobId: string, urls: { id: string; attempts?: number; delaySeconds?: number }[]): Promise<void> {
  if (urls.length === 0) return
  await queue.sendMany(
    'crawl.page',
    urls.map((u) => ({
      data: { projectId, crawlJobId, urlId: u.id },
      opts: { singletonKey: pageSingletonKey(u.id, u.attempts ?? 0), groupId: projectId, startAfterSeconds: u.delaySeconds },
    })),
  )
}

// Robots rules are parsed once per job per worker process.
const robotsCache = new Map<string, RobotsRules>()
function robotsFor(job: CrawlJob & { robotsTxt: string | null }, userAgent: string): RobotsRules {
  let rules = robotsCache.get(job.id)
  if (!rules) {
    const origin = new URL(job.seedUrl).origin
    rules = parseRobots(`${origin}/robots.txt`, job.robotsStatus, job.robotsTxt, userAgent)
    if (robotsCache.size > 200) robotsCache.delete(robotsCache.keys().next().value!)
    robotsCache.set(job.id, rules)
  }
  return rules
}

/** Whether this crawl task may go on: the website may be indexed and its domain is verified. */
const mayCrawl = (website: Website | null): website is Website => !!website && canIndex(website) && website.verification.verified

/**
 * Website or client gone inactive, or the domain no longer verified, mid-crawl: its job pauses (data kept); if
 * either is being deleted, it is cancelled.
 */
async function stopForWebsite(db: ProjectDb, job: CrawlJob, website: Website | null): Promise<void> {
  if (!website || isBeingDeleted(website)) {
    await transitionJob(db, job.projectId, job.id, ['queued', 'running', 'paused'], 'cancelled', { finished: true, error: 'Website deleted' })
    await skipOpenUrls(db, job.projectId, job.id, 'website deleted')
  } else {
    const error = canIndex(website) ? VERIFICATION_PAUSE_ERROR : 'Website or client inactive'
    await transitionJob(db, job.projectId, job.id, ['queued', 'running'], 'paused', { error })
  }
}

// --- crawl.plan ----------------------------------------------------------------------------------------------------

export async function handleCrawlPlan(data: JobPayloads['crawl.plan'], deps: CrawlerDeps): Promise<void> {
  const ctx = systemContext(data.projectId, 'crawl.plan')
  const start = await withProjectTx(ctx, async (db) => {
    const client = await getOwnWebsite(db)
    const job = await getCrawlJob(db, data.crawlJobId, { forUpdate: true })
    if (!job || job.state !== 'queued') return null
    if (!mayCrawl(client)) {
      await stopForWebsite(db, job, client)
      return null
    }
    const running = await transitionJob(db, job.projectId, job.id, ['queued'], 'running', { started: true })
    return running ? { client, job: running } : null
  })
  if (!start) return

  const { client, job } = start
  const userAgent = getCoreEnv().CRAWLER_USER_AGENT
  const fetcher = fetcherFor(client, deps)
  const seed = new URL(job.seedUrl)
  try {
    // robots.txt first (RFC 9309): 4xx = no rules, 5xx/unreachable = stop.
    const { status: robotsStatus, body: robotsBody, rules } = await fetchRobots(fetcher, seed.origin, userAgent)
    if (robotsStatus === null || robotsStatus >= 500) {
      await withProjectTx(ctx, async (db) => {
        await saveRobots(db, job.id, { status: robotsStatus, body: null, crawlDelayMs: 0 })
        await transitionJob(db, job.projectId, job.id, ['running'], 'failed', { finished: true, error: 'robots.txt could not be fetched; crawling is not allowed until it can' })
      })
      return
    }

    // Sitemaps: those named in robots.txt plus /sitemap.xml, following nested indexes.
    const scope = scopeOf(client)
    const seeds: NewFrontierUrl[] = []
    const seedUrl = normalizeCrawlUrl(job.seedUrl)
    if (seedUrl) seeds.push({ url: seedUrl, depth: 0, discoveredFrom: 'seed' })
    const configured = client.indexingConfig.sitemapUrls ?? []
    const queueSm = [...new Set([...configured, ...rules.sitemaps, `${seed.origin}/sitemap.xml`].map((s) => normalizeCrawlUrl(s)).filter((s): s is string => !!s))]
    const seenSm = new Set<string>()
    // An overall time budget, so slow sitemaps can't hold a planning slot past the job's expiry (Phase 8 review); the
    // start URL and whatever was read by then still seed the crawl, and links are followed as usual.
    const planDeadline = Date.now() + (deps.planBudgetMs ?? PLAN_BUDGET_MS)
    while (queueSm.length && seenSm.size < MAX_SITEMAP_FILES && seeds.length < Math.min(job.maxPages, MAX_SITEMAP_URLS)) {
      if (Date.now() > planDeadline) {
        log.info('sitemap reading stopped at the planning time budget', { projectId: job.projectId, crawlJobId: job.id, sitemapsRead: seenSm.size })
        break
      }
      const sm = queueSm.shift()!
      if (seenSm.has(sm) || !inHostScope(new URL(sm).hostname, scope)) continue
      seenSm.add(sm)
      try {
        const res = await fetcher.fetch(sm, { accept: SITEMAP_TYPES })
        if (res.status !== 200) continue
        const parsed = parseSitemap(res.body)
        for (const child of parsed.sitemaps) {
          const n = normalizeCrawlUrl(child, sm)
          if (n) queueSm.push(n)
        }
        for (const entry of parsed.urls) {
          const n = normalizeCrawlUrl(entry.loc, sm)
          if (!n || !inHostScope(new URL(n).hostname, scope) || looksLikeNonHtml(n) || !rules.isAllowed(n) || isExcluded(n, client.indexingConfig.excludePatterns)) continue
          seeds.push({ url: n, depth: 0, discoveredFrom: 'sitemap', sitemapLastmod: entry.lastmod })
        }
      } catch (err) {
        log.info('sitemap skipped', { projectId: job.projectId, crawlJobId: job.id, reason: (err as Error).message })
      }
    }

    await withProjectTx(ctx, async (db) => {
      const locked = await getCrawlJob(db, job.id, { forUpdate: true })
      if (!locked || locked.state !== 'running') return
      await ensureWebsiteSource(db, job.projectId)
      await saveRobots(db, job.id, { status: robotsStatus, body: robotsBody, crawlDelayMs: rules.crawlDelayMs })
      const { added } = await addToFrontier(db, locked, seeds)
      if (added.length === 0) {
        await transitionJob(db, job.projectId, job.id, ['running'], 'failed', { finished: true, error: 'Nothing to crawl: the start URL is disallowed or invalid' })
        return
      }
      // The dispatcher enqueues the page tasks (one place that knows how to resume a job).
      await requestDispatch(db, job.projectId, job.id)
    })
  } finally {
    await fetcher.close()
  }
}

// --- crawl.page ----------------------------------------------------------------------------------------------------

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest()

/**
 * Stores a fetched page under its document key (shared by crawls and single-page refreshes). The CMS copy of the
 * same page wins (section 7): the crawled copy is kept but out of search.
 */
export async function storePage(
  db: ProjectDb,
  p: { key: string; page: ExtractedPage; res: { url: string; etag: string | null; lastModified: string | null }; crawlJobId: string | null },
): Promise<{ id: string; changed: boolean }> {
  const sourceId = await ensureWebsiteSource(db, db.ctx.projectId)
  const saved = await upsertWebsiteDocument(db, {
    sourceId,
    normalizedUrl: p.key,
    sourceUrl: p.key,
    title: p.page.title,
    language: p.page.language,
    body: p.page.text,
    metadata: { ...p.page.meta, fetchedUrl: p.res.url },
    contentHash: sha256(`${p.page.title ?? ''}\n${p.page.text}`),
    etag: p.res.etag,
    lastModified: p.res.lastModified,
    crawlJobId: p.crawlJobId,
  })
  await supersedeIfCmsOwned(db, saved.id, p.key)
  return saved
}

type PageOutcome =
  | { kind: 'requeue'; delaySeconds: number; attempts: number; refund: boolean; error?: string }
  | {
      kind: 'finish'
      status: 'done' | 'unchanged' | 'skipped' | 'failed' | 'blocked' | 'gone'
      httpStatus?: number
      finalUrl?: string
      documentId?: string | null
      error?: string
      links?: string[]
      depth: number
      rendered?: boolean
    }

export async function handleCrawlPage(data: JobPayloads['crawl.page'], deps: CrawlerDeps): Promise<void> {
  const ctx = systemContext(data.projectId, 'crawl.page')
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const minDelayMs = deps.minDelayMs ?? DEFAULT_MIN_DELAY_MS

  // 1. Re-check client and job, claim the URL.
  const claim = await withProjectTx(ctx, async (db) => {
    const client = await getOwnWebsite(db)
    const job = await getCrawlJob(db, data.crawlJobId, { forUpdate: true })
    if (!job) return null
    if (!mayCrawl(client)) {
      await stopForWebsite(db, job, client)
      return null
    }
    if (job.state !== 'running') return null // paused: URL stays pending; cancelled: already skipped
    const url = await getFrontierUrl(db, job.id, data.urlId)
    if (!url || url.status !== 'pending') return null // already handled (duplicate delivery)
    const doc = await findWebsiteDocument(db, url.url)
    await markUrlFetching(db, url.id)
    return { client, job, url: { ...url, attempts: url.attempts + 1 }, doc }
  })
  if (!claim) return
  const { client, job, url, doc } = claim
  const userAgent = getCoreEnv().CRAWLER_USER_AGENT
  const host = new URL(url.url).host

  const outcome = await (async (): Promise<PageOutcome> => {
    // 2. Politeness: one request per host per delay window, shared by all workers.
    const delayMs = Math.max(minDelayMs, job.crawlDelayMs)
    if (delayMs > 0) {
      const rl = await consumeRateLimit(`crawlhost:${host}`, 1, Math.max(1, Math.ceil(delayMs / 1000)))
      if (!rl.allowed) return { kind: 'requeue', delaySeconds: rl.retryAfterSeconds, attempts: url.attempts - 1, refund: true }
    }

    // 3. Exclusion rules (an admin may have added one mid-crawl), then robots.txt.
    if (isExcluded(url.url, client.indexingConfig.excludePatterns)) return { kind: 'finish', status: 'skipped', error: 'excluded by rule', depth: url.depth }
    // The seed host's rules are stored on the job; another host in scope (a subdomain) has its own robots.txt.
    const origin = new URL(url.url).origin
    let rules: RobotsRules
    if (origin === new URL(job.seedUrl).origin) rules = robotsFor(job, userAgent)
    else {
      const fetcher = fetcherFor(client, deps)
      try {
        const r = await robotsForOrigin(fetcher, origin, userAgent)
        if (r === 'unavailable') {
          return url.attempts < maxAttempts
            ? { kind: 'requeue', delaySeconds: backoffSeconds(url.attempts), attempts: url.attempts, refund: false, error: 'robots.txt unavailable' }
            : { kind: 'finish', status: 'blocked', error: 'robots.txt unavailable', depth: url.depth }
        }
        rules = r
      } finally {
        await fetcher.close()
      }
    }
    if (!rules.isAllowed(url.url)) return { kind: 'finish', status: 'blocked', error: 'disallowed by robots.txt', depth: url.depth }

    // 4. Incremental: sitemap says unchanged since our last fetch → no request at all.
    const incremental = job.kind === 'incremental' || job.kind === 'scheduled'
    if (incremental && doc && url.sitemapLastmod && doc.lastFetchedAt && url.sitemapLastmod <= doc.lastFetchedAt && doc.status !== 'tombstoned') {
      return { kind: 'finish', status: 'unchanged', documentId: doc.id, error: undefined, depth: url.depth }
    }

    // 5. Fetch.
    const fetcher = fetcherFor(client, deps)
    try {
      const res = await fetcher.fetch(url.url, {
        accept: HTML_TYPES,
        conditional: incremental && doc && doc.status !== 'tombstoned' ? { etag: doc.etag, lastModified: doc.lastModified } : {},
      })
      if (res.status === 304) return { kind: 'finish', status: 'unchanged', httpStatus: 304, documentId: doc?.id ?? null, depth: url.depth }
      if (res.status === 404 || res.status === 410) return { kind: 'finish', status: 'gone', httpStatus: res.status, documentId: doc?.id ?? null, depth: url.depth }

      // Extract, rendering the page in the browser first if the website asks for it (a note says why it wasn't).
      const { page, rendered, note } = await readFetchedPage(res, { website: client, rules, userAgent, deps })
      const links = page.nofollow ? [] : page.links
      if (page.noindex) return { kind: 'finish', status: 'skipped', httpStatus: res.status, finalUrl: res.url, documentId: doc?.id ?? null, error: 'noindex', links, depth: url.depth, rendered }
      if (page.text.length < MIN_TEXT_CHARS) {
        return { kind: 'finish', status: 'skipped', httpStatus: res.status, finalUrl: res.url, error: note ? `no readable content; ${note}` : 'no readable content', links, depth: url.depth, rendered }
      }

      // The document key: an in-scope canonical URL, else the URL we ended up at.
      const scope = scopeOf(client)
      const finalUrl = normalizeCrawlUrl(res.url) ?? url.url
      const key = page.canonical && inHostScope(new URL(page.canonical).hostname, scope) ? page.canonical : finalUrl
      if (isExcluded(key, client.indexingConfig.excludePatterns)) return { kind: 'finish', status: 'skipped', httpStatus: res.status, finalUrl: res.url, error: 'excluded by rule', depth: url.depth }

      const documentId = await withProjectTx(ctx, (db) => storePage(db, { key, page, res, crawlJobId: job.id }))
      return {
        kind: 'finish',
        status: documentId.changed ? 'done' : 'unchanged',
        httpStatus: res.status,
        finalUrl: res.url,
        documentId: documentId.id,
        links,
        depth: url.depth,
        rendered,
        error: note ?? undefined,
      }
    } catch (err) {
      if (err instanceof FetchBlockedError) return { kind: 'finish', status: 'skipped', error: err.reason, depth: url.depth }
      if (err instanceof FetchFailedError && err.retryable && url.attempts < maxAttempts) {
        return { kind: 'requeue', delaySeconds: backoffSeconds(url.attempts), attempts: url.attempts, refund: false, error: err.reason }
      }
      const reason = err instanceof FetchFailedError ? err.reason : 'unexpected error'
      if (!(err instanceof FetchFailedError)) log.error('crawl page error', { projectId: job.projectId, crawlJobId: job.id, urlId: url.id, err })
      return { kind: 'finish', status: 'failed', error: reason, documentId: doc?.id ?? null, depth: url.depth }
    } finally {
      await fetcher.close()
    }
  })()

  // 6. Record the outcome, grow the frontier, maybe finish the job, all under the job lock.
  const missThreshold = client.indexingConfig.missThreshold ?? deps.missThreshold ?? DEFAULT_MISS_THRESHOLD
  const toEnqueue = await withProjectTx(ctx, async (db) => {
    const locked = await getCrawlJob(db, job.id, { forUpdate: true })
    if (!locked) return null

    if (outcome.kind === 'requeue') {
      await setUrlPending(db, url.id, { refundAttempt: outcome.refund, error: outcome.error ?? null })
      return locked.state === 'running' ? [{ id: url.id, attempts: outcome.attempts, delaySeconds: outcome.delaySeconds }] : []
    }

    if (outcome.status === 'gone' && outcome.documentId) await recordMiss(db, outcome.documentId, missThreshold, job.id)
    if (outcome.status === 'skipped' && outcome.error === 'noindex' && outcome.documentId) await recordMiss(db, outcome.documentId, missThreshold, job.id)
    if (outcome.status === 'unchanged' && outcome.documentId) await markDocumentSeen(db, outcome.documentId, job.id, { fetched: outcome.httpStatus === 304 })
    // A transient failure is not evidence the page is gone: keep it as seen.
    if (outcome.status === 'failed' && outcome.documentId) await markDocumentSeen(db, outcome.documentId, job.id, { fetched: false })

    await finishUrl(db, job.id, url.id, {
      status: outcome.status,
      httpStatus: outcome.httpStatus,
      finalUrl: outcome.finalUrl,
      documentId: outcome.status === 'gone' ? null : (outcome.documentId ?? null),
      error: outcome.error,
      rendered: outcome.rendered,
    })

    let added: string[] = []
    if (locked.state === 'running' && outcome.links?.length && outcome.depth < locked.maxDepth) {
      const rules = robotsFor(locked, userAgent)
      const scope = scopeOf(client)
      const candidates = outcome.links
        .filter((l) => inHostScope(new URL(l).hostname, scope) && !looksLikeNonHtml(l) && rules.isAllowed(l) && !isExcluded(l, client.indexingConfig.excludePatterns))
        .map((l) => ({ url: l, depth: outcome.depth + 1, discoveredFrom: 'link' as const }))
      added = (await addToFrontier(db, locked, candidates)).added
    }

    if ((await openUrlCount(db, job.id)) === 0) await completeJob(db, locked, missThreshold)
    return added.map((id) => ({ id }))
  })
  if (toEnqueue?.length) await enqueuePages(deps.queue, job.projectId, job.id, toEnqueue)
}

/** Every URL is settled: mark the job complete and, for a full view of the site, miss pages it no longer has. */
async function completeJob(db: ProjectDb, job: CrawlJob, missThreshold: number): Promise<void> {
  const done = await transitionJob(db, job.projectId, job.id, ['running'], 'completed', { finished: true })
  if (!done) return
  if (!done.frontierTruncated) {
    const { tombstoned, deleted } = await missUnseenWebsiteDocuments(db, job.id, missThreshold)
    if (tombstoned || deleted) log.info('crawl removed pages', { projectId: job.projectId, crawlJobId: job.id, tombstoned, deleted })
  }
}
