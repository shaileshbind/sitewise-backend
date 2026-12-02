import { audit } from '../db/repositories/audit'
import { getClient } from '../db/repositories/clients'
import {
  countClientUsers,
  deleteClientUser,
  getClientUser,
  insertClientUser,
  insertLink,
  listClientUsers,
  revokeSessionsOf,
  setClientUserEnabled,
  setClientUserRole,
  voidOpenLinks,
  type ClientUser,
  type ClientUserRole,
  type LinkKind,
} from '../db/repositories/clientUsers'
import type { ClientDb, PlatformDb } from '../db/tx'
import { ApiError } from '../http/errors'
import { INVITE_LINK_SECONDS, MAX_USERS_PER_CLIENT, RESET_LINK_SECONDS } from './policy'
import { hashPortalToken, newLinkToken } from './tokens'

/**
 * A client's logins, managed by platform administrators (platform scope) or by the client's own owners (client
 * scope, where row-level security already limits every statement to that client). Links are returned once, to the
 * person who asked for them, to pass on themselves; only their hash is stored.
 *
 * Owners can't change, disable or remove their own login, so a client always keeps the owner who is acting, and no
 * one locks themselves out by accident. Administrators have no such limit.
 */

type TeamDb = PlatformDb | ClientDb

export type IssuedLink = { token: string; kind: LinkKind; expiresAt: string }

function requireOwner(db: TeamDb): void {
  if (db.scope === 'client' && db.ctx.actor.role !== 'owner') throw new ApiError('forbidden', 'Only owners can manage the team')
}

function actorLabel(db: TeamDb): string {
  const a = db.ctx.actor
  if (a.type === 'client_user') return `client_user:${a.userId}`
  return a.type === 'admin' ? `admin:${a.userId}` : `system:${a.job}`
}

async function loadUser(db: TeamDb, userId: string): Promise<ClientUser> {
  const user = await getClientUser(db, userId, { forUpdate: true })
  if (!user) throw new ApiError('not_found', 'Login not found')
  if (db.scope === 'client' && user.id === db.ctx.actor.userId) {
    throw new ApiError('conflict', 'You can’t change your own login here. Ask another owner or the platform administrator.')
  }
  return user
}

async function newLink(db: TeamDb, user: ClientUser, kind: LinkKind): Promise<IssuedLink> {
  await voidOpenLinks(db, user.id)
  const token = newLinkToken()
  const expiresAt = new Date(Date.now() + (kind === 'invite' ? INVITE_LINK_SECONDS : RESET_LINK_SECONDS) * 1000)
  await insertLink(db, { userId: user.id, clientId: user.clientId, kind, tokenHash: hashPortalToken(token), expiresAt, createdBy: actorLabel(db) })
  return { token, kind, expiresAt: expiresAt.toISOString() }
}

const auditUser = (db: TeamDb, action: string, user: ClientUser, details: Record<string, unknown> = {}) =>
  audit(db, { action: `client_user.${action}`, targetType: 'client_user', targetId: user.id, details: { clientId: user.clientId, ...details } })

export async function listTeam(db: TeamDb, clientId: string): Promise<ClientUser[]> {
  return listClientUsers(db, clientId)
}

export async function inviteClientUser(
  db: TeamDb,
  clientId: string,
  input: { email: string; name?: string | null; role: ClientUserRole },
): Promise<{ user: ClientUser; link: IssuedLink }> {
  requireOwner(db)
  // Serialises invitations per client, so concurrent ones can't pass the login limit (client scope can't lock the
  // client row itself: it may only read it).
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`rag_client_users:${clientId}`])
  const client = await getClient(db, clientId)
  if (!client) throw new ApiError('not_found', 'Client not found')
  if (client.status === 'pending_deletion') throw new ApiError('conflict', 'The client is scheduled for deletion')
  if ((await countClientUsers(db, clientId)) >= MAX_USERS_PER_CLIENT) throw new ApiError('conflict', `A client can have at most ${MAX_USERS_PER_CLIENT} logins`)
  const user = await insertClientUser(db, {
    clientId,
    email: input.email.trim().toLowerCase(),
    name: input.name?.trim() || null,
    role: input.role,
    createdBy: actorLabel(db),
  })
  if (!user) throw new ApiError('conflict', 'This email address already has a login')
  const link = await newLink(db, user, 'invite')
  await auditUser(db, 'invite', user, { role: user.role })
  return { user: (await getClientUser(db, user.id))!, link }
}

/** A new invitation (not yet accepted) or password-reset link (active login); older links stop working. */
export async function issueClientUserLink(db: TeamDb, userId: string): Promise<{ user: ClientUser; link: IssuedLink }> {
  requireOwner(db)
  const user = await loadUser(db, userId)
  if (user.status === 'disabled') throw new ApiError('conflict', 'Enable the login first')
  const link = await newLink(db, user, user.status === 'invited' ? 'invite' : 'reset')
  await auditUser(db, 'link', user, { kind: link.kind })
  return { user: (await getClientUser(db, user.id))!, link }
}

export async function changeClientUserRole(db: TeamDb, userId: string, role: ClientUserRole): Promise<ClientUser> {
  requireOwner(db)
  const user = await loadUser(db, userId)
  if (user.role !== role) {
    await setClientUserRole(db, userId, role)
    await auditUser(db, 'role', user, { from: user.role, to: role })
  }
  return (await getClientUser(db, userId))!
}

/** Disabling ends the login's sessions and voids its links at once. */
export async function setClientUserEnabledAs(db: TeamDb, userId: string, enabled: boolean): Promise<ClientUser> {
  requireOwner(db)
  const user = await loadUser(db, userId)
  await setClientUserEnabled(db, userId, enabled)
  const ended = enabled ? 0 : await revokeSessionsOf(db, userId)
  if (!enabled) await voidOpenLinks(db, userId)
  await auditUser(db, enabled ? 'enable' : 'disable', user, enabled ? {} : { sessionsEnded: ended })
  return (await getClientUser(db, userId))!
}

export async function removeClientUser(db: TeamDb, userId: string): Promise<void> {
  requireOwner(db)
  const user = await loadUser(db, userId)
  await deleteClientUser(db, userId)
  await auditUser(db, 'remove', user, { role: user.role })
}

export async function endClientUserSessions(db: TeamDb, userId: string): Promise<{ sessionsEnded: number }> {
  requireOwner(db)
  const user = await loadUser(db, userId)
  const sessionsEnded = await revokeSessionsOf(db, userId)
  await auditUser(db, 'sessions_ended', user, { sessionsEnded })
  return { sessionsEnded }
}
