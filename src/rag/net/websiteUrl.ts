import { lookup } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'

import { checkIp, type IpVerdict } from './ipPolicy'

/**
 * Validation and canonical form of a client's primary website URL (section 5). Runs when a client is created or its
 * URL changes; the crawler (Phase 4) runs the same host check again before every fetch and pins the resolved IP.
 */

export type Resolver = (hostname: string) => Promise<string[]>

export const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((r) => r.address)

export type WebsiteUrlResult =
  | { ok: true; url: string; host: string; addresses: string[] }
  | { ok: false; reason: string }

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.intranet', '.arpa']
const BLOCKED_HOSTS = new Set(['localhost', 'metadata', 'metadata.google.internal'])
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' }

export type UrlPolicy = {
  allowedPorts?: readonly number[]
  /** Address policy override for tests (a loopback fixture); production always uses checkIp. */
  checkAddress?: (ip: string) => IpVerdict
}

/** Syntax and host-name checks only (no DNS). Returns the canonical URL. */
export function normalizeWebsiteUrl(input: string, policy: UrlPolicy = {}): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = input.trim()
  if (trimmed.length === 0 || trimmed.length > 2048) return { ok: false, reason: 'URL is empty or too long' }
  let url: URL
  try {
    // WHATWG parsing also normalises decimal, octal and hex IPv4 hosts (e.g. http://2130706433/ → 127.0.0.1).
    url = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'not a valid absolute URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'only http and https are allowed' }
  if (url.username || url.password) return { ok: false, reason: 'credentials in the URL are not allowed' }

  const port = url.port || DEFAULT_PORTS[url.protocol]!
  const extraPorts = (policy.allowedPorts ?? []).map(String)
  if (!['80', '443', ...extraPorts].includes(port)) return { ok: false, reason: `port ${port} is not allowed` }

  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const bareHost = host.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(bareHost)) {
    const verdict = checkIp(bareHost)
    if (!verdict.allowed) return { ok: false, reason: `host is a ${verdict.reason}` }
  } else {
    if (!host.includes('.')) return { ok: false, reason: 'host must be a fully qualified domain name' }
    if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
      return { ok: false, reason: 'host is an internal name' }
    }
  }

  url.hostname = host
  url.hash = ''
  url.search = ''
  if (url.port === DEFAULT_PORTS[url.protocol]) url.port = ''
  return { ok: true, url }
}

/** Every address the host resolves to must be public; one private answer rejects the host. */
export async function checkHostResolves(
  host: string,
  resolve: Resolver,
  check: (ip: string) => IpVerdict = checkIp,
): Promise<{ ok: true; addresses: string[] } | { ok: false; reason: string }> {
  const bare = host.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(bare)) {
    const v = check(bare)
    return v.allowed ? { ok: true, addresses: [v.address] } : { ok: false, reason: `host is a ${v.reason}` }
  }
  let addresses: string[]
  try {
    addresses = await resolve(host)
  } catch {
    return { ok: false, reason: 'host does not resolve' }
  }
  if (addresses.length === 0) return { ok: false, reason: 'host does not resolve' }
  for (const a of addresses) {
    const v = check(a)
    if (!v.allowed) return { ok: false, reason: `host resolves to a ${v.reason}` }
  }
  return { ok: true, addresses }
}

export async function validateWebsiteUrl(input: string, resolve: Resolver = systemResolver, policy: UrlPolicy = {}): Promise<WebsiteUrlResult> {
  const normalized = normalizeWebsiteUrl(input, policy)
  if (!normalized.ok) return normalized
  const resolved = await checkHostResolves(normalized.url.hostname, resolve, policy.checkAddress)
  if (!resolved.ok) return resolved
  return { ok: true, url: normalized.url.toString(), host: normalized.url.hostname, addresses: resolved.addresses }
}
