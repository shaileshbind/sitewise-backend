import { describe, expect, it } from 'vitest'

import { checkIp } from '@/rag/net/ipPolicy'
import { normalizeWebsiteUrl, validateWebsiteUrl, type Resolver } from '@/rag/net/websiteUrl'

const resolvesTo =
  (...addresses: string[]): Resolver =>
  async () =>
    addresses
const PUBLIC_V4 = '93.184.216.34'
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946'

describe('checkIp', () => {
  it.each([PUBLIC_V4, '8.8.8.8', PUBLIC_V6])('allows public unicast %s', (ip) => {
    expect(checkIp(ip).allowed).toBe(true)
  })

  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['10.0.0.1', 'private'],
    ['172.16.5.4', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'linkLocal'], // AWS/GCP/Azure metadata
    ['100.64.0.1', 'carrierGradeNat'],
    ['100.100.100.200', 'carrierGradeNat'], // Alibaba metadata
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
    ['240.0.0.1', 'reserved'],
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'linkLocal'],
    ['fc00::1', 'uniqueLocal'],
    ['fd00:ec2::254', 'uniqueLocal'], // AWS IPv6 metadata
    ['ff02::1', 'multicast'],
    ['::ffff:127.0.0.1', 'loopback'], // IPv4-mapped IPv6
    ['::ffff:169.254.169.254', 'linkLocal'],
    ['::ffff:10.0.0.1', 'private'],
    ['64:ff9b::a9fe:a9fe', 'rfc6052'], // NAT64 of 169.254.169.254
    ['2002:7f00:1::', '6to4'], // 6to4 of 127.0.0.1
    ['2001::1', 'teredo'],
  ])('rejects %s (%s)', (ip) => {
    expect(checkIp(ip).allowed).toBe(false)
  })

  it('rejects non-IP strings', () => {
    expect(checkIp('example.com').allowed).toBe(false)
  })
})

describe('normalizeWebsiteUrl', () => {
  const ok = (input: string) => {
    const r = normalizeWebsiteUrl(input)
    if (!r.ok) throw new Error(r.reason)
    return r.url.toString()
  }

  it('canonicalises host case, default port, query and fragment', () => {
    expect(ok('HTTPS://Example.COM:443/Path?utm_source=x#top')).toBe('https://example.com/Path')
    expect(ok('http://example.com:80')).toBe('http://example.com/')
    expect(ok('  https://example.com.  ')).toBe('https://example.com/')
  })

  it.each([
    ['ftp://example.com', 'only http and https'],
    ['file:///etc/passwd', 'only http and https'],
    ['javascript:alert(1)', 'only http and https'],
    ['https://user:pass@example.com', 'credentials'],
    ['https://example.com:8080', 'port 8080'],
    ['https://localhost', 'fully qualified'],
    ['https://intranet', 'fully qualified'],
    ['https://app.localhost', 'internal name'],
    ['https://printer.local', 'internal name'],
    ['https://metadata.google.internal', 'internal name'],
    ['not a url', 'not a valid absolute URL'],
  ])('rejects %s', (input, reason) => {
    const r = normalizeWebsiteUrl(input)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain(reason)
  })

  it.each([
    'http://127.0.0.1/',
    'http://2130706433/', // decimal 127.0.0.1
    'http://0x7f.0.0.1/', // hex
    'http://0177.0.0.1/', // octal
    'http://017700000001/', // octal, single number
    'http://127.1/', // short form
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
  ])('rejects IP-literal host %s, including unusual encodings', (input) => {
    expect(normalizeWebsiteUrl(input).ok).toBe(false)
  })

  it('allows an extra port only when explicitly configured', () => {
    expect(normalizeWebsiteUrl('https://example.com:8443/', { allowedPorts: [8443] }).ok).toBe(true)
  })
})

describe('validateWebsiteUrl (DNS)', () => {
  it('accepts a host that resolves only to public addresses', async () => {
    const r = await validateWebsiteUrl('https://example.com', resolvesTo(PUBLIC_V4, PUBLIC_V6))
    expect(r).toEqual({ ok: true, url: 'https://example.com/', host: 'example.com', addresses: [PUBLIC_V4, PUBLIC_V6] })
  })

  it.each([['127.0.0.1'], ['10.0.0.7'], ['169.254.169.254'], ['::1'], ['::ffff:192.168.0.1']])('rejects a host resolving to %s', async (ip) => {
    const r = await validateWebsiteUrl('https://evil.example', resolvesTo(ip))
    expect(r.ok).toBe(false)
  })

  it('rejects when any one of several answers is private', async () => {
    expect((await validateWebsiteUrl('https://mixed.example', resolvesTo(PUBLIC_V4, '10.0.0.1'))).ok).toBe(false)
  })

  it('rejects hosts that do not resolve', async () => {
    const failing: Resolver = async () => {
      throw new Error('ENOTFOUND')
    }
    expect(await validateWebsiteUrl('https://nope.example', failing)).toEqual({ ok: false, reason: 'host does not resolve' })
    expect(await validateWebsiteUrl('https://empty.example', resolvesTo())).toEqual({ ok: false, reason: 'host does not resolve' })
  })

  it('accepts a public IP literal without DNS', async () => {
    const neverCalled: Resolver = async () => {
      throw new Error('should not resolve IP literals')
    }
    expect((await validateWebsiteUrl(`http://${PUBLIC_V4}/`, neverCalled)).ok).toBe(true)
  })
})
