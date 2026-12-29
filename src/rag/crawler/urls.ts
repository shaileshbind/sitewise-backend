/**
 * Crawl URL rules (section 6, step 4): canonical form, host scope and which links are worth fetching.
 * Pure functions; the network-level checks (DNS, IP, ports) live in net/safeFetch.
 */

const TRACKING_PARAMS = new Set(['gclid', 'dclid', 'fbclid', 'msclkid', 'yclid', 'twclid', 'igshid', 'mc_cid', 'mc_eid', '_ga', '_gl', '_hsenc', '_hsmi', 'ref_src'])
const TRACKING_PREFIXES = ['utm_', 'pk_', 'mtm_']

/** File types that are never HTML pages; skipped before any request is made. */
const SKIP_EXTENSIONS =
  /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp3|mp4|m4a|m4v|mov|avi|wmv|webm|ogg|wav|flac|pdf|docx?|xlsx?|pptx?|odt|ods|zip|rar|7z|gz|tgz|tar|bz2|exe|dmg|msi|apk|iso|css|js|mjs|json|woff2?|ttf|otf|eot|rss|atom)$/i

export const MAX_URL_LENGTH = 2048

/**
 * Canonical form used as the frontier and document key: absolute http(s), lower-case host, no default port, no
 * fragment, no credentials, tracking parameters removed, remaining parameters sorted. Returns null for anything
 * that is not a crawlable web URL.
 */
export function normalizeCrawlUrl(raw: string, base?: string): string | null {
  let url: URL
  try {
    url = base ? new URL(raw.trim(), base) : new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  url.hash = ''
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) url.port = ''

  const kept = [...url.searchParams.entries()].filter(([k]) => {
    const key = k.toLowerCase()
    return !TRACKING_PARAMS.has(key) && !TRACKING_PREFIXES.some((p) => key.startsWith(p))
  })
  kept.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
  url.search = kept.length ? `?${new URLSearchParams(kept).toString()}` : ''
  // Collapse duplicate slashes in the path, which some sites produce in links.
  url.pathname = url.pathname.replace(/\/{2,}/g, '/')

  const out = url.toString()
  return out.length > MAX_URL_LENGTH ? null : out
}

export type HostScope = { host: string; includeSubdomains: boolean; allowedHosts?: readonly string[] }

const stripWww = (h: string) => (h.startsWith('www.') ? h.slice(4) : h)

/**
 * Whether a host belongs to the client's site. The `www.` and bare forms of the site host are always the same site;
 * other subdomains only when the website opted in to all of them, or names them as allowed subdomains. Nothing else,
 * ever: this is what keeps one client's crawl off another client's domain.
 */
export function inHostScope(hostname: string, scope: HostScope): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  const site = stripWww(scope.host.toLowerCase())
  if (stripWww(host) === site) return true
  if (scope.allowedHosts?.some((a) => stripWww(a) === stripWww(host))) return true
  return scope.includeSubdomains && host.endsWith(`.${site}`)
}

/**
 * The website's own pages over its own scheme: an http:// link to an https:// site (absolute links in CMS content often
 * keep the old scheme) is the same page, and would otherwise be crawled and indexed twice. Only addresses in the
 * website's scope change.
 */
export function onSiteScheme(url: string, websiteUrl: string, scope: HostScope): string {
  const u = new URL(url)
  const site = new URL(websiteUrl)
  if (u.protocol === site.protocol || !inHostScope(u.hostname, scope)) return url
  u.protocol = site.protocol
  if ((u.protocol === 'https:' && u.port === '80') || (u.protocol === 'http:' && u.port === '443')) u.port = ''
  return u.toString()
}

/** A website's crawl scope from its settings. */
export function websiteScope(w: { websiteHost: string; includeSubdomains: boolean; indexingConfig: { allowedSubdomains?: readonly string[] } }): HostScope {
  return { host: w.websiteHost, includeSubdomains: w.includeSubdomains, allowedHosts: w.indexingConfig.allowedSubdomains ?? [] }
}

/**
 * An allowed subdomain (PLAN_V2 §10): an exact host below the site's host, e.g. `docs.example.com` for
 * `example.com`. Returns the canonical lower-case host, or null.
 */
export function normalizeAllowedSubdomain(raw: string, siteHost: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(host)) return null
  const site = stripWww(siteHost.toLowerCase())
  return host.endsWith(`.${site}`) && stripWww(host) !== site ? host : null
}

export function inScope(url: string, scope: HostScope): boolean {
  try {
    return inHostScope(new URL(url).hostname, scope)
  } catch {
    return false
  }
}

/**
 * Exclusion rules (PLAN_V2 §8): an exact page URL, or a path prefix starting with "/" (e.g. `/careers/`). Returns the
 * rule in canonical form, or null if it is neither.
 */
export function normalizeExclusion(raw: string): string | null {
  const s = raw.trim()
  if (s.startsWith('/')) return /^\/[^\s?#]{0,500}$/.test(s) ? s : null
  return normalizeCrawlUrl(s)
}

/** Whether a canonical page URL matches any exclusion rule. */
export function isExcluded(url: string, rules: readonly string[] | undefined): boolean {
  if (!rules?.length) return false
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return false
  }
  return rules.some((r) => (r.startsWith('/') ? path.startsWith(r) : r === url))
}

export function looksLikeNonHtml(url: string): boolean {
  try {
    return SKIP_EXTENSIONS.test(new URL(url).pathname)
  } catch {
    return true
  }
}
