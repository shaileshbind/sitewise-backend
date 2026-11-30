import { Resolver as DnsResolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import { parseHTML } from 'linkedom'

import { getCoreEnv } from '../config/env'
import type { IpVerdict } from '../net/ipPolicy'
import { createSafeFetcher, FetchBlockedError, FetchFailedError, HTML_TYPES } from '../net/safeFetch'
import type { Resolver } from '../net/websiteUrl'
import { dnsNamesFor, instructionsFor, isWildcardHost, stripWww, VERIFICATION_NAME, type VerificationMethod } from './coverage'

/**
 * The three ownership checks (PLAN_V2 §9). DNS uses node:dns with a 5 s timeout per name. The file and meta-tag
 * checks go through the SSRF-pinned fetcher, limited to the host being verified (its `www.`/bare twin included),
 * so a redirect to another host fails the check. Results carry short, caller-safe reasons only.
 */

export type TxtResolver = (name: string) => Promise<string[][]>

export type CheckDeps = {
  resolveTxt?: TxtResolver
  // Network overrides for tests (a loopback fixture site). Production uses the defaults.
  resolver?: Resolver
  checkAddress?: (ip: string) => IpVerdict
  allowedPorts?: readonly number[]
}

export type CheckSuccess = { ok: true; method: Exclude<VerificationMethod, 'admin_override'>; matchedRecord: string; coversSubdomains: boolean }
export type CheckFailure = { ok: false; error: string }
export type CheckResult = CheckSuccess | CheckFailure

const DNS_TIMEOUT_MS = 5_000
const FETCH_TIMEOUT_MS = 10_000
const FILE_TYPES = ['text/plain', 'application/octet-stream'] as const

let systemTxt: TxtResolver | null = null
function defaultResolveTxt(): TxtResolver {
  if (!systemTxt) {
    const r = new DnsResolver({ timeout: DNS_TIMEOUT_MS, tries: 2 })
    systemTxt = (name) => r.resolveTxt(name)
  }
  return systemTxt
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'ETIMEOUT' })), ms))])

/** DNS: a TXT record `sitewise-site-verification=<token>` on the host or one of its parents. */
export async function checkDns(host: string, token: string, resolveTxt: TxtResolver = defaultResolveTxt()): Promise<CheckResult> {
  if (isIP(host.replace(/^\[|\]$/g, ''))) return { ok: false, error: 'DNS: an IP address has no DNS records to check' }
  const expected = `${VERIFICATION_NAME}=${token}`
  let timedOut = false
  for (const name of dnsNamesFor(host)) {
    try {
      const records = await withTimeout(resolveTxt(name), DNS_TIMEOUT_MS + 500)
      // A long TXT value arrives in 255-byte strings; joined, they are one record.
      if (records.some((parts) => parts.join('').trim() === expected)) return { ok: true, method: 'dns_txt', matchedRecord: name, coversSubdomains: true }
    } catch (err) {
      if ((err as { code?: string }).code === 'ETIMEOUT') timedOut = true
      // ENODATA / ENOTFOUND: no TXT record at this name; try the parent.
    }
  }
  return { ok: false, error: `DNS: no TXT record "${VERIFICATION_NAME}=…" with this token on ${host} or its parent domains${timedOut ? ' (a lookup timed out)' : ''}` }
}

function fetcherFor(host: string, deps: CheckDeps) {
  return createSafeFetcher({
    userAgent: getCoreEnv().CRAWLER_USER_AGENT,
    inScope: (u) => stripWww(u.hostname.toLowerCase()) === stripWww(host.toLowerCase()),
    resolver: deps.resolver,
    checkAddress: deps.checkAddress,
    allowedPorts: deps.allowedPorts,
    totalTimeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: 256 * 1024,
  })
}

const fetchReason = (err: unknown) => (err instanceof FetchBlockedError || err instanceof FetchFailedError ? err.reason : 'request failed')

