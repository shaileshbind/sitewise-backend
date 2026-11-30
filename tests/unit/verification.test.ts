import { describe, expect, it } from 'vitest'

import { inHostScope, normalizeAllowedSubdomain, websiteScope } from '@/rag/crawler/urls'
import { checkDns, fileHoldsToken, pageHasMetaToken } from '@/rag/verification/checks'
import { coverage, dnsNamesFor, generateVerificationToken, instructionsFor, type CoveringRecord, type ScopeSettings } from '@/rag/verification/coverage'

const site = (over: Partial<ScopeSettings> = {}): ScopeSettings => ({ websiteHost: 'www.acme.com', includeSubdomains: false, indexingConfig: {}, ...over })
const dns = (matched: string): CoveringRecord => ({ host: 'www.acme.com', method: 'dns_txt', coversSubdomains: true, matchedRecord: matched })
const file = (host: string): CoveringRecord => ({ host, method: 'http_file', coversSubdomains: false, matchedRecord: `https://${host}/.well-known/sitewise-verification.txt` })
const override: CoveringRecord = { host: 'www.acme.com', method: 'admin_override', coversSubdomains: true, matchedRecord: null }

describe('verification coverage', () => {
  it('nothing verified: the host is missing', () => {
    expect(coverage(site(), [])).toEqual({ verified: false, missing: ['www.acme.com'] })
  })

  it('a file or meta tag covers its host and its www/bare twin, never subdomains', () => {
    expect(coverage(site(), [file('acme.com')]).verified).toBe(true)
    expect(coverage(site({ websiteHost: 'acme.com' }), [file('www.acme.com')]).verified).toBe(true)
    expect(coverage(site({ includeSubdomains: true }), [file('www.acme.com')])).toEqual({ verified: false, missing: ['*.acme.com'] })
    expect(coverage(site({ indexingConfig: { allowedSubdomains: ['docs.acme.com'] } }), [file('www.acme.com')]).missing).toEqual(['docs.acme.com'])
  })

  it('a DNS record on the host or a parent covers the host and everything below the domain it was found on', () => {
    expect(coverage(site({ includeSubdomains: true, indexingConfig: { allowedSubdomains: ['docs.acme.com'] } }), [dns('acme.com')]).verified).toBe(true)
    // Found on www.acme.com: covers that host (and acme.com as its twin) but not docs.acme.com or all subdomains.
    expect(coverage(site({ includeSubdomains: true, indexingConfig: { allowedSubdomains: ['docs.acme.com'] } }), [dns('www.acme.com')]).missing).toEqual(['docs.acme.com', '*.acme.com'])
    // A record on another domain covers nothing here.
    expect(coverage(site(), [dns('acme.co')]).verified).toBe(false)
  })

  it('an override covers the whole configured scope', () => {
    expect(coverage(site({ includeSubdomains: true, indexingConfig: { allowedSubdomains: ['docs.acme.com', 'help.acme.com'] } }), [override]).verified).toBe(true)
  })

  it('walks DNS names from the host up to its last two labels', () => {
    expect(dnsNamesFor('a.b.acme.co.uk')).toEqual(['a.b.acme.co.uk', 'b.acme.co.uk', 'acme.co.uk', 'co.uk'])
    expect(dnsNamesFor('acme.com.')).toEqual(['acme.com'])
  })

  it('tokens are 32 base32 characters and never repeat', () => {
    const a = generateVerificationToken()
    expect(a).toMatch(/^[a-z2-7]{32}$/)
    expect(generateVerificationToken()).not.toBe(a)
  })

  it('instructions name the exact record, file and tag; a *. record is DNS only', () => {
    const i = instructionsFor('t'.repeat(32), 'docs.acme.com', 'https://www.acme.com/start')
    expect(i.dns).toEqual({ name: 'docs.acme.com', value: `sitewise-site-verification=${'t'.repeat(32)}` })
    expect(i.file).toEqual({ url: 'https://docs.acme.com/.well-known/sitewise-verification.txt', content: 't'.repeat(32) })
    expect(i.meta?.url).toBe('https://docs.acme.com/')
    // Always the host's root page, even when the website starts on a path.
    expect(instructionsFor('t'.repeat(32), 'www.acme.com', 'https://www.acme.com/start').meta?.url).toBe('https://www.acme.com/')
    const wild = instructionsFor('t'.repeat(32), '*.acme.com', 'https://www.acme.com/')
    expect([wild.dns.name, wild.file, wild.meta]).toEqual(['acme.com', null, null])
  })
})

