import robotsParser from 'robots-parser'

import { FetchBlockedError, HTML_TYPES, TEXT_TYPES, type SafeFetcher } from '../net/safeFetch'

/**
 * robots.txt handling (RFC 9309). The fetched file is stored on the crawl job so every page task applies the same
 * rules without refetching it.
 *
 * - 2xx: rules apply.
 * - 4xx (incl. 404): no restrictions.
 * - 5xx or unreachable: treated as "disallow everything" (RFC 9309 §2.3.1.4); the crawl fails and can be retried.
 */

export type RobotsRules = {
  isAllowed: (url: string) => boolean
  crawlDelayMs: number
  sitemaps: string[]
}

export const MAX_CRAWL_DELAY_MS = 10_000

/** The product token robots.txt groups are matched against, e.g. "RagAiSearchBot" from "RagAiSearchBot/0.1 (+url)". */
export function productToken(userAgent: string): string {
  return userAgent.split(/[/\s]/)[0] || userAgent
}

/**
 * Fetches and parses `<origin>/robots.txt`. status is null when it couldn't be fetched (treated as 5xx). An HTML
 * "robots.txt" is a soft 404 page, not rules; a redirect off the site counts as no file.
 */
export async function fetchRobots(fetcher: SafeFetcher, origin: string, userAgent: string): Promise<{ status: number | null; body: string | null; rules: RobotsRules }> {
  const robotsUrl = `${origin}/robots.txt`
  let status: number | null = null
  let body: string | null = null
  try {
    const res = await fetcher.fetch(robotsUrl, { accept: [...TEXT_TYPES, ...HTML_TYPES] })
    status = res.status === 304 ? 200 : res.status
    body = res.status === 200 && res.contentType === 'text/plain' ? res.body.toString('utf8') : ''
    if (res.status === 200 && res.contentType !== 'text/plain') status = 404
  } catch (err) {
    status = err instanceof FetchBlockedError && /outside the site scope|redirect leaves/.test(err.reason) ? 404 : null
  }
  return { status, body, rules: parseRobots(robotsUrl, status, body, userAgent) }
}

const ROBOTS_TTL_MS = 10 * 60 * 1000
const originCache = new Map<string, { rules: RobotsRules; expires: number }>()

/**
 * robots.txt of one origin, cached for 10 minutes per worker process (single-page refreshes, and crawled pages on a
 * host other than the crawl's seed host). 'unavailable' (5xx, unreachable) means: don't fetch now, retry later.
 */
export async function robotsForOrigin(fetcher: SafeFetcher, origin: string, userAgent: string, now = Date.now()): Promise<RobotsRules | 'unavailable'> {
  const hit = originCache.get(origin)
  if (hit && hit.expires > now) return hit.rules
  const { status, rules } = await fetchRobots(fetcher, origin, userAgent)
  if (status === null || status >= 500) return 'unavailable'
  if (originCache.size > 1000) originCache.delete(originCache.keys().next().value!)
  originCache.set(origin, { rules, expires: now + ROBOTS_TTL_MS })
  return rules
}

/** Tests only: forget cached robots rules. */
export function clearRobotsCache(): void {
  originCache.clear()
}

export function parseRobots(robotsUrl: string, status: number | null, body: string | null, userAgent: string): RobotsRules {
  if (status !== null && status >= 400 && status < 500) return { isAllowed: () => true, crawlDelayMs: 0, sitemaps: [] }
  if (status === null || status >= 500 || body === null) return { isAllowed: () => false, crawlDelayMs: 0, sitemaps: [] }

  const robots = robotsParser(robotsUrl, body)
  const token = productToken(userAgent)
  const delaySeconds = robots.getCrawlDelay(token) ?? 0
  return {
    // robots-parser returns undefined for URLs on another host; those are never crawled anyway.
    isAllowed: (url) => robots.isAllowed(url, token) !== false,
    crawlDelayMs: Math.min(MAX_CRAWL_DELAY_MS, Math.max(0, Math.round(delaySeconds * 1000))),
    sitemaps: robots.getSitemaps(),
  }
}