/** Whether a verification file's text holds the token (alone on a line, or as `sitewise-site-verification=<token>`). */
export function fileHoldsToken(text: string, token: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const l = line.trim()
    return l === token || l === `${VERIFICATION_NAME}=${token}`
  })
}

/** Whether an HTML page has `<meta name="sitewise-site-verification" content="<token>">` in its head (not in user content). */
export function pageHasMetaToken(html: string, token: string): boolean {
  const { document } = parseHTML(html)
  const metas = (document as unknown as { querySelectorAll: (s: string) => ArrayLike<{ getAttribute: (n: string) => string | null }> }).querySelectorAll('head > meta[name]')
  return Array.from(metas).some((m) => (m.getAttribute('name') ?? '').trim().toLowerCase() === VERIFICATION_NAME && (m.getAttribute('content') ?? '').trim() === token)
}

/** HTML file: `https://<host>/.well-known/sitewise-verification.txt` holding the token. */
export async function checkFile(host: string, token: string, websiteUrl: string, deps: CheckDeps = {}): Promise<CheckResult> {
  const url = instructionsFor(token, host, websiteUrl).file!.url
  const fetcher = fetcherFor(host, deps)
  try {
    const res = await fetcher.fetch(url, { accept: FILE_TYPES })
    if (res.status !== 200) return { ok: false, error: `File: HTTP ${res.status} at ${url}` }
    if (!fileHoldsToken(res.body.toString('utf8'), token)) return { ok: false, error: `File: ${url} doesn't contain this token` }
    return { ok: true, method: 'http_file', matchedRecord: url, coversSubdomains: false }
  } catch (err) {
    return { ok: false, error: `File: ${fetchReason(err)} (${url})` }
  } finally {
    await fetcher.close()
  }
}

/** Meta tag in the head of the host's root page (`https://<host>/`), never a deeper path. */
export async function checkMeta(host: string, token: string, websiteUrl: string, deps: CheckDeps = {}): Promise<CheckResult> {
  const url = instructionsFor(token, host, websiteUrl).meta!.url
  const fetcher = fetcherFor(host, deps)
  try {
    const res = await fetcher.fetch(url, { accept: HTML_TYPES })
    if (res.status !== 200) return { ok: false, error: `Meta tag: HTTP ${res.status} at ${url}` }
    if (!pageHasMetaToken(res.body.toString('utf8'), token)) return { ok: false, error: `Meta tag: not found on ${url}` }
    return { ok: true, method: 'meta_tag', matchedRecord: url, coversSubdomains: false }
  } catch (err) {
    return { ok: false, error: `Meta tag: ${fetchReason(err)} (${url})` }
  } finally {
    await fetcher.close()
  }
}

/**
 * Runs every method, the record's own first, and returns the first that proves control. The site owner may have
 * used any of the three, whatever the record was created with. A `*.` record is checked by DNS only.
 */
export async function runChecks(
  record: { host: string; token: string; method: VerificationMethod },
  websiteUrl: string,
  deps: CheckDeps = {},
): Promise<CheckResult> {
  if (isWildcardHost(record.host)) return checkDns(record.host.slice(2), record.token, deps.resolveTxt)
  const order: Exclude<VerificationMethod, 'admin_override'>[] = ['dns_txt', 'http_file', 'meta_tag']
  if (record.method !== 'admin_override') order.sort((a, b) => (a === record.method ? -1 : b === record.method ? 1 : 0))
  const errors: string[] = []
  for (const method of order) {
    const r =
      method === 'dns_txt'
        ? await checkDns(record.host, record.token, deps.resolveTxt)
        : method === 'http_file'
          ? await checkFile(record.host, record.token, websiteUrl, deps)
          : await checkMeta(record.host, record.token, websiteUrl, deps)
    if (r.ok) return r
    errors.push(r.error)
  }
  return { ok: false, error: errors.join(' · ').slice(0, 500) }
}
