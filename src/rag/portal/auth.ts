import { burnPasswordCheck, hashPassword, needsRehash, passwordProblem, verifyPassword } from '../crypto/password'
import { appendAudit, audit, type AuditMeta } from '../db/repositories/audit'
import {
  findLiveSession,
  findLoginByEmail,
  findOpenLink,
  insertSession,
  passwordHashOf,
  recordFailedLogin,
  recordSuccessfulLogin,
  revokeSession,
  revokeSessionsOf,
  setClientUserName,
  setPassword,
  touchSession,
  voidOpenLinks,
  type LinkKind,
} from '../db/repositories/clientUsers'
import { withClientTx, withLoginTx, type LoginDb } from '../db/tx'
import { ApiError } from '../http/errors'
import { auditAllowed, consumeRateLimit, peekRateLimit } from '../http/rateLimit'
import { createClientContext, type ClientContext, type RequestMeta } from '../tenancy/context'
import { FAILED_PER_IP, LOCK_AFTER_FAILURES, LOCK_SECONDS, LOCKED_OUT_CLIENT_STATUSES, SESSION_MAX_SECONDS } from './policy'
import { hashPortalToken, LINK_TOKEN_RE, newSessionToken, SESSION_TOKEN_RE } from './tokens'

/**
 * Sign-in for client users (ADR-066): email and password, invitation and reset links, sessions.
 *
 * - Every refusal before a correct password looks the same ("email or password is incorrect"), and takes the same
 *   time whether or not the address has a login.
 * - A login is locked for 15 minutes after 5 wrong passwords in a row; an IP is refused after 10 failed attempts in
 *   15 minutes (successes don't count, so an office behind one address isn't blocked by a colleague's typos).
 * - Only after the right password does the answer say that the client's account is suspended or being deleted.
 */

export type SessionGrant = { token: string; expiresAt: string }

const WRONG_CREDENTIALS = 'Email or password is incorrect, or the login is locked.'
const BAD_LINK = 'This link is invalid, was already used or has expired. Ask for a new one.'

type Meta = RequestMeta

const auditMeta = (meta: Meta): AuditMeta => ({ requestId: meta.requestId, ip: meta.ip })
const isLockedOut = (clientStatus: string) => (LOCKED_OUT_CLIENT_STATUSES as readonly string[]).includes(clientStatus)

async function refuseIfTooManyFailures(meta: Meta, bucket: string): Promise<void> {
  const seen = await peekRateLimit(`ip:${meta.ip ?? 'unknown'}:${bucket}`, FAILED_PER_IP.windowSeconds)
  if (seen.count >= FAILED_PER_IP.limit) {
    throw new ApiError('rate_limited', 'Too many failed attempts. Try again later.', undefined, { 'retry-after': String(seen.retryAfterSeconds) })
  }
}

const countFailure = (meta: Meta, bucket: string) => consumeRateLimit(`ip:${meta.ip ?? 'unknown'}:${bucket}`, FAILED_PER_IP.limit, FAILED_PER_IP.windowSeconds)

async function openSession(db: LoginDb, userId: string, clientId: string): Promise<SessionGrant> {
  const token = newSessionToken()
  const expiresAt = new Date(Date.now() + SESSION_MAX_SECONDS * 1000)
  await insertSession(db, { userId, clientId, tokenHash: hashPortalToken(token), expiresAt })
  return { token, expiresAt: expiresAt.toISOString() }
}