describe('verification checks', () => {
  const token = 'abcdefghijklmnopqrstuvwxyz234567'
  const zone: Record<string, string[][]> = {
    'acme.com': [['v=spf1 -all'], ['sitewise-site-verification=', token]],
    'other.com': [[`sitewise-site-verification=${'z'.repeat(32)}`]],
  }
  const resolveTxt = async (name: string) => {
    if (zone[name]) return zone[name]
    throw Object.assign(new Error('no data'), { code: 'ENODATA' })
  }

  it('finds the TXT record on a parent domain, joining split strings', async () => {
    expect(await checkDns('docs.acme.com', token, resolveTxt)).toEqual({ ok: true, method: 'dns_txt', matchedRecord: 'acme.com', coversSubdomains: true })
  })

  it("refuses another token, another domain's record, and IP addresses", async () => {
    expect((await checkDns('other.com', token, resolveTxt)).ok).toBe(false)
    expect((await checkDns('www.example.org', token, resolveTxt)).ok).toBe(false)
    expect(await checkDns('93.184.216.34', token, resolveTxt)).toMatchObject({ ok: false, error: expect.stringContaining('IP address') })
  })

  it('reports a lookup that timed out', async () => {
    const r = await checkDns('acme.org', token, async () => Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })))
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('timed out') })
  })

  it('a file holds the token alone on a line or as name=token', () => {
    expect(fileHoldsToken(`${token}\n`, token)).toBe(true)
    expect(fileHoldsToken(`# ours\r\nsitewise-site-verification=${token}`, token)).toBe(true)
    expect(fileHoldsToken(`prefix-${token}`, token)).toBe(false)
  })

  it('the meta tag must carry the exact token', () => {
    expect(pageHasMetaToken(`<html><head><meta name="SITEWISE-SITE-VERIFICATION" content=" ${token} "></head></html>`, token)).toBe(true)
    expect(pageHasMetaToken(`<meta name="sitewise-site-verification" content="${token}x">`, token)).toBe(false)
    expect(pageHasMetaToken(`<meta property="sitewise-site-verification" content="${token}">`, token)).toBe(false)
    // Only in the head: a tag inside user content (a comment, a forum post) proves nothing.
    expect(pageHasMetaToken(`<html><head><title>x</title></head><body><div><meta name="sitewise-site-verification" content="${token}"></div></body></html>`, token)).toBe(false)
  })
})

describe('allowed subdomains in the crawl scope', () => {
  it('only exact hosts below the site', () => {
    expect(normalizeAllowedSubdomain(' Docs.Acme.com. ', 'www.acme.com')).toBe('docs.acme.com')
    expect(normalizeAllowedSubdomain('acme.com', 'www.acme.com')).toBeNull()
    expect(normalizeAllowedSubdomain('www.acme.com', 'acme.com')).toBeNull()
    expect(normalizeAllowedSubdomain('docs.acme.co', 'acme.com')).toBeNull()
    expect(normalizeAllowedSubdomain('evilacme.com', 'acme.com')).toBeNull()
    expect(normalizeAllowedSubdomain('*.acme.com', 'acme.com')).toBeNull()
  })

  it('adds only the named hosts to the scope', () => {
    const scope = websiteScope({ websiteHost: 'www.acme.com', includeSubdomains: false, indexingConfig: { allowedSubdomains: ['docs.acme.com'] } })
    expect(inHostScope('docs.acme.com', scope)).toBe(true)
    expect(inHostScope('acme.com', scope)).toBe(true)
    expect(inHostScope('blog.acme.com', scope)).toBe(false)
  })
})
