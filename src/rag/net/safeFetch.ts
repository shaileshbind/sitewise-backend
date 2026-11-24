import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { isIP } from 'node:net'
import { Agent, request } from 'undici'

import { checkIp, type IpVerdict } from './ipPolicy'
import { normalizeWebsiteUrl, systemResolver, type Resolver } from './websiteUrl'

/**
 * The only way the platform fetches a URL on a client's behalf (section 6, "SSRF and fetch hardening").
 *
 * - URL checks before anything else: http(s) only, no credentials, ports 80/443 unless configured, no internal names
 *   or private IP literals (including decimal/octal/hex encodings, via WHATWG parsing).
 * - DNS is resolved by us inside the connection's lookup hook, every address is checked, and the socket connects to
 *   the address that was checked. There is no window between check and use, so DNS rebinding cannot swap it.
 * - Redirects are followed by hand: each hop is re-checked (URL, scope, and again DNS at connect time), capped.
 * - Response size is capped before and after decompression; only one content-encoding is accepted.
 * - Only expected content types; no cookies are ever sent. The one credential that is ever sent, a client's read-only
 *   CMS key, goes only to the exact origin it belongs to and is dropped if a redirect leaves that origin.
 */

export class FetchBlockedError extends Error {
  override name = 'FetchBlockedError'
  constructor(
    readonly reason: string,
    readonly url: string,
  ) {
    super(`Blocked: ${reason}`)
  }
}

export class FetchFailedError extends Error {
  override name = 'FetchFailedError'
  constructor(
    readonly reason: string,
    readonly url: string,
    /** Network errors, timeouts and 5xx/429 are worth retrying; policy violations are not. */
    readonly retryable: boolean,
  ) {
    super(`Fetch failed: ${reason}`)
  }
}

export type SafeFetchPolicy = {
  userAgent: string
  /** Extra ports beyond 80/443 (tests, or a client explicitly configured for one). */
  allowedPorts?: readonly number[]
  /** Every redirect target must satisfy this (the client's host scope). */
  inScope: (url: URL) => boolean
  maxRedirects?: number
  maxBytes?: number
  maxDecompressedBytes?: number
  connectTimeoutMs?: number
  totalTimeoutMs?: number
  acceptTypes?: readonly string[]
  resolver?: Resolver
  /** Address policy; tests swap it to allow a loopback fixture server. Production uses checkIp. */
  checkAddress?: (ip: string) => IpVerdict
}

export type ConditionalHeaders = { etag?: string | null; lastModified?: string | null }

export type SafeResponse = {
  url: string
  status: number
  contentType: string
  body: Buffer
  etag: string | null
  lastModified: string | null
  xRobotsTag: string | null
  redirects: string[]
}

export const HTML_TYPES = ['text/html', 'application/xhtml+xml'] as const
export const SITEMAP_TYPES = ['application/xml', 'text/xml', 'application/rss+xml', 'application/gzip', 'application/x-gzip', 'text/plain'] as const
export const TEXT_TYPES = ['text/plain'] as const
export const JSON_TYPES = ['application/json'] as const

