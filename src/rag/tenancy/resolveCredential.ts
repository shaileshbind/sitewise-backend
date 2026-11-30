import { hashCredential, hashesEqual } from '../crypto/credentialHash'
import { getPepper } from '../crypto/keys'
import { appendAudit } from '../db/repositories/audit'
import { findCredentialForAuth, findCredentialForAuthById, touchLastUsed, type CredentialForAuth } from '../db/repositories/credentials'
import { withAuthTx, withProjectTx } from '../db/tx'
import { looksLikeAccessToken, verifyAccessToken } from '../credentials/accessToken'
import { parseToken } from '../credentials/token'
import { auditAllowed } from '../http/rateLimit'
import { log } from '../logging/logger'
import { createProjectContext, type ProjectContext, type RequestMeta } from './context'

/**
 * Bearer credential → ProjectContext (section 4). The project comes only from the stored credential; nothing in the
 * request body or URL can choose it.
 *
 * Every failure looks the same to the caller (`unauthorized`), so responses don't reveal whether a prefix exists,
 * a key was revoked, or a client was deactivated. The reason is kept for the audit log and server logs.
 */

export type AuthFailure =
  | 'missing'
  | 'malformed'
  | 'unknown_prefix'
  | 'wrong_secret'
  | 'kind_mismatch'
  | 'revoked'
  | 'expired'
  | 'client_inactive'
  | 'missing_scope'
  | 'origin_not_allowed'

export type AuthResult = { ok: true; ctx: ProjectContext; allowedOrigins: string[] } | { ok: false; reason: AuthFailure }

export type AuthRequest = {
  authorization: string | null
  /** Browser Origin header; required for publishable keys, and checked against the allow-list for access tokens. */
  origin: string | null
  requiredScope: string
  meta: RequestMeta
}

// Compared against when the prefix is unknown, so both paths do the same hashing work.
const DUMMY_HASH = Buffer.alloc(32)

/** A refused use of a real credential is recorded against its project (at most 10 rows a minute); never the token. */
async function recordFailure(found: CredentialForAuth, req: AuthRequest, reason: AuthFailure, details: Record<string, unknown>): Promise<AuthResult> {
  if (!(await auditAllowed(`cred:${found.id}:failed`))) {
    log.warn('credential.auth_failed (audit rows throttled)', { credentialId: found.id, projectId: found.projectId, reason })
    return { ok: false, reason }
  }
  await withAuthTx((db) =>
    appendAudit(db, { actorType: 'anonymous', actorId: null }, req.meta, {
      action: 'credential.auth_failed',
      targetType: 'credential',
      targetId: found.id,
      projectId: found.projectId,
      details: { reason, ...details },
    }),
  )
  return { ok: false, reason }
}

/** Checks shared by keys and tokens: the credential is live, and so are its website and client. */
function liveFailure(found: CredentialForAuth, requiredScope: string): AuthFailure | null {
  const now = new Date()
  if (found.revokedAt) return 'revoked'
  if (found.expiresAt && found.expiresAt <= now) return 'expired'
  if (found.overlapUntil && found.overlapUntil <= now) return 'expired'
  // Both the website and its client must be live; a pending, inactive or suspended client serves no searches.
  if (found.websiteDeleted || found.websiteStatus !== 'active' || found.clientStatus !== 'active') return 'client_inactive'
  if (!found.scopes.includes(requiredScope)) return 'missing_scope'
  return null
}

/**
 * An access token (PLAN_V2 §6.1): signature and expiry first, then its parent secret key must still be live (so
 * revoking the key, or deactivating the website or client, stops every token at the next request), then the
 * origin: a token bound to an origin works only from it, and a browser origin must be on the website's allow-list.
 */
async function resolveAccessToken(raw: string, req: AuthRequest): Promise<AuthResult> {
  const check = verifyAccessToken(raw)
  if (!check.ok) return { ok: false, reason: check.reason === 'expired' ? 'expired' : check.reason === 'bad_signature' ? 'wrong_secret' : 'malformed' }
  const t = check.payload
  const found = await withAuthTx((db) => findCredentialForAuthById(db, t.kid))
  if (!found) return { ok: false, reason: 'unknown_prefix' }
  // Signed by us, so these can only differ if the key's website changed hands: refuse.
  if (found.kind !== 'secret' || found.projectId !== t.wid || found.clientId !== t.cid) return recordFailure(found, req, 'kind_mismatch', { jti: t.jti })
  const failure = liveFailure(found, req.requiredScope) ?? (t.scp.includes(req.requiredScope as 'search:read') ? null : 'missing_scope')
  if (failure) return failure === 'client_inactive' || failure === 'revoked' ? { ok: false, reason: failure } : recordFailure(found, req, failure, { jti: t.jti })
  if (t.org && req.origin !== t.org) return { ok: false, reason: 'origin_not_allowed' }
  if (req.origin && !found.allowedOrigins.includes(req.origin)) return { ok: false, reason: 'origin_not_allowed' }

  const ctx = createProjectContext({
    projectId: found.projectId,
    actor: { type: 'credential', credentialId: found.id, kind: 'token', jti: t.jti, ...(t.sub ? { sub: t.sub } : {}) },
    scopes: t.scp,
    meta: req.meta,
  })
  return { ok: true, ctx, allowedOrigins: found.allowedOrigins }
}

export async function resolveCredential(req: AuthRequest): Promise<AuthResult> {
  const header = req.authorization?.trim()
  if (!header) return { ok: false, reason: 'missing' }
  const m = /^Bearer\s+(\S+)$/i.exec(header)
  if (m && looksLikeAccessToken(m[1]!)) return resolveAccessToken(m[1]!, req)
  const parsed = m ? parseToken(m[1]!) : null
  if (!parsed) return { ok: false, reason: 'malformed' }

  const found = await withAuthTx((db) => findCredentialForAuth(db, parsed.prefix))
  if (!found) {
    hashesEqual(hashCredential(getPepper(1), parsed.token), DUMMY_HASH)
    return { ok: false, reason: 'unknown_prefix' }
  }

  const fail = (reason: AuthFailure) => recordFailure(found, req, reason, { prefix: parsed.prefix })
  if (!hashesEqual(hashCredential(getPepper(found.pepperVersion), parsed.token), found.hash)) return fail('wrong_secret')
  if (found.kind !== parsed.kind) return fail('kind_mismatch')
  const failure = liveFailure(found, req.requiredScope)
  if (failure) return fail(failure)
  if (found.kind === 'publishable' && (!req.origin || !found.allowedOrigins.includes(req.origin))) return fail('origin_not_allowed')

  const ctx = createProjectContext({
    projectId: found.projectId,
    actor: { type: 'credential', credentialId: found.id, kind: found.kind },
    scopes: found.scopes,
    meta: req.meta,
  })
  await withProjectTx(ctx, (db) => touchLastUsed(db, found.id))
  return { ok: true, ctx, allowedOrigins: found.allowedOrigins }
}
