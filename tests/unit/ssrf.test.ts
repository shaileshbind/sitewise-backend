import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { checkIp } from '@/rag/net/ipPolicy'
import { createSafeFetcher, FetchBlockedError, FetchFailedError, HTML_TYPES, type SafeFetchPolicy } from '@/rag/net/safeFetch'
import type { Resolver } from '@/rag/net/websiteUrl'

/**
 * SSRF suite (section 6, all mandatory). A local server plays the "public" site; the address policy treats exactly
 * 127.0.0.1 as public for these tests and applies the real rules to everything else, so every rejection below is
 * the production code path.
 */

let server: http.Server
let port = 0
const requests: { path: string; host: string; cookie?: string; authorization?: string }[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push({ path: req.url ?? '', host: req.headers.host ?? '', cookie: req.headers.cookie, authorization: req.headers.authorization })
    const url = new URL(req.url ?? '/', 'http://x')
    const html = (body: string, extra: Record<string, string> = {}) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session=abc', ...extra })
      res.end(body)
    }
    switch (url.pathname) {
      case '/ok':
        return html('<p>ok</p>')
      case '/redirect': // to an arbitrary target given in ?to=
        res.writeHead(302, { location: url.searchParams.get('to') ?? '/' })
        return res.end()
      case '/loop':
        res.writeHead(302, { location: '/loop' })
        return res.end()
      case '/big':
        return html('x'.repeat(6 * 1024 * 1024))
      case '/big-chunked': {
        res.writeHead(200, { 'content-type': 'text/html' })
        const chunk = 'y'.repeat(1024 * 1024)
        for (let i = 0; i < 7; i++) res.write(chunk)
        return res.end()
      }
      case '/bomb':
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        return res.end(gzipSync(Buffer.alloc(50 * 1024 * 1024, 0x61)))
      case '/double-encoding':
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip, gzip' })
        return res.end(gzipSync(gzipSync(Buffer.from('<p>x</p>'))))
      case '/gzip':
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        return res.end(gzipSync(Buffer.from('<p>compressed ok</p>')))
      case '/binary':
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        return res.end(Buffer.alloc(10))
      case '/slow':
        res.writeHead(200, { 'content-type': 'text/html' })
        res.write('<p>')
        return // never ends
      case '/etag':
        if (req.headers['if-none-match'] === '"v1"') {
          res.writeHead(304, { etag: '"v1"' })
          return res.end()
        }
        return html('<p>v1</p>', { etag: '"v1"' })
      case '/error':
        res.writeHead(503)
        return res.end()
      case '/missing':
        res.writeHead(404, { 'content-type': 'text/html' })
        return res.end('nope')
      default:
        res.writeHead(404)
        return res.end()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

const PUBLIC_TEST_IP = '127.0.0.1'
const testCheck = (ip: string) => (ip === PUBLIC_TEST_IP ? ({ allowed: true, address: ip, family: 4 } as const) : checkIp(ip))

const dns: Record<string, string[]> = {
  'site.test': [PUBLIC_TEST_IP],
  'www.site.test': [PUBLIC_TEST_IP],
  'internal.test': ['10.0.0.8'],
  'meta.test': ['169.254.169.254'],
  'v6-loop.test': ['::1'],
  'mapped.test': ['::ffff:127.0.0.2'],
  'mixed.test': [PUBLIC_TEST_IP, '192.168.1.10'],
  'other-client.test': [PUBLIC_TEST_IP],
}
const resolver: Resolver = async (host) => {
  const a = dns[host]
  if (!a) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return a
}

function fetcher(overrides: Partial<SafeFetchPolicy> = {}) {
  return createSafeFetcher({
    userAgent: 'RagAiSearchBot/test',
    allowedPorts: [port],
    inScope: (u) => u.hostname === 'site.test' || u.hostname === 'www.site.test' || u.hostname.endsWith('.test'),
    resolver,
    checkAddress: testCheck,
    totalTimeoutMs: 2_000,
    ...overrides,
  })
}
const u = (host: string, path: string) => `http://${host}:${port}${path}`

async function blocked(p: Promise<unknown>, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(FetchBlockedError)
  expect((err as FetchBlockedError).reason).toMatch(pattern)
}

describe('safeFetch: allowed traffic', () => {
  it('fetches an in-scope public page, without sending cookies or credentials', async () => {
    const f = fetcher()
    const first = await f.fetch(u('site.test', '/ok'), { accept: HTML_TYPES })
    await f.fetch(u('site.test', '/ok'), { accept: HTML_TYPES }) // server set a cookie; it must not come back
    expect(first.status).toBe(200)
    expect(first.body.toString()).toBe('<p>ok</p>')
    const last = requests.filter((r) => r.path === '/ok').at(-1)!
    expect(last.cookie).toBeUndefined()
    expect(last.authorization).toBeUndefined()
    await f.close()
  })

  it('decompresses gzip and supports conditional requests', async () => {
    const f = fetcher()
    expect((await f.fetch(u('site.test', '/gzip'), { accept: HTML_TYPES })).body.toString()).toBe('<p>compressed ok</p>')
    expect((await f.fetch(u('site.test', '/etag'), { accept: HTML_TYPES, conditional: { etag: '"v1"' } })).status).toBe(304)
    await f.close()
  })

  it('follows an in-scope redirect and reports the final URL', async () => {
    const f = fetcher()
    const r = await f.fetch(u('site.test', `/redirect?to=${encodeURIComponent(u('www.site.test', '/ok'))}`), { accept: HTML_TYPES })
    expect(r.url).toBe(u('www.site.test', '/ok'))
    expect(r.redirects).toHaveLength(1)
    await f.close()
  })
})

describe('safeFetch: blocked before connecting', () => {
  it.each([
    ['http://localhost/', /fully qualified/],
    ['http://127.0.0.1/', /loopback/],
    ['http://2130706433/', /loopback/],
    ['http://0x7f000001/', /loopback/],
    ['http://0177.0.0.1/', /loopback/],
    ['http://10.0.0.1/', /private/],
    ['http://192.168.0.1/', /private/],
    ['http://172.16.0.1/', /private/],
    ['http://169.254.169.254/latest/meta-data/', /linkLocal/],
    ['http://100.100.100.200/', /carrierGradeNat/],
    ['http://[::1]/', /loopback/],
    ['http://[::ffff:169.254.169.254]/', /linkLocal/],
    ['http://[fd00:ec2::254]/', /uniqueLocal/],
    ['http://metadata.google.internal/', /internal name/],
    ['file:///etc/passwd', /only http and https/],
    ['gopher://site.test/', /only http and https/],
    ['http://user:pass@site.test/', /credentials/],
    ['http://site.test:8080/', /port 8080/],
  ])('%s', async (url, reason) => {
    await blocked(fetcher().fetch(url, { accept: HTML_TYPES }), reason)
  })

  it('a URL outside the site scope', async () => {
    await blocked(fetcher({ inScope: (x) => x.hostname === 'site.test' }).fetch(u('other-client.test', '/ok'), { accept: HTML_TYPES }), /outside the site scope/)
  })
})

describe('safeFetch: DNS checked at connect time', () => {
  it.each([
    ['internal.test', /private/],
    ['meta.test', /linkLocal/],
    ['v6-loop.test', /loopback/],
    ['mapped.test', /loopback/],
    ['mixed.test', /private/], // one private answer rejects the host
  ])('host %s', async (host, reason) => {
    const before = requests.length
    await blocked(fetcher().fetch(u(host, '/ok'), { accept: HTML_TYPES }), reason)
    expect(requests.length).toBe(before) // no request reached any server
  })

  it('DNS rebinding: the address used is the address checked, on every connection', async () => {
    let calls = 0
    const rebinding: Resolver = async () => (++calls === 1 ? [PUBLIC_TEST_IP] : ['169.254.169.254'])
    const f = fetcher({ resolver: rebinding })
    expect((await f.fetch(u('site.test', '/ok'), { accept: HTML_TYPES })).status).toBe(200)
    await f.close()
    // A fresh connection resolves again, gets the metadata address, and is refused before connecting.
    const g = fetcher({ resolver: rebinding })
    await blocked(g.fetch(u('site.test', '/ok'), { accept: HTML_TYPES }), /linkLocal/)
    await g.close()
  })

  it('unresolvable hosts fail (retryable)', async () => {
    const err = await fetcher().fetch(u('nowhere.test', '/ok'), { accept: HTML_TYPES }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FetchFailedError)
    expect((err as FetchFailedError).retryable).toBe(true)
  })
})

describe('safeFetch: redirects', () => {
  it.each([
    ['http://127.0.0.1/', /redirect target rejected.*loopback/],
    ['http://169.254.169.254/latest/meta-data/', /redirect target rejected.*linkLocal/],
    ['http://[::1]/', /redirect target rejected.*loopback/],
    ['file:///etc/passwd', /redirect target rejected.*only http/],
  ])('to %s is refused', async (target, reason) => {
    await blocked(fetcher().fetch(u('site.test', `/redirect?to=${encodeURIComponent(target)}`), { accept: HTML_TYPES }), reason)
  })

  it('to a host that resolves privately is refused at connect', async () => {
    await blocked(fetcher().fetch(u('site.test', `/redirect?to=${encodeURIComponent(u('internal.test', '/ok'))}`), { accept: HTML_TYPES }), /private/)
  })

  it("to another client's domain is refused (scope)", async () => {
    const f = fetcher({ inScope: (x) => x.hostname === 'site.test' })
    await blocked(f.fetch(u('site.test', `/redirect?to=${encodeURIComponent(u('other-client.test', '/ok'))}`), { accept: HTML_TYPES }), /leaves the site scope/)
  })

  it('a credential (CMS API key) is sent only to its own origin, never after a redirect elsewhere', async () => {
    const f = fetcher()
    await f.fetch(u('site.test', `/redirect?to=${encodeURIComponent(u('www.site.test', '/ok'))}`), { accept: HTML_TYPES, authorization: 'users API-Key secret-key' })
    const [first, second] = requests.slice(-2)
    expect(first).toMatchObject({ host: `site.test:${port}`, authorization: 'users API-Key secret-key' })
    expect(second).toMatchObject({ host: `www.site.test:${port}` })
    expect(second!.authorization).toBeUndefined()
    await f.close()
  })

  it('redirect loops are capped', async () => {
    await blocked(fetcher().fetch(u('site.test', '/loop'), { accept: HTML_TYPES }), /more than 5 redirects/)
  })
})

describe('safeFetch: response limits', () => {
  it('rejects a response declared larger than the cap', async () => {
    await blocked(fetcher().fetch(u('site.test', '/big'), { accept: HTML_TYPES }), /size limit/)
  })
  it('rejects a streamed response that grows past the cap', async () => {
    await blocked(fetcher().fetch(u('site.test', '/big-chunked'), { accept: HTML_TYPES }), /size limit/)
  })
  it('rejects a decompression bomb', async () => {
    await blocked(fetcher().fetch(u('site.test', '/bomb'), { accept: HTML_TYPES }), /decompressed body exceeds/)
  })
  it('rejects stacked content-encodings', async () => {
    await blocked(fetcher().fetch(u('site.test', '/double-encoding'), { accept: HTML_TYPES }), /more than one content-encoding/)
  })
  it('rejects unexpected content types', async () => {
    await blocked(fetcher().fetch(u('site.test', '/binary'), { accept: HTML_TYPES }), /unexpected content type/)
  })
  it('times out a stalled response', async () => {
    const err = await fetcher({ totalTimeoutMs: 500 })
      .fetch(u('site.test', '/slow'), { accept: HTML_TYPES })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
  })
  it('reports 5xx as retryable and passes 404 through for tombstoning', async () => {
    const err = await fetcher().fetch(u('site.test', '/error'), { accept: HTML_TYPES }).catch((e: unknown) => e)
    expect(err).toMatchObject({ retryable: true, reason: 'HTTP 503' })
    expect((await fetcher().fetch(u('site.test', '/missing'), { accept: HTML_TYPES })).status).toBe(404)
  })
})
