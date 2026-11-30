import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

import { getCoreEnv } from '../config/env'

/**
 * Short-lived access tokens for browsers (PLAN_V2 §6.1, ADR-047). A client's backend mints one with its secret key;
 * the widget uses it instead of a key.
 *
 *   rag_at_<base64url(payload JSON)>.<base64url(HMAC-SHA-256(K, "rag_at_" + payload64))>
 *
 * K = HKDF-SHA-256(RAG_MASTER_SECRET, info "rag-access-token-v1"). There is no header and no algorithm field, so
 * there is nothing to downgrade. The token is never stored or logged; its `jti` is. The subject, when given, is
 * kept only as an HMAC so raw end-user IDs never reach the platform's storage.
 */

export const ACCESS_TOKEN_PREFIX = 'rag_at_'
export const MIN_TTL_SECONDS = 60
export const MAX_TTL_SECONDS = 3600
export const DEFAULT_TTL_SECONDS = 600
/** Allowed difference between our clock and the clock that set `exp`/`iat`. */
export const CLOCK_SKEW_SECONDS = 60

const TOKEN_RE = /^rag_at_([A-Za-z0-9_-]{40,2000})\.([A-Za-z0-9_-]{43})$/

const payloadSchema = z
  .object({
    v: z.literal(1),
    /** Website (project) ID. */
    wid: z.uuid(),
    /** Client ID. */
    cid: z.uuid(),
    /** Parent secret key's credential ID. */
    kid: z.string().regex(/^\d{1,18}$/),
    scp: z.array(z.literal('search:read')).length(1),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
    jti: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
    /** Origin the token is bound to (exact scheme://host[:port]). */
    org: z.string().max(300).optional(),
    /** HMAC of the caller's end-user subject (rate limits per visitor). */
    sub: z.string().regex(/^[A-Za-z0-9_-]{22}$/).optional(),
  })
  .strict()

export type AccessTokenPayload = z.infer<typeof payloadSchema>

let keys: { sign: Buffer; subject: Buffer } | null = null
function tokenKeys() {
  if (!keys) {
    const master = Buffer.from(getCoreEnv().RAG_MASTER_SECRET, 'base64')
    keys = {
      sign: Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'rag-access-token-v1', 32)),
      subject: Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'rag-access-token-subject-v1', 32)),
    }
  }
  return keys
}

const signature = (payload64: string) => createHmac('sha256', tokenKeys().sign).update(`${ACCESS_TOKEN_PREFIX}${payload64}`, 'utf8').digest()

/** The stored, non-reversible form of an end-user subject. */
export const subjectHash = (subject: string) => createHmac('sha256', tokenKeys().subject).update(subject, 'utf8').digest().subarray(0, 16).toString('base64url')

export function mintAccessToken(
  p: { websiteId: string; clientId: string; credentialId: string; ttlSeconds: number; origin?: string; subject?: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): { token: string; payload: AccessTokenPayload } {
  const payload: AccessTokenPayload = {
    v: 1,
    wid: p.websiteId,
    cid: p.clientId,
    kid: p.credentialId,
    scp: ['search:read'],
    iat: nowSeconds,
    exp: nowSeconds + p.ttlSeconds,
    jti: randomBytes(16).toString('base64url'),
    ...(p.origin ? { org: p.origin } : {}),
    ...(p.subject ? { sub: subjectHash(p.subject) } : {}),
  }
  const payload64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return { token: `${ACCESS_TOKEN_PREFIX}${payload64}.${signature(payload64).toString('base64url')}`, payload }
}

export type TokenCheck = { ok: true; payload: AccessTokenPayload } | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' }

/**
 * Steps 1–4 of verification: strict pattern, constant-time signature, parse and schema, expiry with clock skew.
 * The database checks (parent key, website and client status) and the origin check are the caller's.
 */
export function verifyAccessToken(raw: string, nowSeconds = Math.floor(Date.now() / 1000)): TokenCheck {
  const m = TOKEN_RE.exec(raw)
  if (!m) return { ok: false, reason: 'malformed' }
  // Compared as text, so only the canonical encoding passes: the last character of a 32-byte signature carries two
  // unused bits, and decoding first would accept up to four spellings of one signature.
  const given = Buffer.from(m[2]!, 'utf8')
  const expected = Buffer.from(signature(m[1]!).toString('base64url'), 'utf8')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' }
  let payload: AccessTokenPayload
  try {
    payload = payloadSchema.parse(JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) return { ok: false, reason: 'expired' }
  // A token issued in the future (beyond the skew), or living longer than any token may, wasn't made by mint.
  if (payload.iat - CLOCK_SKEW_SECONDS > nowSeconds || payload.exp - payload.iat > MAX_TTL_SECONDS) return { ok: false, reason: 'malformed' }
  return { ok: true, payload }
}

export const looksLikeAccessToken = (raw: string) => raw.startsWith(ACCESS_TOKEN_PREFIX)
