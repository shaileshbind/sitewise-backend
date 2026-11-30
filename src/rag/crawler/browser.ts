import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright-core'

import { log } from '../logging/logger'
import { FetchBlockedError, FetchFailedError, type SafeResponse } from '../net/safeFetch'
import { RenderError, type Renderer, type RenderInput, type RenderResult, type RenderStats } from './rendering'

/**
 * The headless browser behind JavaScript rendering (ADR-064). Only the worker loads this module.
 *
 * The browser has no network of its own:
 * - every request is intercepted: the page itself is served from memory, its scripts' GETs go through the safe
 *   fetcher (public addresses only, pinned DNS, size caps, no cookies), everything else is refused;
 * - underneath, Chromium resolves no host names and sends anything not intercepted (preconnects, WebRTC) to a
 *   proxy address where nothing listens, so a gap in interception still reaches nothing;
 * - WebSockets, service workers, downloads, pop-ups, frames and navigations away from the page are refused.
 *
 * Each render gets a fresh browser context (no cookies or storage carried over) and hard limits on requests, bytes
 * and time. One browser per worker is shared by a small number of concurrent renders, closed when idle and replaced
 * after a number of pages or if it crashes.
 */

export type BrowserRendererOptions = {
  /** Pages rendered at once by this worker. */
  concurrency: number
  userAgent: string
  /** Chromium's own sandbox. Turn off only where the container itself is the isolation boundary. */
  sandbox: boolean
  /** Whole render, from opening the page to its HTML. */
  timeoutMs?: number
  maxRequests?: number
  maxBytes?: number
  idleCloseMs?: number
  pagesPerBrowser?: number
  /** Extra Chromium switches. Tests use it to turn off Chromium's own local-network blocking, so they show this module's protections hold without it. */
  extraArgs?: readonly string[]
}

const DEFAULTS = {
  timeoutMs: 30_000,
  maxRequests: 150,
  maxBytes: 25 * 1024 * 1024,
  idleCloseMs: 60_000,
  pagesPerBrowser: 200,
}
const SETTLE_MS = 5_000
const VIEWPORT = { width: 1280, height: 1024 }
const MAX_VIEWPORT_HEIGHT = 16_384
const ALLOWED_TYPES = new Set(['script', 'stylesheet', 'xhr', 'fetch'])
const CACHED_TYPES = new Set(['script', 'stylesheet'])
const TEXT_TYPE_RE = /^(text\/|application\/(javascript|x-javascript|ecmascript|json|ld\+json|vnd\.api\+json|xml|xhtml\+xml))/

const LAUNCH_ARGS = [
  // No name resolves inside the browser and every connection it opens itself goes to a dead proxy (port 9, discard).
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--proxy-server=http://127.0.0.1:9',
  '--proxy-bypass-list=<-loopback>',
  '--force-webrtc-ip-handling-policy',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--dns-prefetch-disable',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--no-pings',
]

/**
 * Finishes running animations (content that fades in would otherwise be captured half transparent, and an inline
 * `opacity: 0` is treated as hidden by the extractor).
 */
const FINISH_ANIMATIONS = `(async () => {
  for (const a of document.getAnimations()) { try { a.finish() } catch (e) {} }
  await new Promise((r) => setTimeout(r, 50))
})()`

const PAGE_HEIGHT = `Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)`

/**
 * Removes text a visitor can't see because of a stylesheet (which unrendered extraction can't detect): a transparent
 * colour without a background showing through it (gradient text), or a font too small to read. Then returns the page
 * as HTML, in the same synchronous step so no page script runs in between. display:none, opacity and off-screen
 * boxes are left to the extractor's usual rules: pages use them for menus, tabs, animations and carousels.
 */
const SERIALIZE = `(() => {
  const clipsText = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e)
      if (s.backgroundClip === 'text' || s.webkitBackgroundClip === 'text') return true
    }
    return false
  }
  const alpha = (color) => {
    const m = /rgba\\([^,]+,[^,]+,[^,]+,\\s*([\\d.]+)\\s*\\)/.exec(color) || /\\/\\s*([\\d.]+)(%?)\\s*\\)$/.exec(color)
    if (!m) return color === 'transparent' ? 0 : 1
    return m[2] === '%' ? Number(m[1]) / 100 : Number(m[1])
  }
  const hidden = []
  const root = document.body || document.documentElement
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue || !n.nodeValue.trim()) continue
    const el = n.parentElement
    if (!el || !el.checkVisibility()) continue
    const s = getComputedStyle(el)
    const fill = s.webkitTextFillColor || s.color
    if (parseFloat(s.fontSize) < 1 || ((alpha(s.color) === 0 || alpha(fill) === 0) && !clipsText(el))) hidden.push(n)
  }
  for (const n of hidden) n.remove()
  return '<!doctype html>' + document.documentElement.outerHTML
})()`

type CacheEntry = { status: number; contentType: string; body: Buffer; expires: number }

