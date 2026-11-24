import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { DecryptionError, needsReseal, open, seal, type KeyRing } from '@/rag/crypto/aead'
import { derivePepper, hashCredential, hashesEqual } from '@/rag/crypto/credentialHash'
import { displayPrefix, generateToken, parseToken } from '@/rag/credentials/token'

describe('credential tokens', () => {
  it('generates parseable secret and publishable tokens', () => {
    for (const kind of ['secret', 'publishable'] as const) {
      const t = generateToken(kind)
      expect(t.token).toMatch(kind === 'secret' ? /^rag_sk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/ : /^rag_pk_/)
      expect(parseToken(t.token)).toEqual(t)
    }
  })

  it('never repeats prefixes or tokens', () => {
    const tokens = new Set(Array.from({ length: 500 }, () => generateToken('secret').token))
    const prefixes = new Set([...tokens].map((t) => parseToken(t)!.prefix))
    expect(tokens.size).toBe(500)
    expect(prefixes.size).toBe(500)
  })

  it.each([
    '',
    'rag_sk_abc',
    'rag_xx_abcdefghijkl_' + 'a'.repeat(43),
    'rag_sk_ABCDEFGHIJKL_' + 'a'.repeat(43), // upper-case prefix
    'rag_sk_abcdefghijk1_' + 'a'.repeat(43), // '1' is not base32
    'rag_sk_abcdefghijkl_' + 'a'.repeat(42),
    'rag_sk_abcdefghijkl_' + 'a'.repeat(43) + ' ',
    'Bearer rag_sk_abcdefghijkl_' + 'a'.repeat(43),
  ])('rejects malformed token %#', (raw) => {
    expect(parseToken(raw)).toBeNull()
  })

  it('shows only the non-secret prefix', () => {
    expect(displayPrefix('secret', 'abcdefghijkl')).toBe('rag_sk_abcdefghijkl')
  })
})

describe('credential hashing', () => {
  const master = randomBytes(32)

  it('derives distinct, stable peppers per version', () => {
    expect(derivePepper(master, 1).equals(derivePepper(master, 1))).toBe(true)
    expect(derivePepper(master, 1).equals(derivePepper(master, 2))).toBe(false)
    expect(derivePepper(randomBytes(32), 1).equals(derivePepper(master, 1))).toBe(false)
  })

  it('verifies only the exact token under the same pepper', () => {
    const pepper = derivePepper(master, 1)
    const { token } = generateToken('secret')
    const stored = hashCredential(pepper, token)
    expect(stored).toHaveLength(32)
    expect(hashesEqual(hashCredential(pepper, token), stored)).toBe(true)
    expect(hashesEqual(hashCredential(pepper, token + 'x'), stored)).toBe(false)
    expect(hashesEqual(hashCredential(derivePepper(master, 2), token), stored)).toBe(false)
    expect(hashesEqual(Buffer.alloc(16), stored)).toBe(false)
  })
})

describe('AES-256-GCM sealing', () => {
  const ring: KeyRing = { current: { version: 2, key: randomBytes(32) }, previous: { version: 1, key: randomBytes(32) } }
  const ctx = { projectId: '11111111-1111-4111-8111-111111111111', table: 'rag_content_sources', column: 'token_enc' }

  it('round-trips and uses a fresh IV each time', () => {
    const a = seal(ring, 'cms-token-123', ctx)
    const b = seal(ring, 'cms-token-123', ctx)
    expect(a.keyVersion).toBe(2)
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false)
    expect(a.ciphertext.includes(Buffer.from('cms-token-123'))).toBe(false)
    expect(open(ring, a, ctx)).toBe('cms-token-123')
  })

  it('rejects tampering', () => {
    const s = seal(ring, 'secret', ctx)
    const tampered = Buffer.from(s.ciphertext)
    tampered[14] = tampered[14]! ^ 1
    expect(() => open(ring, { ...s, ciphertext: tampered }, ctx)).toThrow(DecryptionError)
  })

  it('binds the ciphertext to its project, table and column', () => {
    const s = seal(ring, 'secret', ctx)
    expect(() => open(ring, s, { ...ctx, projectId: '22222222-2222-4222-8222-222222222222' })).toThrow(DecryptionError)
    expect(() => open(ring, s, { ...ctx, column: 'webhook_secret_enc' })).toThrow(DecryptionError)
  })

  it('decrypts values sealed with the previous key and flags them for re-sealing', () => {
    const old: KeyRing = { current: ring.previous! }
    const s = seal(old, 'legacy', ctx)
    expect(open(ring, s, ctx)).toBe('legacy')
    expect(needsReseal(ring, s)).toBe(true)
    expect(() => open({ current: ring.current }, s, ctx)).toThrow(/No key loaded/)
  })
})
