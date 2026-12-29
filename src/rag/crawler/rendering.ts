import type { Website } from '../db/repositories/websites'
import type { IndexingConfig } from '../domain/websiteConfig'
import { log } from '../logging/logger'
import type { IpVerdict } from '../net/ipPolicy'
import { createSafeFetcher, type SafeResponse } from '../net/safeFetch'
import type { Resolver } from '../net/websiteUrl'
import { extractPage, type ExtractedPage } from './extract'
import { productToken, type RobotsRules } from './robots'
import { normalizeCrawlUrl } from './urls'

/**
 * JavaScript rendering (PLAN_V2 Phase 9, ADR-064). Off unless a website asks for it:
 *
 * - `static` (default): the fetched HTML only, as in v1.
 * - `auto`: render when the fetched HTML has scripts but almost no readable text (a page built in the browser).
 * - `always`: render every page that has scripts.
 *
 * The page is always fetched first through the safe fetcher; the browser gets that response from memory and fetches
 * nothing itself. Every request its scripts make goes back through the safe fetcher (see browser.ts), so the SSRF
 * rules, address checks and size limits are the same as for crawling.
 */

export type RenderMode = NonNullable<IndexingConfig['rendering']>

/** `auto` renders a page whose unrendered text is shorter than this. */
export const AUTO_RENDER_BELOW_CHARS = 300

/** What a rendered page's scripts may load (anything else is refused, e.g. images, fonts and media aren't needed for text). */
export const SUBRESOURCE_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/css',
  'application/json',
  'application/ld+json',
  'application/vnd.api+json',
  'text/json',
  'text/plain',
  'application/xml',
  'text/xml',
  'application/wasm',
] as const

export type RenderInput = {
  projectId: string
  /** The page's URL after redirects; the browser is given this document from memory. */
  url: string
  html: Buffer
  /** Fetches one subresource through the safe fetcher: public addresses only, size-capped, no cookies. */
  fetch: (url: string) => Promise<SafeResponse>
  /** robots.txt for the page's own origin, applied to its same-origin subresources. */
  isAllowed: (url: string) => boolean
}

export type RenderStats = { requests: number; cached: number; blocked: number; bytes: number; ms: number }
export type RenderResult = {
  html: string
  /** Where the page's scripts or a meta refresh tried to take the browser; crawled as links (the browser stayed). */
  navigations: string[]
  stats: RenderStats
}

export type Renderer = {
  render: (input: RenderInput) => Promise<RenderResult>
  close: () => Promise<void>
}

export class RenderError extends Error {
  override name = 'RenderError'
}

const HAS_SCRIPT_RE = /<script\b(?![^>]*\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/template|text\/x-template)\b)/i

/** Whether a fetched page should be rendered. A page that is noindex as served is never rendered. */
export function needsRendering(mode: RenderMode, html: string, page: ExtractedPage): boolean {
  if (mode === 'static' || page.noindex || !HAS_SCRIPT_RE.test(html)) return false
  return mode === 'always' || page.text.length < AUTO_RENDER_BELOW_CHARS
}

export type PageReadDeps = {
  renderer?: Renderer
  resolver?: Resolver
  checkAddress?: (ip: string) => IpVerdict
  allowedPorts?: readonly number[]
}

export type ReadPage = {
  page: ExtractedPage
  rendered: boolean
  /** Why a page that should have been rendered wasn't; recorded on the crawl URL. */
  note: string | null
}

/**
 * Extracts a fetched HTML page, rendering it first when the website's setting asks for it. Rendering never makes a
 * page worse: if it fails, or yields less text than the HTML as served, the unrendered page is used.
 */
/**
 * Websites that set nothing get automatic rendering: a page whose HTML has almost no text (its content is drawn by
 * scripts, like a product catalogue built in the browser) is rendered; every other page is read as served.
 */
export const DEFAULT_RENDERING: RenderMode = 'auto'

export async function readFetchedPage(
  res: SafeResponse,
  opts: { website: Pick<Website, 'projectId' | 'indexingConfig'>; rules: RobotsRules; userAgent: string; deps: PageReadDeps },
): Promise<ReadPage> {
  const html = res.body.toString('utf8')
  const extract = (source: string) => extractPage(source, res.url, { xRobotsTag: res.xRobotsTag, botToken: productToken(opts.userAgent) })
  const page = extract(html)
  if (!needsRendering(opts.website.indexingConfig.rendering ?? DEFAULT_RENDERING, html, page)) return { page, rendered: false, note: null }
  const renderer = opts.deps.renderer
  if (!renderer) return { page, rendered: false, note: 'not rendered: JavaScript rendering is off on this worker' }

  const origin = new URL(res.url).origin
  // Subresources may come from any public host (CDNs, APIs); the address checks still apply to every one.
  const sub = createSafeFetcher({
    userAgent: opts.userAgent,
    inScope: () => true,
    resolver: opts.deps.resolver,
    checkAddress: opts.deps.checkAddress,
    allowedPorts: opts.deps.allowedPorts,
  })
  try {
    const out = await renderer.render({
      projectId: opts.website.projectId,
      url: res.url,
      html: res.body,
      fetch: (url) => sub.fetch(url, { accept: SUBRESOURCE_TYPES }),
      isAllowed: (url) => new URL(url).origin !== origin || opts.rules.isAllowed(url),
    })
    const rendered = extract(out.html)
    log.info('page rendered', { projectId: opts.website.projectId, url: res.url, chars: rendered.text.length, staticChars: page.text.length, ...out.stats })
    if (!rendered.noindex && rendered.text.length < page.text.length) return { page, rendered: false, note: 'rendering gave less text than the page as served, so that was used' }
    // A redirect done by script (e.g. to a language version) is followed as a link; the crawler checks its scope.
    const redirects = out.navigations.map((u) => normalizeCrawlUrl(u)).filter((u): u is string => !!u)
    return { page: { ...rendered, links: [...new Set([...rendered.links, ...redirects])] }, rendered: true, note: null }
  } catch (err) {
    const reason = err instanceof RenderError ? err.message : 'unexpected error'
    if (!(err instanceof RenderError)) log.error('page rendering error', { projectId: opts.website.projectId, url: res.url, err })
    else log.warn('page rendering failed', { projectId: opts.website.projectId, url: res.url, reason })
    return { page, rendered: false, note: `not rendered (${reason}); the page as served was used` }
  } finally {
    await sub.close()
  }
}