export async function login(input: { email: string; password: string }, meta: Meta): Promise<SessionGrant> {
  await refuseIfTooManyFailures(meta, 'portal.login.failed')
  const email = input.email.trim().toLowerCase()
  const outcome = await withLoginTx(async (db) => {
    const user = await findLoginByEmail(db, email)
    if (!user || user.status !== 'active' || !user.passwordHash || (user.lockedUntil && user.lockedUntil > new Date())) {
      await burnPasswordCheck(input.password)
      return { ok: false as const }
    }
    if (!(await verifyPassword(input.password, user.passwordHash))) {
      const locked = await recordFailedLogin(db, user.id, LOCK_AFTER_FAILURES, LOCK_SECONDS)
      if (locked && (await auditAllowed(`client_user:${user.id}`))) {
        await appendAudit(db, { actorType: 'anonymous', actorId: null }, auditMeta(meta), {
          action: 'client_user.locked',
          targetType: 'client_user',
          targetId: user.id,
          details: { clientId: user.clientId, minutes: LOCK_SECONDS / 60 },
        })
      }
      return { ok: false as const }
    }
    if (isLockedOut(user.clientStatus)) return { ok: true as const, inactive: true as const }
    await recordSuccessfulLogin(db, user.id, needsRehash(user.passwordHash) ? await hashPassword(input.password) : null)
    const grant = await openSession(db, user.id, user.clientId)
    await appendAudit(db, { actorType: 'client_user', actorId: user.id }, auditMeta(meta), {
      action: 'client_user.login',
      targetType: 'client_user',
      targetId: user.id,
      details: { clientId: user.clientId },
    })
    return { ok: true as const, grant }
  })
  if (!outcome.ok) {
    await countFailure(meta, 'portal.login.failed')
    throw new ApiError('unauthorized', WRONG_CREDENTIALS)
  }
  if ('inactive' in outcome) throw new ApiError('client_inactive', 'This account is not active. Contact your platform administrator.')
  return outcome.grant
}

/** The signed-in client user for a session token, or 401. Refreshes the idle timer at most once a minute. */
export async function authenticateSession(token: string, meta: Meta): Promise<ClientContext> {
  if (!SESSION_TOKEN_RE.test(token)) throw new ApiError('unauthorized', 'Authentication required')
  const session = await withLoginTx(async (db) => {
    const s = await findLiveSession(db, hashPortalToken(token))
    if (s) await touchSession(db, s.sessionId)
    return s
  })
  if (!session) throw new ApiError('unauthorized', 'Authentication required')
  return createClientContext({
    clientId: session.clientId,
    actor: { type: 'client_user', userId: session.userId, clientId: session.clientId, email: session.email, role: session.role },
    sessionId: session.sessionId,
    meta,
  })
}

export async function logout(ctx: ClientContext): Promise<void> {
  await withClientTx(ctx, (db) => revokeSession(db, ctx.sessionId))
}

/** What a link is for, so the page can say "Set a password for …" before anything is submitted. */
export async function describeLink(token: string, meta: Meta): Promise<{ kind: LinkKind; email: string; name: string | null; clientName: string; expiresAt: string }> {
  await refuseIfTooManyFailures(meta, 'portal.link.failed')
  const link = LINK_TOKEN_RE.test(token) ? await withLoginTx((db) => findOpenLink(db, hashPortalToken(token))) : null
  if (!link || !linkUsable(link.kind, link.userStatus) || isLockedOut(link.clientStatus)) {
    await countFailure(meta, 'portal.link.failed')
    throw new ApiError('not_found', BAD_LINK)
  }
  return { kind: link.kind, email: link.email, name: link.name, clientName: link.clientName, expiresAt: link.expiresAt.toISOString() }
}

/** An invitation is for a login that hasn't set a password yet; a reset for one that is active. */
const linkUsable = (kind: LinkKind, status: string) => (kind === 'invite' ? status === 'invited' : status === 'active')

/**
 * Sets the password from an invitation (the login becomes active) or a reset link (every other session ends), uses
 * up the link and signs the person in.
 */
