import { describe, expect, it } from 'vitest'

import { hashPassword, needsRehash, passwordProblem, verifyPassword } from '@/rag/crypto/password'

/** Client login passwords (ADR-066): scrypt with the parameters stored in the hash. */

describe('password hashing', () => {
  it('verifies the right password only, with a fresh salt every time', async () => {
    const a = await hashPassword('correct horse battery staple')
    const b = await hashPassword('correct horse battery staple')
    expect(a).toMatch(/^scrypt\$15\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(a).not.toBe(b)
    expect(await verifyPassword('correct horse battery staple', a)).toBe(true)
    expect(await verifyPassword('correct horse battery stapl', a)).toBe(false)
    expect(await verifyPassword('', a)).toBe(false)
    expect(needsRehash(a)).toBe(false)
  })

  it('matches the same password typed in another Unicode form (NFKC)', async () => {
    const h = await hashPassword('ｃａｆé passphrase 2026')
    expect(await verifyPassword('café passphrase 2026', h)).toBe(true)
  })

  it('treats anything it did not write as a wrong password, and refuses extreme parameters', async () => {
    for (const stored of ['', 'plain', '$2b$10$abcdefghijklmnopqrstuv', 'scrypt$15$8$1$short$short']) {
      expect(await verifyPassword('x', stored)).toBe(false)
    }
    // A tampered row asking for 2^30 rounds is not attempted.
    const h = await hashPassword('correct horse battery staple')
    expect(await verifyPassword('correct horse battery staple', h.replace('scrypt$15$', 'scrypt$30$'))).toBe(false)
    expect(needsRehash(h.replace('scrypt$15$', 'scrypt$14$'))).toBe(true)
  })
})

describe('password rules', () => {
  it('asks for length, not composition', () => {
    expect(passwordProblem('short', 'ana@acme.example')).toBe('Use at least 12 characters.')
    expect(passwordProblem('x'.repeat(201), 'ana@acme.example')).toBe('Use at most 200 characters.')
    expect(passwordProblem('aaaaaaaaaaaaaaaa', 'ana@acme.example')).toBe('The password must not be one repeated character.')
    expect(passwordProblem('ANA@acme.example', 'ana@acme.example')).toBe('The password must not be the email address.')
    expect(passwordProblem('all lower case words are fine', 'ana@acme.example')).toBeNull()
    // Characters, not UTF-16 units: twelve emoji are twelve characters.
    expect(passwordProblem('🙂'.repeat(11) + '🙃', 'ana@acme.example')).toBeNull()
  })
})
