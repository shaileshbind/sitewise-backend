import { createHash } from 'node:crypto'

import { getCoreEnv } from '../config/env'
import { extractPage } from '../crawler/extract'
import { productToken, robotsForOrigin } from '../crawler/robots'
import { inHostScope, isExcluded, looksLikeNonHtml, normalizeCrawlUrl, websiteScope } from '../crawler/urls'
import { fetcherFor, storePage, type CrawlerDeps } from '../crawler/worker'
import { getOwnClient } from '../db/repositories/clients'
import { activeCrawlJob } from '../db/repositories/crawl'
import { countWebsitePages, findWebsiteDocument, recordMiss, touchDocument } from '../db/repositories/documents'
import { canCrawl, getOwnWebsite } from '../db/repositories/websites'
import { withProjectTx } from '../db/tx'
import { pageCap } from '../domain/limits'
import { consumeRateLimit } from '../http/rateLimit'
import { backoffSeconds, type JobPayloads } from '../jobs/queue'
import { log } from '../logging/logger'
import { FetchBlockedError, FetchFailedError, HTML_TYPES } from '../net/safeFetch'
import { createProjectContext } from '../tenancy/context'

/**
 * `page.refresh` (PLAN_V2 §10): one URL from a site webhook, outside any crawl job (a crawl may run at the same
 * time). Same rules as a crawled page: verified website, scope, exclusions, robots.txt (cached 10 minutes per site),
 * the politeness limit shared with crawls, a conditional request, then the crawler's extract → Markdown → store.
 *
 * `page.deleted` is checked, not trusted: 404, 410 or noindex hides the page at once (tombstone); a 200 is an update.
 * A URL not yet known counts against the website's page limit.
 */

export type RefreshOutcome = 'stored' | 'unchanged' | 'removed' | 'deferred' | 'skipped'

const MAX_ATTEMPTS = 3
const MIN_TEXT_CHARS = 50
const DEFAULT_MIN_DELAY_MS = 1_000
const DEFAULT_MISS_THRESHOLD = 3

export async function handlePageRefresh(data: JobPayloads['page.refresh'], deps: CrawlerDeps): Promise<RefreshOutcome> {
  const ctx = createProjectContext({ projectId: data.projectId, actor: { type: 'system', job: 'page.refresh' }, scopes: [], meta: { requestId: 'job_page.refresh', ip: null } })
  const attempt = data.attempt ?? 0
  const retry = async (delaySeconds: number): Promise<RefreshOutcome> => {
    if (attempt + 1 >= MAX_ATTEMPTS) return 'skipped'
    await deps.queue.send('page.refresh', { ...data, attempt: attempt + 1 }, { singletonKey: `refresh:${data.projectId}:${createHash('sha256').update(data.url).digest('hex').slice(0, 32)}:${attempt + 1}`, groupId: data.projectId, startAfterSeconds: delaySeconds })
    return 'deferred'
  }

  // 1. Re-check everything against the website's own rows: the URL in the payload is only a hint.
  const prepared = await withProjectTx(ctx, async (db) => {
    const website = await getOwnWebsite(db)
    if (!website || !canCrawl(website)) return null
    const url = normalizeCrawlUrl(data.url)
    if (!url || !inHostScope(new URL(url).hostname, websiteScope(website)) || looksLikeNonHtml(url) || isExcluded(url, website.indexingConfig.excludePatterns)) return null
    const doc = await findWebsiteDocument(db, url)
    if (!doc) {
      const client = await getOwnClient(db)
      if (!client || (await countWebsitePages(db)) >= pageCap(getCoreEnv().CRAWLER_MAX_PAGES, client.limits, website.indexingConfig.maxPages)) return 'page_limit' as const
    }
    const crawl = await activeCrawlJob(db, data.projectId)
    return { website, url, doc, activeCrawlId: crawl?.id ?? null }
  })
  if (prepared === null) return 'skipped'
  if (prepared === 'page_limit') {
    log.info('page refresh skipped: page limit reached', { projectId: data.projectId })
    return 'skipped'
  }
  const { website, url, doc, activeCrawlId } = prepared
  const userAgent = getCoreEnv().CRAWLER_USER_AGENT
  const target = new URL(url)

  const fetcher = fetcherFor(website, deps)
  try {
    // 2. robots.txt of this site, then the politeness limit shared with crawls.
    const rules = await robotsForOrigin(fetcher, target.origin, userAgent)
    if (rules === 'unavailable') return retry(backoffSeconds(attempt + 1))
    if (!rules.isAllowed(url)) return 'skipped'
    const delayMs = Math.max(deps.minDelayMs ?? DEFAULT_MIN_DELAY_MS, rules.crawlDelayMs)
    if (delayMs > 0) {
      const rl = await consumeRateLimit(`crawlhost:${target.host}`, 1, Math.max(1, Math.ceil(delayMs / 1000)))
      if (!rl.allowed) {
        // Waiting for a politeness slot isn't a failed attempt.
        await deps.queue.send('page.refresh', data, { singletonKey: `refresh:${data.projectId}:${createHash('sha256').update(url).digest('hex').slice(0, 32)}:wait:${Date.now()}`, groupId: data.projectId, startAfterSeconds: rl.retryAfterSeconds })
        return 'deferred'
      }
    }

    // 3. Fetch, conditionally when we have the page.
    const res = await fetcher.fetch(url, { accept: HTML_TYPES, conditional: doc && doc.status !== 'tombstoned' ? { etag: doc.etag, lastModified: doc.lastModified } : {} })
    const missThreshold = website.indexingConfig.missThreshold ?? deps.missThreshold ?? DEFAULT_MISS_THRESHOLD
    if (res.status === 304) {
      if (doc) await withProjectTx(ctx, (db) => touchDocument(db, doc.id))
      return 'unchanged'
    }
    if (res.status === 404 || res.status === 410) {
      if (doc) await withProjectTx(ctx, (db) => recordMiss(db, doc.id, missThreshold))
      return 'removed'
    }
    const page = extractPage(res.body.toString('utf8'), res.url, { xRobotsTag: res.xRobotsTag, botToken: productToken(userAgent) })
    if (page.noindex) {
      if (doc) await withProjectTx(ctx, (db) => recordMiss(db, doc.id, missThreshold))
      return 'removed'
    }
    if (page.text.length < MIN_TEXT_CHARS) return 'skipped'

    // 4. Store under the same key a crawl would use: an in-scope canonical URL, else the URL we ended up at.
    const scope = websiteScope(website)
    const finalUrl = normalizeCrawlUrl(res.url) ?? url
    const key = page.canonical && inHostScope(new URL(page.canonical).hostname, scope) ? page.canonical : finalUrl
    if (isExcluded(key, website.indexingConfig.excludePatterns)) return 'skipped'
    // Seen by an unfinished crawl, so that crawl's end-of-run sweep doesn't count the page as missing.
    const saved = await withProjectTx(ctx, (db) => storePage(db, { key, page, res, crawlJobId: activeCrawlId }))
    return saved.changed ? 'stored' : 'unchanged'
  } catch (err) {
    if (err instanceof FetchFailedError && err.retryable) return retry(backoffSeconds(attempt + 1))
    if (err instanceof FetchBlockedError || err instanceof FetchFailedError) return 'skipped'
    throw err
  } finally {
    await fetcher.close()
  }
}
