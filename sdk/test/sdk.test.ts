import { createHmac } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { AISearch, AISearchError } from '../src/browser'
import { AISearchServer, signWebhook } from '../src/server'
import { readEvents } from '../src/sse'

const SITE_KEY = `rag_pk_${'a'.repeat(12)}_${'B'.repeat(43)}`
const SECRET_KEY = `rag_sk_${'a'.repeat(12)}_${'C'.repeat(43)}`
const result = { requestId: 'req_1', answer: 'Free within 30 days [c1].', insufficientContext: false, sources: [{ id: 'c1', pageId: '1', title: 'Returns', url: 'https://shop.example/returns', snippet: '…', similarity: 0.8 }], usage: { inputTokens: 10, outputTokens: 5, estimated: false }, conversation: { id: 'conv-1', turn: 1, token: 'cv1.abc' } }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const sse = (text: string) =>
  new Response(
    new ReadableStream({
      start(c) {
        // Split mid-event, as a network would.
        const bytes = new TextEncoder().encode(text)
        c.enqueue(bytes.slice(0, 17))
        c.enqueue(bytes.slice(17))
        c.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  )

describe('server-sent events', () => {
  it('reads events split across chunks, ignores comments, handles CRLF', async () => {
    const body = new Response('event: status\r\ndata: {"stage":"retrieving"}\r\n\r\n: ping\n\nevent: answer\ndata: {"delta":"Hi "}\n\nevent: done\ndata: {"ok":true}').body!
    const out = []
    for await (const e of readEvents(body)) out.push(e)
    expect(out).toEqual([
      { event: 'status', data: { stage: 'retrieving' } },
      { event: 'answer', data: { delta: 'Hi ' } },
      { event: 'done', data: { ok: true } },
    ])
  })
})

describe('browser SDK', () => {
  it('refuses a secret key outright, and needs exactly one credential', () => {
    expect(() => new AISearch({ baseUrl: 'https://ai.example', siteKey: SECRET_KEY })).toThrow(/Never put a secret key/)
    expect(() => new AISearch({ baseUrl: 'https://ai.example' })).toThrow(/either siteKey or getToken/)
    expect(() => new AISearch({ baseUrl: 'https://ai.example', siteKey: 'rag_pk_short' })).toThrow(/publishable key/)
    expect(() => new AISearch({ baseUrl: 'javascript:alert(1)', siteKey: SITE_KEY })).toThrow()
  })

  it('sends the site key, never cookies, and maps API errors', async () => {
    const fetch = vi.fn(async () => json({ error: { code: 'origin_not_allowed', message: 'Not here', requestId: 'req_9' } }, 403))
    const client = new AISearch({ baseUrl: 'https://ai.example/any/path', siteKey: SITE_KEY, fetch })
    const err = await client.search('q').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AISearchError)
    expect(err).toMatchObject({ code: 'origin_not_allowed', status: 403, requestId: 'req_9' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://ai.example/api/v1/search')
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', headers: { authorization: `Bearer ${SITE_KEY}` } })
  })

  it('renews a token 60 s before it expires, and once on a 401', async () => {
    let n = 0
    // token1 expires in 50 s (inside the 60 s margin); later tokens in 10 minutes.
    const getToken = vi.fn(async () => ({ accessToken: `rag_at_token${++n}`, expiresAt: new Date(Date.now() + (n === 1 ? 50_000 : 600_000)).toISOString() }))
    const seen: string[] = []
    let refuseToken2 = false
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).authorization!
      seen.push(auth.slice('Bearer '.length))
      return refuseToken2 && auth.endsWith('token2') ? json({ error: { code: 'unauthorized', message: 'revoked' } }, 401) : json(result)
    })
    const client = new AISearch({ baseUrl: 'https://ai.example', getToken, fetch: fetch as unknown as typeof globalThis.fetch })
    await client.search('one') // a fresh token is used as it comes
    await client.search('two') // token1 is within 60 s of expiry: renewed before use
    await client.search('three') // token2 still valid: reused
    refuseToken2 = true
    await client.search('four') // token2 refused: renewed once, retried
    expect(seen).toEqual(['rag_at_token1', 'rag_at_token2', 'rag_at_token2', 'rag_at_token2', 'rag_at_token3'])
    expect(getToken).toHaveBeenCalledTimes(3)
  })

  it('streams: status, pieces of the answer, sources, done; an error event rejects', async () => {
    const events = [
      'event: status\ndata: {"stage":"retrieving"}\n\n',
      'event: status\ndata: {"stage":"generating"}\n\n',
      'event: answer\ndata: {"delta":"Free within "}\n\n',
      'event: answer\ndata: {"delta":"30 days [c1]."}\n\n',
      `event: sources\ndata: ${JSON.stringify({ sources: result.sources })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ requestId: 'req_1', insufficientContext: false, usage: result.usage, conversation: result.conversation })}\n\n`,
    ].join('')
    const bodies: unknown[] = []
    const client = new AISearch({
      baseUrl: 'https://ai.example',
      siteKey: SITE_KEY,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse(events)
      },
    })
    const stages: string[] = []
    const deltas: string[] = []
    const r = await client.searchStream('q', { onStatus: (s) => stages.push(s), onDelta: (d) => deltas.push(d) })
    expect(stages).toEqual(['retrieving', 'generating'])
    expect(deltas).toEqual(['Free within ', '30 days [c1].'])
    expect(r).toEqual(result)
    // A follow-up sends the conversation token back; a first question sends none.
    await client.searchStream('and the price?', {}, { conversation: r.conversation.token })
    expect(bodies).toEqual([
      { query: 'q', stream: true },
      { query: 'and the price?', stream: true, conversation: 'cv1.abc' },
    ])

    const failing = new AISearch({ baseUrl: 'https://ai.example', siteKey: SITE_KEY, fetch: async () => sse('event: status\ndata: {"stage":"retrieving"}\n\nevent: error\ndata: {"error":{"code":"provider_unavailable","message":"Later","requestId":"req_2"}}\n\n') })
    await expect(failing.searchStream('q')).rejects.toMatchObject({ code: 'provider_unavailable', requestId: 'req_2' })
  })
})