const DEFAULTS = {
  maxRedirects: 5,
  maxBytes: 5 * 1024 * 1024,
  maxDecompressedBytes: 10 * 1024 * 1024,
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 20_000,
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void

/** Connection-time DNS: resolve, require every answer to pass, connect to a checked address. */
function pinnedLookup(resolver: Resolver, check: (ip: string) => IpVerdict) {
  return (hostname: string, options: { all?: boolean } | undefined, callback: LookupCallback) => {
    resolver(hostname).then(
      (addresses) => {
        if (addresses.length === 0) return callback(Object.assign(new Error('host does not resolve'), { code: 'ENOTFOUND' }), [])
        const verdicts = addresses.map((a) => check(a))
        const bad = verdicts.find((v) => !v.allowed)
        if (bad && !bad.allowed) return callback(Object.assign(new Error(`resolves to a ${bad.reason}`), { code: 'EBLOCKED' }), [])
        const ok = verdicts.filter((v): v is Extract<IpVerdict, { allowed: true }> => v.allowed)
        if (options?.all) return callback(null, ok.map((v) => ({ address: v.address, family: v.family })))
        return callback(null, ok[0]!.address, ok[0]!.family)
      },
      (err: NodeJS.ErrnoException) => callback(err, []),
    )
  }
}

/** Drops a response body we won't read. The error listener stops the resulting abort from surfacing as an unhandled error. */
function discard(body: { on: (event: 'error', fn: () => void) => unknown; destroy: () => unknown }): void {
  body.on('error', () => {})
  body.destroy()
}

function decompress(body: Buffer, encoding: string, max: number): Buffer {
  try {
    switch (encoding) {
      case '':
      case 'identity':
        return body
      case 'gzip':
      case 'x-gzip':
        return gunzipSync(body, { maxOutputLength: max })
      case 'deflate':
        return inflateSync(body, { maxOutputLength: max })
      case 'br':
        return brotliDecompressSync(body, { maxOutputLength: max })
      default:
        throw new Error(`unsupported content-encoding ${encoding}`)
    }
  } catch (err) {
    const tooBig = err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
    throw new Error(tooBig ? 'decompressed body exceeds the size limit' : `could not decode body (${encoding})`)
  }
}

/** A crawl-scoped fetcher. Create one per crawl job; it holds a keep-alive pool whose sockets were all checked. */
export function createSafeFetcher(policy: SafeFetchPolicy) {
  const p = { ...DEFAULTS, ...policy }
  const check = policy.checkAddress ?? checkIp
  const agent = new Agent({
    connect: { lookup: pinnedLookup(policy.resolver ?? systemResolver, check), timeout: p.connectTimeoutMs },
    headersTimeout: p.totalTimeoutMs,
    bodyTimeout: p.totalTimeoutMs,
    connections: 4,
  })

  function checkUrl(raw: string): URL {
    const n = normalizeWebsiteUrl(raw, { allowedPorts: policy.allowedPorts })
    if (!n.ok) throw new FetchBlockedError(n.reason, raw)
    // normalizeWebsiteUrl drops the query string (it canonicalises *site* URLs); crawl requests keep it.
    const url = new URL(raw)
    url.hash = ''
    url.hostname = n.url.hostname
    const bare = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(bare)) {
      // IP literals skip the lookup hook, so check them here.
      const v = check(bare)
      if (!v.allowed) throw new FetchBlockedError(`host is a ${v.reason}`, raw)
    }
    return url
  }

  async function fetchOnce(url: URL, accept: readonly string[], conditional: ConditionalHeaders, signal: AbortSignal, authorization: string | null) {
    const headers: Record<string, string> = {
      'user-agent': policy.userAgent,
      accept: accept.join(', ') + ', */*;q=0.1',
      'accept-encoding': 'gzip, deflate, br',
      'accept-language': '*',
    }
    if (conditional.etag) headers['if-none-match'] = conditional.etag
    if (conditional.lastModified) headers['if-modified-since'] = conditional.lastModified
    if (authorization) headers.authorization = authorization
    try {
      // undici's request() never follows redirects on its own; fetchUrl handles them hop by hop.
      return await request(url, { method: 'GET', headers, dispatcher: agent, signal })
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }
      const code = e.code ?? e.cause?.code
      const message = e.cause?.message ?? e.message
      if (code === 'EBLOCKED') throw new FetchBlockedError(message, url.toString())
      if (code === 'ENOTFOUND') throw new FetchFailedError('host does not resolve', url.toString(), true)
      if (signal.aborted) throw new FetchFailedError('timed out', url.toString(), true)
      throw new FetchFailedError(code ? `network error (${code})` : 'network error', url.toString(), true)
    }
  }

  type Body = AsyncIterable<Uint8Array> & { on: (event: 'error', fn: () => void) => unknown; destroy: () => unknown }
  async function readCapped(body: Body, declared: number, url: string): Promise<Buffer> {
    if (declared > p.maxBytes) {
      discard(body)
      throw new FetchBlockedError('response exceeds the size limit', url)
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of body) {
      size += chunk.byteLength
      if (size > p.maxBytes) {
        discard(body)
        throw new FetchBlockedError('response exceeds the size limit', url)
      }
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  /**
   * GET with manual redirects. Returns 2xx and 304 responses, and 404/410 so the crawler can tombstone pages.
   * Other statuses throw FetchFailedError (retryable for 429/5xx).
   */
  async function fetchUrl(
    raw: string,
    opts: { accept: readonly string[]; conditional?: ConditionalHeaders; authorization?: string },
  ): Promise<SafeResponse> {
    const signal = AbortSignal.timeout(p.totalTimeoutMs)
    const redirects: string[] = []
    let current = checkUrl(raw)
    const authOrigin = current.origin
    if (!policy.inScope(current)) throw new FetchBlockedError('URL is outside the site scope', raw)

    for (let hop = 0; ; hop++) {
      const auth = opts.authorization && current.origin === authOrigin ? opts.authorization : null
      const res = await fetchOnce(current, opts.accept, hop === 0 ? (opts.conditional ?? {}) : {}, signal, auth)
      const status = res.statusCode
      const header = (name: string) => {
        const v = res.headers[name]
        return Array.isArray(v) ? (v[0] ?? null) : (v ?? null)
      }

      if (status >= 300 && status < 400 && status !== 304) {
        discard(res.body)
        const location = header('location')
        if (!location) throw new FetchFailedError(`redirect ${status} without Location`, current.toString(), false)
        if (hop >= p.maxRedirects) throw new FetchBlockedError(`more than ${p.maxRedirects} redirects`, raw)
        let next: URL
        try {
          next = checkUrl(new URL(location, current).toString())
        } catch (err) {
          if (err instanceof FetchBlockedError) throw new FetchBlockedError(`redirect target rejected: ${err.reason}`, raw)
          throw new FetchBlockedError('redirect target is not a valid URL', raw)
        }
        if (!policy.inScope(next)) throw new FetchBlockedError('redirect leaves the site scope', raw)
        redirects.push(next.toString())
        current = next
        continue
      }

      const base = {
        url: current.toString(),
        status,
        etag: header('etag'),
        lastModified: header('last-modified'),
        xRobotsTag: header('x-robots-tag'),
        redirects,
      }
      if (status === 304 || status === 404 || status === 410) {
        discard(res.body)
        return { ...base, contentType: '', body: Buffer.alloc(0) }
      }
      if (status === 429 || status >= 500) {
        discard(res.body)
        throw new FetchFailedError(`HTTP ${status}`, current.toString(), true)
      }
      if (status < 200 || status >= 300) {
        discard(res.body)
        throw new FetchFailedError(`HTTP ${status}`, current.toString(), false)
      }

      const contentType = (header('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (!opts.accept.includes(contentType)) {
        discard(res.body)
        throw new FetchBlockedError(`unexpected content type ${contentType || '(none)'}`, current.toString())
      }
      const encodings = (header('content-encoding') ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
      if (encodings.length > 1) {
        discard(res.body)
        throw new FetchBlockedError('more than one content-encoding', current.toString())
      }
      const wireBody = await readCapped(res.body, Number(header('content-length') ?? 0), current.toString())
      let body: Buffer
      try {
        body = decompress(wireBody, encodings[0] ?? '', p.maxDecompressedBytes)
      } catch (err) {
        throw new FetchBlockedError((err as Error).message, current.toString())
      }
      return { ...base, contentType, body }
    }
  }

  return { fetch: fetchUrl, close: () => agent.close() }
}

export type SafeFetcher = ReturnType<typeof createSafeFetcher>
