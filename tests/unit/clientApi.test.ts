import { randomBytes } from 'node:crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import { ApiError } from '@/rag/http/errors'
import { answerPieces, sseEvent, streamEvents } from '@/rag/http/sse'
import { widgetConfigSchema } from '@/rag/domain/websiteConfig'

// Access tokens derive their key from the core environment; a throwaway one for this file.
beforeAll(() => {
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://user:pass@localhost:5432/unused',
    PAYLOAD_SECRET: 'x'.repeat(40),
    RAG_MASTER_SECRET: randomBytes(32).toString('base64'),
    RAG_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
})

const ids = { websiteId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222', credentialId: '42' }

describe('access tokens', () => {
  it('round-trips, with no header or algorithm to tamper with', async () => {
    const { mintAccessToken, verifyAccessToken } = await import('@/rag/credentials/accessToken')
    const { token, payload } = mintAccessToken({ ...ids, ttlSeconds: 600, origin: 'https://shop.example', subject: 'user-1' }, 1_800_000_000)
    expect(token).toMatch(/^rag_at_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/)
    expect(payload).toMatchObject({ v: 1, wid: ids.websiteId, cid: ids.clientId, kid: '42', scp: ['search:read'], iat: 1_800_000_000, exp: 1_800_000_600, org: 'https://shop.example' })
    expect(payload.sub).not.toContain('user-1')
    expect(verifyAccessToken(token, 1_800_000_100)).toEqual({ ok: true, payload })
  })

  it('expiry allows 60 s of skew; tampering and odd shapes are refused', async () => {
    const { mintAccessToken, verifyAccessToken } = await import('@/rag/credentials/accessToken')
    const { token } = mintAccessToken({ ...ids, ttlSeconds: 60 }, 1_800_000_000)
    expect(verifyAccessToken(token, 1_800_000_119).ok).toBe(true)
    expect(verifyAccessToken(token, 1_800_000_121)).toEqual({ ok: false, reason: 'expired' })
    const [head, sig] = token.split('.')
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(head!.slice(7), 'base64url').toString()), kid: '43' })).toString('base64url')
    expect(verifyAccessToken(`rag_at_${other}.${sig}`, 1_800_000_000)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifyAccessToken(`rag_sk_${token.slice(7)}`, 1_800_000_000)).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyAccessToken('rag_at_.', 1_800_000_000)).toEqual({ ok: false, reason: 'malformed' })
    // A future token (beyond the skew) wasn't minted by us.
    expect(verifyAccessToken(mintAccessToken({ ...ids, ttlSeconds: 60 }, 1_800_000_500).token, 1_800_000_000)).toEqual({ ok: false, reason: 'malformed' })
  })

  it('only the canonical spelling of the signature passes', async () => {
    const { mintAccessToken, verifyAccessToken } = await import('@/rag/credentials/accessToken')
    const { token } = mintAccessToken({ ...ids, ttlSeconds: 60 }, 1_800_000_000)
    const [head, sig] = token.split('.')
    // The last character of 43 carries 4 bits; the other spellings of those 4 bits decode to the same bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const base = alphabet.indexOf(sig!.at(-1)!) & ~3
    const variants = [0, 1, 2, 3].map((i) => `${sig!.slice(0, -1)}${alphabet[base + i]}`).filter((s) => s !== sig)
    expect(variants).toHaveLength(3)
    for (const v of variants) {
      expect(Buffer.from(v, 'base64url').equals(Buffer.from(sig!, 'base64url'))).toBe(true)
      expect(verifyAccessToken(`${head}.${v}`, 1_800_000_000)).toEqual({ ok: false, reason: 'bad_signature' })
    }
  })

  it('the same subject gives the same HMAC; different subjects differ', async () => {
    const { subjectHash } = await import('@/rag/credentials/accessToken')
    expect(subjectHash('a')).toBe(subjectHash('a'))
    expect(subjectHash('a')).not.toBe(subjectHash('b'))
    expect(subjectHash('a')).toMatch(/^[A-Za-z0-9_-]{22}$/)
  })
})

describe('server-sent events', () => {
  it('splits the checked answer into pieces that join back exactly', () => {
    const text = 'Returns are free within 30 days [c1]. Express\nshipping costs 15 dollars [c2].'
    const pieces = answerPieces(text)
    expect(pieces.length).toBeGreaterThan(2)
    expect(pieces.join('')).toBe(text)
    expect(answerPieces('')).toEqual([])
    expect(sseEvent('status', { stage: 'retrieving' })).toBe('event: status\ndata: {"stage":"retrieving"}\n\n')
  })

  it('a failure before the first event is thrown (the caller answers with JSON)', async () => {
    await expect(streamEvents(() => Promise.reject(new ApiError('quota_exceeded', 'Over quota')), () => {}, { requestId: 'req_1', headers: {} })).rejects.toMatchObject({ code: 'quota_exceeded' })
  })

  it('sends heartbeats, and closes with an error event at the time limit', async () => {
    const res = await streamEvents(
      (emit) => {
        emit('status', { stage: 'retrieving' })
        return new Promise(() => {}) // never finishes
      },
      () => {},
      { requestId: 'req_1', headers: { 'access-control-allow-origin': 'https://shop.example' }, heartbeatMs: 20, maxMs: 120 },
    )
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(res.headers.get('access-control-allow-origin')).toBe('https://shop.example')
    const text = await res.text()
    expect(text.startsWith('event: status\n')).toBe(true)
    expect(text).toContain(': ping\n\n')
    expect(text.trimEnd().endsWith('"requestId":"req_1"}}')).toBe(true)
    expect(text).toContain('event: error\ndata: {"error":{"code":"provider_unavailable"')
  })

  it('aborts the work at the time limit, and when the client goes away', async () => {
    const signals: AbortSignal[] = []
    const hang = (emit: (e: string, d: unknown) => void, signal: AbortSignal) => {
      signals.push(signal)
      emit('status', { stage: 'generating' })
      return new Promise<never>(() => {})
    }
    const timed = await streamEvents(hang, () => {}, { requestId: 'req_2', headers: {}, maxMs: 50 })
    await timed.text()
    expect(signals[0]!.aborted).toBe(true)

    const left = await streamEvents(hang, () => {}, { requestId: 'req_3', headers: {}, maxMs: 60_000 })
    const reader = left.body!.getReader()
    await reader.read()
    expect(signals[1]!.aborted).toBe(false)
    await reader.cancel()
    expect(signals[1]!.aborted).toBe(true)
  })
})

describe('widget settings', () => {
  it('fill in defaults and refuse markup, non-https logos and bad colours', () => {
    expect(widgetConfigSchema.parse({})).toMatchObject({ theme: 'auto', position: 'bottom-right', primaryColor: '#2f5bea', logoUrl: null, suggestedQuestions: [] })
    for (const bad of [
      { welcomeMessage: '<img src=x onerror=alert(1)>' },
      { assistantName: 'Bot\u0007' },
      { logoUrl: 'http://cdn.example/logo.png' },
      { logoUrl: 'javascript:alert(1)' },
      { primaryColor: 'red; background:url(x)' },
      { suggestedQuestions: Array.from({ length: 7 }, (_, i) => `Q${i}`) },
      { language: 'en_US; x' },
      { unknown: true },
    ]) {
      expect(widgetConfigSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
    expect(widgetConfigSchema.parse({ logoUrl: 'https://cdn.example/logo.png', language: 'fr-CA' })).toMatchObject({ logoUrl: 'https://cdn.example/logo.png', language: 'fr-CA' })
  })
})