/** Scripts and stylesheets are the same on most pages of a site: kept briefly per website, so a crawl fetches them once. */
class SubresourceCache {
  private entries = new Map<string, CacheEntry>()
  private size = 0
  constructor(
    private maxBytes = 64 * 1024 * 1024,
    private maxEntryBytes = 2 * 1024 * 1024,
    private ttlMs = 15 * 60_000,
  ) {}
  get(key: string): CacheEntry | null {
    const e = this.entries.get(key)
    if (!e) return null
    this.entries.delete(key)
    if (e.expires < Date.now()) {
      this.size -= e.body.length
      return null
    }
    this.entries.set(key, e) // most recently used last
    return e
  }
  set(key: string, e: Omit<CacheEntry, 'expires'>): void {
    if (e.body.length > this.maxEntryBytes || this.entries.has(key)) return
    this.entries.set(key, { ...e, expires: Date.now() + this.ttlMs })
    this.size += e.body.length
    for (const [k, old] of this.entries) {
      if (this.size <= this.maxBytes) break
      this.entries.delete(k)
      this.size -= old.body.length
    }
  }
}

function semaphore(n: number) {
  let free = n
  const waiting: (() => void)[] = []
  return {
    async acquire(): Promise<() => void> {
      if (free > 0) free--
      else await new Promise<void>((r) => waiting.push(r))
      let released = false
      return () => {
        if (released) return
        released = true
        const next = waiting.shift()
        if (next) next()
        else free++
      }
    },
    get busy() {
      return free < n || waiting.length > 0
    },
  }
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message.split('\n')[0]!.slice(0, 200) : 'unknown error')

