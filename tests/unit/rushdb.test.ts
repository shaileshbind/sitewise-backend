import { describe, expect, it } from 'vitest'

import { createRushDbClient, RushDbError, searchableText, tenantOf } from '@/rag/retrieval/rushdb'

/** Phase 12 (ADR-067): the RushDB client's requests and errors, without a server. */

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function fakeFetch(reply: { status: number; body: unknown } | Error) {
  const sent: Sent[] = []
  const impl = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) })
    if (reply instanceof Error) throw reply
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { sent, impl }
}

describe('RushDB client', () => {
  it('names the tenant in the header and the envelope, and returns the response', async () => {
    const timings: number[] = []
    const f = fakeFetch({ status: 200, body: { protocolVersion: 1, serverTimingMs: 3, response: { kind: 'records', records: [], total: 0 } } })
    const client = createRushDbClient({ url: 'http://127.0.0.1:3100/', token: 'secret-token', onServerTiming: (ms) => timings.push(ms) }, f.impl)
    const scope = tenantOf('0192f0c4-7a1e-7b8a-9c3d-2f6e5a4b3c21')
    await expect(client.execute(scope, { kind: 'query' })).resolves.toEqual({ kind: 'records', records: [], total: 0 })
    expect(f.sent[0]).toEqual({
      url: 'http://127.0.0.1:3100/protocol/v1/execute',
      headers: { authorization: 'Bearer secret-token', 'x-rushdb-tenant': 'website:0192f0c4-7a1e-7b8a-9c3d-2f6e5a4b3c21', 'content-type': 'application/json' },
      body: { protocolVersion: 1, context: { scope: 'website:0192f0c4-7a1e-7b8a-9c3d-2f6e5a4b3c21' }, operation: { kind: 'query' } },
    })
    expect(timings).toEqual([3])
  })

  it('turns error envelopes, short auth errors and network failures into RushDbError', async () => {
    const busy = createRushDbClient({ url: 'http://x', token: 't' }, fakeFetch({ status: 503, body: { error: { code: 'unavailable', message: 'text index is building', retryable: true } } }).impl)
    await expect(busy.execute('s', {})).rejects.toMatchObject({ name: 'RushDbError', status: 503, code: 'unavailable', retryable: true })
    const denied = createRushDbClient({ url: 'http://x', token: 't' }, fakeFetch({ status: 401, body: { error: 'unauthorized' } }).impl)
    await expect(denied.execute('s', {})).rejects.toMatchObject({ status: 401, code: 'unauthorized', retryable: false })
    const down = createRushDbClient({ url: 'http://x', token: 'placeholder' }, fakeFetch(new TypeError('fetch failed')).impl)
    const err = await down.execute('s', {}).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RushDbError)
    expect(err).toMatchObject({ code: 'unreachable', retryable: true })
    // The token never appears in an error.
    expect(String((err as Error).message)).not.toContain('placeholder')
  })

  it('indexes title, heading and text together for BM25', () => {
    expect(searchableText({ title: 'Shipping', headingContext: 'Rates', content: 'Express costs 15 dollars.' })).toBe('Shipping\nRates\nExpress costs 15 dollars.')
    expect(searchableText({ title: null, headingContext: ' ', content: 'Only text.' })).toBe('Only text.')
  })
})
