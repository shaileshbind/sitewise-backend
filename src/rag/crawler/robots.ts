import robotsParser from 'robots-parser'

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