export function createBrowserRenderer(options: BrowserRendererOptions): Renderer {
  const o = { ...DEFAULTS, ...options }
  const slots = semaphore(Math.max(1, o.concurrency))
  const cache = new SubresourceCache()
  let browser: Promise<Browser> | null = null
  let pagesOnBrowser = 0
  let idleTimer: NodeJS.Timeout | null = null
  let closed = false

  function getBrowser(): Promise<Browser> {
    if (!browser) {
      pagesOnBrowser = 0
      const launching = chromium.launch({ headless: true, chromiumSandbox: o.sandbox, args: [...LAUNCH_ARGS, ...(o.extraArgs ?? [])] })
      browser = launching
      launching.then(
        (b) => b.on('disconnected', () => {
          if (browser === launching) browser = null
        }),
        (err) => {
          if (browser === launching) browser = null
          log.error('browser for JavaScript rendering could not start', { reason: reasonOf(err) })
        },
      )
    }
    return browser
  }

  async function retire(): Promise<void> {
    const b = browser
    browser = null
    if (b) await (await b.catch(() => null))?.close().catch(() => {})
  }

  function afterRender(): void {
    if (idleTimer) clearTimeout(idleTimer)
    if (slots.busy) return
    // Recycled after many pages (memory); otherwise closed when nothing has been rendered for a while.
    if (pagesOnBrowser >= o.pagesPerBrowser) void retire()
    else idleTimer = setTimeout(() => void (slots.busy ? undefined : retire()), o.idleCloseMs)
  }

  async function renderIn(context: BrowserContext, input: RenderInput, stats: RenderStats, deadline: number): Promise<{ html: string; navigations: string[] }> {
    const pageOrigin = new URL(input.url).origin
    let page: Page | null = null
    let documentServed = false
    const navigations = new Set<string>()

    const corsHeaders = (origin: string | undefined): Record<string, string> =>
      origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'origin' } : {}

    const refuse = (route: Route) => {
      stats.blocked++
      return route.abort('blockedbyclient').catch(() => {})
    }

    await context.route('**/*', async (route) => {
      const req = route.request()
      const url = req.url()
      const method = req.method()
      // The page itself: the first navigation of the main frame, answered with the HTML already fetched.
      if (req.isNavigationRequest()) {
        let mainFrame = false
        try {
          mainFrame = !!page && req.frame() === page.mainFrame()
        } catch {
          // No frame (a worker's request): not the page.
        }
        if (!documentServed && mainFrame) {
          documentServed = true
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: input.html }).catch(() => {})
        }
        // Frames, redirects by script or meta refresh, and pop-ups go nowhere. 204 (not an abort, which would show an
        // error page) leaves the page as it is. Where the page itself wanted to go is handed back as a link to crawl.
        if (mainFrame && navigations.size < 20) navigations.add(url)
        stats.blocked++
        return route.fulfill({ status: 204 }).catch(() => {})
      }
      const origin = req.headers()['origin']
      if (method === 'OPTIONS') {
        // CORS preflight, answered here: the request that follows is still only a plain GET.
        return route.fulfill({ status: 204, headers: { ...corsHeaders(origin), 'access-control-allow-methods': 'GET, HEAD', 'access-control-allow-headers': '*' } }).catch(() => {})
      }
      if ((method !== 'GET' && method !== 'HEAD') || !ALLOWED_TYPES.has(req.resourceType())) return refuse(route)
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return refuse(route)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return refuse(route)
      if (parsed.origin === pageOrigin && !input.isAllowed(url)) return refuse(route)

      const cacheKey = `${input.projectId}\n${url}`
      const cacheable = CACHED_TYPES.has(req.resourceType())
      const hit = cacheable ? cache.get(cacheKey) : null
      if (hit) {
        stats.cached++
        return route.fulfill({ status: hit.status, headers: { 'content-type': hit.contentType, ...corsHeaders(origin) }, body: hit.body }).catch(() => {})
      }
      if (stats.requests >= o.maxRequests || Date.now() > deadline) return refuse(route)
      stats.requests++
      let res: SafeResponse
      try {
        res = await input.fetch(url)
      } catch (err) {
        if (!(err instanceof FetchBlockedError || err instanceof FetchFailedError)) log.warn('render subresource error', { url, reason: reasonOf(err) })
        return refuse(route)
      }
      stats.bytes += res.body.length
      if (stats.bytes > o.maxBytes) return refuse(route)
      const contentType = TEXT_TYPE_RE.test(res.contentType) ? `${res.contentType}; charset=utf-8` : res.contentType || 'application/octet-stream'
      if (cacheable && res.status === 200) cache.set(cacheKey, { status: 200, contentType, body: res.body })
      return route.fulfill({ status: res.status, headers: { 'content-type': contentType, ...corsHeaders(origin) }, body: res.body }).catch(() => {})
    })
    await context.routeWebSocket(/.*/, (ws) => ws.close({ code: 1008, reason: 'not available while crawling' }))

    page = await context.newPage()
    const main = page
    // Pop-ups opened by the page are closed at once; dialogs (alert, confirm) are dismissed.
    context.on('page', (p) => {
      if (p !== main) void p.close().catch(() => {})
    })
    page.on('dialog', (d) => void d.dismiss().catch(() => {}))
    const left = () => Math.max(1, deadline - Date.now())
    const settle = async (p: Page) => {
      await p.waitForLoadState('load', { timeout: Math.min(SETTLE_MS, left()) }).catch(() => {})
      await p.waitForLoadState('networkidle', { timeout: Math.min(SETTLE_MS, left()) }).catch(() => {})
    }

    const response = await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: left() }).catch((err: unknown) => {
      throw new RenderError(Date.now() >= deadline ? 'timed out' : `page did not open: ${reasonOf(err)}`)
    })
    if (!response || !documentServed) throw new RenderError('page did not open')
    await settle(page)
    // A tall window, as a visitor scrolling through: lazy content and on-scroll animations start, then finish.
    const height = Number(await page.evaluate(PAGE_HEIGHT).catch(() => VIEWPORT.height)) || VIEWPORT.height
    if (height > VIEWPORT.height) {
      await page.setViewportSize({ width: VIEWPORT.width, height: Math.min(height, MAX_VIEWPORT_HEIGHT) })
      await settle(page)
    }
    await page.evaluate(FINISH_ANIMATIONS).catch(() => {})
    if (Date.now() >= deadline) throw new RenderError('timed out')
    const html = await page.evaluate(SERIALIZE)
    if (typeof html !== 'string') throw new RenderError('page gave no HTML')
    return { html, navigations: [...navigations] }
  }

  return {
    async render(input: RenderInput): Promise<RenderResult> {
      if (closed) throw new RenderError('renderer closed')
      const release = await slots.acquire()
      if (idleTimer) clearTimeout(idleTimer)
      const started = Date.now()
      const deadline = started + o.timeoutMs
      const stats: RenderStats = { requests: 0, cached: 0, blocked: 0, bytes: 0, ms: 0 }
      let context: BrowserContext | null = null
      let timer: NodeJS.Timeout | null = null
      try {
        let b: Browser
        try {
          b = await getBrowser()
        } catch (err) {
          throw new RenderError(`browser unavailable: ${reasonOf(err)}`)
        }
        pagesOnBrowser++
        context = await b.newContext({
          userAgent: o.userAgent,
          viewport: VIEWPORT,
          javaScriptEnabled: true,
          serviceWorkers: 'block',
          acceptDownloads: false,
          permissions: [],
        })
        // Hard stop: closing the context ends whatever the page is still doing.
        const ctx = context
        timer = setTimeout(() => void ctx.close().catch(() => {}), o.timeoutMs + 2_000)
        const { html, navigations } = await renderIn(context, input, stats, deadline)
        return { html, navigations, stats: { ...stats, ms: Date.now() - started } }
      } catch (err) {
        if (err instanceof RenderError) throw err
        throw new RenderError(Date.now() >= deadline ? 'timed out' : reasonOf(err))
      } finally {
        if (timer) clearTimeout(timer)
        await context?.close().catch(() => {})
        release()
        afterRender()
      }
    },
    async close(): Promise<void> {
      closed = true
      if (idleTimer) clearTimeout(idleTimer)
      await retire()
    },
  }
}