describe('server SDK', () => {
  it('needs a secret key; mints tokens and reads usage with it', async () => {
    expect(() => new AISearchServer({ baseUrl: 'https://ai.example', secretKey: SITE_KEY })).toThrow(/secret key/)
    const fetch = vi.fn(async () => json({ accessToken: 'rag_at_x', tokenType: 'Bearer', expiresAt: '2030-01-01T00:00:00.000Z' }, 201))
    const server = new AISearchServer({ baseUrl: 'https://ai.example', secretKey: SECRET_KEY, fetch })
    expect(await server.createAccessToken({ origin: 'https://shop.example', subject: 'u1' })).toMatchObject({ accessToken: 'rag_at_x' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://ai.example/api/v1/auth/token')
    expect(JSON.parse(init.body as string)).toEqual({ origin: 'https://shop.example', subject: 'u1' })
  })

  it('signs page events exactly as the platform verifies them, 50 per request', async () => {
    expect(signWebhook('whsec_test', 1_800_000_000, '{"a":1}')).toBe(`v1=${createHmac('sha256', 'whsec_test').update('1800000000.{"a":1}').digest('hex')}`)
    const bodies: string[] = []
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      bodies.push(init.body as string)
      expect(headers['x-rag-signature']).toBe(signWebhook('whsec_test', Number(headers['x-rag-timestamp']), init.body as string))
      const n = (JSON.parse(init.body as string) as { events: unknown[] }).events.length
      return json({ accepted: true, queued: n, results: Array.from({ length: n }, (_, i) => ({ url: `u${i}`, outcome: 'queued' })) }, 202)
    })
    const server = new AISearchServer({ baseUrl: 'https://ai.example', secretKey: SECRET_KEY, webhook: { sourceId: 'src-1', secret: 'whsec_test' }, fetch: fetch as unknown as typeof globalThis.fetch })
    const events = Array.from({ length: 120 }, (_, i) => ({ event: 'page.updated' as const, url: `https://shop.example/p${i}` }))
    expect(await server.notifyPageChanged(events)).toHaveLength(120)
    expect(bodies.map((b) => (JSON.parse(b) as { events: unknown[] }).events.length)).toEqual([50, 50, 20])
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('https://ai.example/api/v1/webhooks/sites/src-1')
    await expect(new AISearchServer({ baseUrl: 'https://ai.example', secretKey: SECRET_KEY }).notifyPageChanged(events[0]!)).rejects.toThrow(/webhook/)
  })
})
