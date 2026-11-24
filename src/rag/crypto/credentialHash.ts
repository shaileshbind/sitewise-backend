import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'

/**
 * Credential hashing (ADR-007). Credentials are 256-bit random secrets, so a slow password hash adds nothing; a keyed
 * HMAC means a leaked database alone is not enough to check guesses. The pepper is derived from RAG_MASTER_SECRET per
 * version, so the master secret can be rotated by introducing a new version.
 */

export const CURRENT_PEPPER_VERSION = 1

export function derivePepper(masterSecret: Buffer, version: number): Buffer {
  return Buffer.from(hkdfSync('sha256', masterSecret, 'rag-ai-search', `rag-credential-pepper-v${version}`, 32))
}

export function hashCredential(pepper: Buffer, token: string): Buffer {
  return createHmac('sha256', pepper).update(token, 'utf8').digest()
}

/** Constant-time comparison; false (not an exception) for differing lengths. */
export function hashesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}