export async function useLink(input: { token: string; password: string; name?: string }, meta: Meta): Promise<SessionGrant> {
  await refuseIfTooManyFailures(meta, 'portal.link.failed')
  const tokenHash = LINK_TOKEN_RE.test(input.token) ? hashPortalToken(input.token) : null
  const result = await withLoginTx(async (db) => {
    const link = tokenHash ? await findOpenLink(db, tokenHash, { forUpdate: true }) : null
    if (!link || !linkUsable(link.kind, link.userStatus)) return { bad: true as const }
    if (isLockedOut(link.clientStatus)) throw new ApiError('client_inactive', 'This account is not active. Contact your platform administrator.')
    const problem = passwordProblem(input.password, link.email)
    if (problem) throw new ApiError('invalid_request', problem, [{ path: 'password', message: problem }])

    await setPassword(db, link.userId, await hashPassword(input.password), { activate: link.kind === 'invite' })
    if (input.name) await setClientUserName(db, link.userId, input.name)
    // Uses up this link and any older one, and (for a reset) ends every session someone else may hold.
    await voidOpenLinks(db, link.userId)
    const ended = link.kind === 'reset' ? await revokeSessionsOf(db, link.userId) : 0
    const grant = await openSession(db, link.userId, link.clientId)
    await appendAudit(db, { actorType: 'client_user', actorId: link.userId }, auditMeta(meta), {
      action: link.kind === 'invite' ? 'client_user.invite_accepted' : 'client_user.password_reset',
      targetType: 'client_user',
      targetId: link.userId,
      details: { clientId: link.clientId, ...(link.kind === 'reset' ? { sessionsEnded: ended } : {}) },
    })
    return { bad: false as const, grant }
  })
  if (result.bad) {
    await countFailure(meta, 'portal.link.failed')
    throw new ApiError('not_found', BAD_LINK)
  }
  return result.grant
}

/** Changes the signed-in user's password; every other session of theirs ends. */
export async function changePassword(ctx: ClientContext, input: { currentPassword: string; newPassword: string }): Promise<{ sessionsEnded: number }> {
  // A stolen session must not become a way to guess the password: 5 wrong current passwords per 15 minutes.
  const bucket = `client_user:${ctx.actor.userId}:password.failed`
  const seen = await peekRateLimit(bucket, LOCK_SECONDS)
  if (seen.count >= LOCK_AFTER_FAILURES) throw new ApiError('rate_limited', 'Too many wrong passwords. Try again later.', undefined, { 'retry-after': String(seen.retryAfterSeconds) })
  const problem = passwordProblem(input.newPassword, ctx.actor.email)
  if (problem) throw new ApiError('invalid_request', problem, [{ path: 'newPassword', message: problem }])

  const outcome = await withClientTx(ctx, async (db) => {
    const current = await passwordHashOf(db, ctx.actor.userId)
    if (!current || !(await verifyPassword(input.currentPassword, current))) return null
    await setPassword(db, ctx.actor.userId, await hashPassword(input.newPassword))
    const sessionsEnded = await revokeSessionsOf(db, ctx.actor.userId, ctx.sessionId)
    await voidOpenLinks(db, ctx.actor.userId)
    await audit(db, { action: 'client_user.password_changed', targetType: 'client_user', targetId: ctx.actor.userId, details: { clientId: ctx.clientId, sessionsEnded } })
    return { sessionsEnded }
  })
  if (!outcome) {
    await consumeRateLimit(bucket, LOCK_AFTER_FAILURES, LOCK_SECONDS)
    throw new ApiError('invalid_request', 'The current password is incorrect.', [{ path: 'currentPassword', message: 'is incorrect' }])
  }
  return outcome
}

/** Ends every session of the signed-in user except this one. */
export async function endOtherSessions(ctx: ClientContext): Promise<{ sessionsEnded: number }> {
  return withClientTx(ctx, async (db) => {
    const sessionsEnded = await revokeSessionsOf(db, ctx.actor.userId, ctx.sessionId)
    await audit(db, { action: 'client_user.sessions_ended', targetType: 'client_user', targetId: ctx.actor.userId, details: { clientId: ctx.clientId, sessionsEnded } })
    return { sessionsEnded }
  })
}
