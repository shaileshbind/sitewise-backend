import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { EnvError, getAiEnv, getCoreEnv } from '@/rag/config/env'
import { allowedOriginsSchema, normalizeOrigin } from '@/rag/domain/websiteConfig'
import { clientIp } from '@/rag/http/route'
import { redact } from '@/rag/logging/logger'

const validCore = () => ({
  DATABASE_URL: 'postgres://rag_app:pw@localhost:5440/rag',
  PAYLOAD_SECRET: 'x'.repeat(40),
  RAG_MASTER_SECRET: randomBytes(32).toString('base64'),
  RAG_ENCRYPTION_KEY: `v3:${randomBytes(32).toString('base64')}`,
})

describe('environment validation', () => {
  it('parses a valid core environment with defaults', () => {
    const env = getCoreEnv(validCore())
    expect(env.RAG_ENCRYPTION_KEY.version).toBe(3)
    expect(env.RAG_ENCRYPTION_KEY.key).toHaveLength(32)
    expect(env.CRAWLER_MAX_PAGES).toBe(500)
  })

  it('treats a bare base64 key as version 1', () => {
    expect(getCoreEnv({ ...validCore(), RAG_ENCRYPTION_KEY: randomBytes(32).toString('base64') }).RAG_ENCRYPTION_KEY.version).toBe(1)
  })

  it('fails fast naming the variables but never echoing their values', () => {
    const bad = { ...validCore(), RAG_MASTER_SECRET: 'c2hvcnQ=', RAG_ENCRYPTION_KEY: 'v1:dG9vLXNob3J0', DATABASE_URL: 'mysql://x' }
    let message = ''
    try {
      getCoreEnv(bad)
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError)
      message = (e as Error).message
    }
    expect(message).toContain('RAG_MASTER_SECRET')
    expect(message).toContain('RAG_ENCRYPTION_KEY')
    expect(message).toContain('DATABASE_URL')
    expect(message).not.toContain('c2hvcnQ=')
    expect(message).not.toContain('dG9vLXNob3J0')
  })

  it('requires only the active provider key, and only for AI features', () => {
    expect(() => getAiEnv({ AI_PROVIDER: 'gemini' })).toThrow(/GEMINI_API_KEY/)
    expect(getAiEnv({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' }).GEMINI_EMBEDDING_DIMENSIONS).toBe(768)
    expect(() => getAiEnv({ AI_PROVIDER: 'openai', GEMINI_API_KEY: 'k' })).toThrow(/OPENAI_API_KEY/)
  })
})

describe('allowed origins', () => {
  it('normalises exact origins', () => {
    expect(normalizeOrigin('https://Shop.Example.com')).toBe('https://shop.example.com')
    expect(normalizeOrigin('https://example.com:8443/')).toBe('https://example.com:8443')
  })

  it.each(['*', 'https://*.example.com', 'https://example.com/path', 'https://example.com?x=1', 'ftp://example.com', 'example.com'])(
    'rejects %s',
    (raw) => {
      expect(normalizeOrigin(raw)).toBeNull()
    },
  )

  it('dedupes and rejects the whole list on one bad entry', () => {
    expect(allowedOriginsSchema.parse(['https://a.com', 'https://A.com/'])).toEqual(['https://a.com'])
    expect(allowedOriginsSchema.safeParse(['https://a.com', '*']).success).toBe(false)
  })
})

describe('client IP', () => {
  const h = (xff: string) => new Headers({ 'x-forwarded-for': xff })

  it('trusts only the configured number of proxy hops', () => {
    // Client spoofs "1.1.1.1"; the real client 203.0.113.9 was appended by our single proxy.
    expect(clientIp(h('1.1.1.1, 203.0.113.9'), 1)).toBe('203.0.113.9')
    expect(clientIp(h('1.1.1.1, 203.0.113.9, 10.0.0.2'), 2)).toBe('203.0.113.9')
    expect(clientIp(h('203.0.113.9'), 0)).toBeNull()
    expect(clientIp(h('not-an-ip'), 1)).toBeNull()
    expect(clientIp(h('::ffff:203.0.113.9'), 1)).toBe('203.0.113.9')
    // A chain shorter than the trusted hops is entirely caller-controlled.
    expect(clientIp(h('198.51.100.7'), 2)).toBeNull()
    expect(clientIp(h(''), 1)).toBeNull()
  })
})

describe('log redaction', () => {
  it('masks secret-looking keys and platform tokens anywhere', () => {
    const token = 'rag_sk_abcdefghijkl_' + 'A'.repeat(43)
    const out = JSON.stringify(
      redact({
        authorization: `Bearer ${token}`,
        nested: { apiKey: 'k', password: 'p', credential_hash: Buffer.alloc(32), note: `user pasted ${token}` },
        list: [{ token: 't' }],
      }),
    )
    expect(out).not.toContain('A'.repeat(43))
    expect(out).not.toContain('"k"')
    expect(out).not.toContain('"p"')
    expect(out).toContain('rag_sk_abcdefghijkl_[redacted]')
  })

  it('masks access tokens in text', () => {
    const out = JSON.stringify(redact({ note: 'sent rag_at_eyJ2IjoxfQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ as bearer' }))
    expect(out).toContain('sent rag_at_[redacted] as bearer')
    expect(out).not.toContain('eyJ2IjoxfQ')
  })
})
