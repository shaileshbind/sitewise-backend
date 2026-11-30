import { randomBytes } from 'node:crypto'

/**
 * Domain verification rules (PLAN_V2 §9, ADR-056). Pure functions: which hosts a website must prove it controls,
 * and whether its verified records cover them.
 *
 * - DNS TXT `sitewise-site-verification=<token>` on the host or any parent domain: that domain and every subdomain.
 * - File `/.well-known/sitewise-verification.txt` or meta tag `sitewise-site-verification` on the start page: that
 *   host only. The `www.` and bare forms of a host count as one, exactly as the crawler treats them (inHostScope).
 * - Admin override (audited, with a reason): the website's whole configured scope.
 *
 * What a website must cover: its host, each allowed subdomain, and, with "include subdomains", every subdomain
 * (only a DNS record or an override can prove that).
 */

/** The product name in every name a site owner installs. Changing it later breaks installed records. */
export const VERIFICATION_NAME = 'sitewise-site-verification'
export const VERIFICATION_FILE_PATH = '/.well-known/sitewise-verification.txt'

export type VerificationMethod = 'dns_txt' | 'http_file' | 'meta_tag' | 'admin_override'
export type VerificationStatus = 'pending' | 'verified' | 'failed' | 'revoked'

/** The fields coverage needs from a verification row. */
export type CoveringRecord = { host: string; method: VerificationMethod; coversSubdomains: boolean; matchedRecord: string | null }

export type ScopeSettings = { websiteHost: string; includeSubdomains: boolean; indexingConfig: { allowedSubdomains?: readonly string[] } }

export type Coverage = {
  verified: boolean
  /** Hosts no verified record covers, and "*.<site>" when every subdomain must be covered and isn't. */
  missing: string[]
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** 32 base32 characters (160 bits): random, so it can't already exist on a domain someone else controls. */
export function generateVerificationToken(): string {
  return [...randomBytes(32)].map((b) => BASE32[b & 31]).join('')
}

const clean = (h: string) => h.toLowerCase().replace(/\.$/, '')
export const stripWww = (h: string) => (h.startsWith('www.') ? h.slice(4) : h)
const sameSite = (a: string, b: string) => stripWww(clean(a)) === stripWww(clean(b))
/** `host` is `domain` or below it. */
const atOrBelow = (host: string, domain: string) => {
  const h = clean(host)
  const d = clean(domain)
  return h === d || h.endsWith(`.${d}`)
}

/** Whether one verified record proves control of `host`. */
export function recordCoversHost(r: CoveringRecord, host: string): boolean {
  switch (r.method) {
    case 'admin_override':
      return sameSite(host, r.host) || (r.coversSubdomains && atOrBelow(host, stripWww(clean(r.host))))
    case 'dns_txt':
      // matchedRecord is the domain the TXT record was found on (the host or a parent).
      return r.matchedRecord !== null && (atOrBelow(host, r.matchedRecord) || sameSite(host, r.matchedRecord))
    default:
      return sameSite(host, r.host)
  }
}

/** Whether one verified record proves control of every subdomain of `site` (a host without `www.`). */
export function recordCoversSubdomains(r: CoveringRecord, site: string): boolean {
  if (r.method === 'admin_override') return r.coversSubdomains && atOrBelow(site, stripWww(clean(r.host)))
  if (r.method === 'dns_txt') return r.matchedRecord !== null && atOrBelow(site, r.matchedRecord)
  return false
}

/** Hosts a website must cover, in the order the dashboard lists them. */
export function requiredHosts(w: ScopeSettings): string[] {
  return [...new Set([clean(w.websiteHost), ...(w.indexingConfig.allowedSubdomains ?? []).map(clean)])]
}

/** Coverage of a website by its verified records (pass only records with status `verified`). */
export function coverage(w: ScopeSettings, verified: readonly CoveringRecord[]): Coverage {
  const missing = requiredHosts(w).filter((h) => !verified.some((r) => recordCoversHost(r, h)))
  if (w.includeSubdomains) {
    const site = stripWww(clean(w.websiteHost))
    if (!verified.some((r) => recordCoversSubdomains(r, site))) missing.push(`*.${site}`)
  }
  return { verified: missing.length === 0, missing }
}

/** The DNS names checked for a TXT record: the host, then each parent down to the last two labels. */
export function dnsNamesFor(host: string): string[] {
  const labels = clean(host).split('.')
  const names: string[] = []
  for (let i = 0; i <= labels.length - 2; i++) names.push(labels.slice(i).join('.'))
  return names
}

/** `*.example.com`: the record that proves control of every subdomain, which only DNS can do. */
export const isWildcardHost = (host: string) => host.startsWith('*.')

export type Instructions = {
  token: string
  dns: { name: string; value: string }
  /** Null for a `*.` record: a file or tag on one host can't prove control of its subdomains. */
  file: { url: string; content: string } | null
  meta: { url: string; tag: string } | null
}

/** What the site owner installs for one record. */
export function instructionsFor(token: string, host: string, websiteUrl: string): Instructions {
  const dns = { name: isWildcardHost(host) ? host.slice(2) : host, value: `${VERIFICATION_NAME}=${token}` }
  if (isWildcardHost(host)) return { token, dns, file: null, meta: null }
  const site = new URL(websiteUrl)
  const origin = `${site.protocol}//${host}${site.port ? `:${site.port}` : ''}`
  return {
    token,
    dns,
    file: { url: `${origin}${VERIFICATION_FILE_PATH}`, content: token },
    // Always the host's root page: a proof on a path (a bucket or user folder on a shared host) would otherwise verify
    // the whole host, which the crawl scope covers.
    meta: { url: `${origin}/`, tag: `<meta name="${VERIFICATION_NAME}" content="${token}">` },
  }
}
