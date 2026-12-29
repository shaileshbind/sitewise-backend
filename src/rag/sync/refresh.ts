import { createHash } from 'node:crypto'

import { getCoreEnv } from '../config/env'
import { EXTRACTOR_VERSION } from '../crawler/extract'
import { readFetchedPage } from '../crawler/rendering'
import { robotsForOrigin } from '../crawler/robots'
import { inHostScope, isExcluded, looksLikeNonHtml, normalizeCrawlUrl, onSiteScheme, websiteScope } from '../crawler/urls'
import { fetcherFor, storePage, type CrawlerDeps } from '../crawler/worker'
import { getOwnClient } from '../db/repositories/clients'
import { activeCrawlJob } from '../db/repositories/crawl'
import { countWebsitePages, findWebsiteDocument, recordMiss, touchDocument } from '../db/repositories/documents'
import { deferRefreshRequest, settleRefreshRequest } from '../db/repositories/sync'
import { canCrawl, getOwnWebsite } from '../db/repositories/websites'
import { withProjectTx } from '../db/tx'
import { pageCap } from '../domain/limits'
import { consumeRateLimit } from '../http/rateLimit'
import { backoffSeconds, type JobPayloads } from '../jobs/queue'
import { log } from '../logging/logger'
import { FetchBlockedError, FetchFailedError, HTML_TYPES } from '../net/safeFetch'
import { createProjectContext, type ProjectContext } from '../tenancy/context'

/**
 * `page.refresh` (PLAN_V2 §10): one URL from a site webhook, outside any crawl job (a crawl may run at the same
 * time). Same rules as a crawled page: verified website, scope, exclusions, robots.txt (cached 10 minutes per site),
 * the politeness limit shared with crawls, a conditional request, then the crawler's extract (rendering the page when
 * the website asks for it) → Markdown → store.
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
  const outcome = await refreshPage(ctx, data, deps)
  // Deferred: a retry job holds the outbox row, or the row is back in the outbox waiting for a politeness slot.
  if (outcome !== 'deferred') await withProjectTx(ctx, (db) => settleRefreshRequest(db, data.url, data.requestedAt))
  return outcome
}

async function refreshPage(ctx: ProjectContext, data: JobPayloads['page.refresh'], deps: CrawlerDeps): Promise<RefreshOutcome> {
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
        // Waiting for a politeness slot isn't a failed attempt: the row goes back to the outbox, no new job.
        await withProjectTx(ctx, (db) => deferRefreshRequest(db, data.url, rl.retryAfterSeconds))
        return 'deferred'
      }
    }

    // 3. Fetch, conditionally when we have the page as the current extractor read it.
    const current = doc && doc.status !== 'tombstoned' && doc.extractorVersion === EXTRACTOR_VERSION
    const res = await fetcher.fetch(url, { accept: HTML_TYPES, conditional: current ? { etag: doc.etag, lastModified: doc.lastModified } : {} })
    const missThreshold = website.indexingConfig.missThreshold ?? deps.missThreshold ?? DEFAULT_MISS_THRESHOLD
    if (res.status === 304) {
      if (doc) await withProjectTx(ctx, (db) => touchDocument(db, doc.id))
      return 'unchanged'
    }
    if (res.status === 404 || res.status === 410) {
      if (doc) await withProjectTx(ctx, (db) => recordMiss(db, doc.id, missThreshold))
      return 'removed'
    }
    // Rendered in the browser first when the website asks for it, exactly as a crawl would.
    const { page, note } = await readFetchedPage(res, { website, rules, userAgent, deps })
    if (note) log.info('page refresh not rendered', { projectId: ctx.projectId, note })
    if (page.noindex || page.placeholder) {
      if (doc) await withProjectTx(ctx, (db) => recordMiss(db, doc.id, missThreshold))
      return 'removed'
    }
    if (page.text.length < MIN_TEXT_CHARS) return 'skipped'

    // 4. Store under the same key a crawl would use: an in-scope canonical URL, else the URL we ended up at.
    const scope = websiteScope(website)
    const finalUrl = normalizeCrawlUrl(res.url) ?? url
    const key = onSiteScheme(page.canonical && inHostScope(new URL(page.canonical).hostname, scope) ? page.canonical : finalUrl, website.websiteUrl, scope)
    if (isExcluded(key, website.indexingConfig.excludePatterns)) return 'skipped'
    // Seen by an unfinished crawl, so that crawl's end-of-run sweep doesn't count the page as missing. The page limit
    // is checked again on the key actually stored (a canonical or redirect target can be a new page), under the
    // website row's lock so concurrent refreshes can't overshoot it.
    const saved = await withProjectTx(ctx, async (db) => {
      if (key !== url && !(await findWebsiteDocument(db, key))) {
        await db.query(`SELECT 1 FROM rag_websites WHERE project_id = $1 FOR UPDATE`, [ctx.projectId])
        const client = await getOwnClient(db)
        if (!client || (await countWebsitePages(db)) >= pageCap(getCoreEnv().CRAWLER_MAX_PAGES, client.limits, website.indexingConfig.maxPages)) return null
      }
      return storePage(db, { key, page, res, crawlJobId: activeCrawlId })
    })
    if (!saved) {
      log.info('page refresh skipped: page limit reached', { projectId: ctx.projectId })
      return 'skipped'
    }
    return saved.changed ? 'stored' : 'unchanged'
  } catch (err) {
    if (err instanceof FetchFailedError && err.retryable) return retry(backoffSeconds(attempt + 1))
    if (err instanceof FetchBlockedError || err instanceof FetchFailedError) return 'skipped'
    throw err
  } finally {
    await fetcher.close()
  }
}
