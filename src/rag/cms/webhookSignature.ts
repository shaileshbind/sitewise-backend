import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Webhook signatures (Surface C). The client's CMS signs `<timestamp>.<raw body>` with the per-source secret:
 *
 *   X-Rag-Timestamp: <unix seconds>
 *   X-Rag-Signature: v1=<hex HMAC-SHA-256>
 *
 * The timestamp must be within ±5 minutes and each signature is accepted once (nonce table), so a captured request
 * can't be replayed. The reference sender is in cms/clientHook.ts.
 */

export const SIGNATURE_TOLERANCE_SECONDS = 300

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')}`
}

export type SignatureCheck = { ok: true; nonce: string } | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' }

export function verifyWebhook(secret: string, headers: { timestamp: string | null; signature: string | null }, rawBody: string, nowSeconds = Math.floor(Date.now() / 1000)): SignatureCheck {
  if (!headers.timestamp || !headers.signature) return { ok: false, reason: 'missing' }
  if (!/^\d{9,11}$/.test(headers.timestamp)) return { ok: false, reason: 'malformed' }
  const m = /^v1=([0-9a-f]{64})$/.exec(headers.signature.trim())
  if (!m) return { ok: false, reason: 'malformed' }
  const ts = Number(headers.timestamp)
  if (Math.abs(nowSeconds - ts) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: 'stale' }
  const expected = Buffer.from(signWebhook(secret, ts, rawBody).slice(3), 'hex')
  const given = Buffer.from(m[1]!, 'hex')
  if (!timingSafeEqual(expected, given)) return { ok: false, reason: 'mismatch' }
  return { ok: true, nonce: m[1]! }
}
