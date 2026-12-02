import { LOCKED_OUT_CLIENT_STATUSES, SESSION_IDLE_SECONDS, SESSION_TOUCH_SECONDS } from '../../portal/policy'
import type { ClientDb, LoginDb, PlatformDb } from '../tx'

/**
 * Client logins, sessions and one-time links (ADR-066). Platform scope sees every client's rows; client scope only
 * its own (row-level security on client_id); login scope only what sign-in and links need. Password hashes and
 * token hashes never leave this module except to the code that checks them.
 */

export type ClientUserRole = 'owner' | 'member'
export type ClientUserStatus = 'invited' | 'active' | 'disabled'
export type LinkKind = 'invite' | 'reset'

export type ClientUser = {
  id: string
  clientId: string
  email: string
  name: string | null
  role: ClientUserRole
  status: ClientUserStatus
  lastLoginAt: string | null
  createdAt: string
  /** The newest unused, unexpired invitation or reset link, if any. */
  openLink: { kind: LinkKind; expiresAt: string } | null
  activeSessions: number
}

type UserRow = {
  id: string
  client_id: string
  email: string
  name: string | null
  role: ClientUserRole
  status: ClientUserStatus
  last_login_at: Date | null
  created_at: Date
  open_link: { kind: LinkKind; expiresAt: string } | null
  active_sessions: number
}

const LIVE_SESSION = `s.revoked_at IS NULL AND s.expires_at > now() AND s.last_seen_at > now() - interval '${SESSION_IDLE_SECONDS} seconds'`
const LOCKED_OUT = LOCKED_OUT_CLIENT_STATUSES.map((s) => `'${s}'`).join(', ')

const USER_COLUMNS = `u.id, u.client_id, u.email, u.name, u.role, u.status, u.last_login_at, u.created_at,
  (SELECT json_build_object('kind', l.kind, 'expiresAt', l.expires_at) FROM rag_client_user_links l
     WHERE l.user_id = u.id AND l.used_at IS NULL AND l.expires_at > now() ORDER BY l.created_at DESC LIMIT 1) AS open_link,
  (SELECT count(*)::int FROM rag_client_sessions s WHERE s.user_id = u.id AND ${LIVE_SESSION}) AS active_sessions`

const toUser = (r: UserRow): ClientUser => ({
  id: r.id,
  clientId: r.client_id,
  email: r.email,
  name: r.name,
  role: r.role,
  status: r.status,
  lastLoginAt: r.last_login_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  openLink: r.open_link ? { kind: r.open_link.kind, expiresAt: new Date(r.open_link.expiresAt).toISOString() } : null,
  activeSessions: r.active_sessions,
})

type TeamDb = PlatformDb | ClientDb

// --- team (platform admins, and a client's owners in client scope) -------------------------------------------------

export async function listClientUsers(db: TeamDb, clientId: string): Promise<ClientUser[]> {
  const { rows } = await db.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM rag_client_users u WHERE u.client_id = $1 ORDER BY (u.role = 'owner') DESC, u.created_at, u.id`,
    [clientId],
  )
  return rows.map(toUser)
}

export async function getClientUser(db: TeamDb, userId: string, opts: { forUpdate?: boolean } = {}): Promise<ClientUser | null> {
  const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM rag_client_users u WHERE u.id = $1 ${opts.forUpdate ? 'FOR UPDATE OF u' : ''}`, [userId])
  return rows[0] ? toUser(rows[0]) : null
}

export async function countClientUsers(db: TeamDb, clientId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_client_users WHERE client_id = $1`, [clientId])
  return rows[0]!.n
}

/** Null when the email address already has a login (with any client). */
export async function insertClientUser(
  db: TeamDb,
  u: { clientId: string; email: string; name: string | null; role: ClientUserRole; createdBy: string },
): Promise<ClientUser | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO rag_client_users (client_id, email, name, role, created_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (email) DO NOTHING RETURNING id`,
    [u.clientId, u.email, u.name, u.role, u.createdBy],
  )
  return rows[0] ? getClientUser(db, rows[0].id) : null
}

export async function setClientUserRole(db: TeamDb, userId: string, role: ClientUserRole): Promise<void> {
  await db.query(`UPDATE rag_client_users SET role = $2, updated_at = now() WHERE id = $1`, [userId, role])
}

/** Enabling returns a login to `active`, or to `invited` if it never set a password. */
export async function setClientUserEnabled(db: TeamDb, userId: string, enabled: boolean): Promise<void> {
  await db.query(
    `UPDATE rag_client_users
     SET status = CASE WHEN NOT $2 THEN 'disabled' WHEN password_hash IS NULL THEN 'invited' ELSE 'active' END,
         failed_logins = CASE WHEN $2 THEN 0 ELSE failed_logins END, locked_until = CASE WHEN $2 THEN NULL ELSE locked_until END,
         updated_at = now()
     WHERE id = $1`,
    [userId, enabled],
  )
}

/** Sessions and links go with the login (foreign keys cascade). */
export async function deleteClientUser(db: TeamDb, userId: string): Promise<boolean> {
  const r = await db.query(`DELETE FROM rag_client_users WHERE id = $1`, [userId])
  return (r.rowCount ?? 0) > 0
}

export async function insertLink(
  db: TeamDb,
  l: { userId: string; clientId: string; kind: LinkKind; tokenHash: Buffer; expiresAt: Date; createdBy: string },
): Promise<void> {
  await db.query(
    `INSERT INTO rag_client_user_links (user_id, client_id, kind, token_hash, expires_at, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [l.userId, l.clientId, l.kind, l.tokenHash, l.expiresAt, l.createdBy],
  )
}

/** Marks every unused link of the login as used, so only the newest one (if any) works. */
export async function voidOpenLinks(db: TeamDb | LoginDb, userId: string): Promise<number> {
  const r = await db.query(`UPDATE rag_client_user_links SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId])
  return r.rowCount ?? 0
}

export async function revokeSessionsOf(db: TeamDb | LoginDb, userId: string, exceptSessionId?: string): Promise<number> {
  const r = await db.query(
    `UPDATE rag_client_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
  )
  return r.rowCount ?? 0
}

export async function revokeSession(db: ClientDb | LoginDb, sessionId: string): Promise<void> {
  await db.query(`UPDATE rag_client_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [sessionId])
}

export async function passwordHashOf(db: ClientDb, userId: string): Promise<string | null> {
  const { rows } = await db.query<{ password_hash: string | null }>(`SELECT password_hash FROM rag_client_users WHERE id = $1 FOR UPDATE`, [userId])
  return rows[0]?.password_hash ?? null
}

export async function setPassword(db: ClientDb | LoginDb, userId: string, hash: string, opts: { activate?: boolean } = {}): Promise<void> {
  await db.query(
    `UPDATE rag_client_users
     SET password_hash = $2, password_changed_at = now(), failed_logins = 0, locked_until = NULL,
         status = CASE WHEN $3 THEN 'active' ELSE status END, updated_at = now()
     WHERE id = $1`,
    [userId, hash, opts.activate ?? false],
  )
}

// --- sign-in (login scope) -----------------------------------------------------------------------------------------

export type LoginRow = {
  id: string
  clientId: string
  email: string
  role: ClientUserRole
  status: ClientUserStatus
  passwordHash: string | null
  lockedUntil: Date | null
  clientStatus: string
}

/** Locks the row, so concurrent wrong passwords are counted one after another. */
export async function findLoginByEmail(db: LoginDb, email: string): Promise<LoginRow | null> {
  const { rows } = await db.query<{
    id: string
    client_id: string
    email: string
    role: ClientUserRole
    status: ClientUserStatus
    password_hash: string | null
    locked_until: Date | null
    client_status: string
  }>(
    `SELECT u.id, u.client_id, u.email, u.role, u.status, u.password_hash, u.locked_until, c.status AS client_status
     FROM rag_client_users u JOIN rag_clients c ON c.client_id = u.client_id
     WHERE u.email = $1 FOR UPDATE OF u`,
    [email],
  )
  const r = rows[0]
  return r
    ? { id: r.id, clientId: r.client_id, email: r.email, role: r.role, status: r.status, passwordHash: r.password_hash, lockedUntil: r.locked_until, clientStatus: r.client_status }
    : null
}

/** Counts a wrong password; returns true when this one locked the login. */
export async function recordFailedLogin(db: LoginDb, userId: string, lockAfter: number, lockSeconds: number): Promise<boolean> {
  const { rows } = await db.query<{ locked: boolean }>(
    `UPDATE rag_client_users
     SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
         locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(secs => $3) ELSE locked_until END
     WHERE id = $1
     RETURNING locked_until IS NOT NULL AND locked_until > now() AS locked`,
    [userId, lockAfter, lockSeconds],
  )
  return rows[0]?.locked ?? false
}

export async function recordSuccessfulLogin(db: LoginDb, userId: string, newHash: string | null): Promise<void> {
  await db.query(
    `UPDATE rag_client_users SET failed_logins = 0, locked_until = NULL, last_login_at = now(), password_hash = coalesce($2, password_hash) WHERE id = $1`,
    [userId, newHash],
  )
}

export async function insertSession(db: LoginDb, s: { userId: string; clientId: string; tokenHash: Buffer; expiresAt: Date }): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO rag_client_sessions (user_id, client_id, token_hash, expires_at) VALUES ($1, $2, $3, $4) RETURNING id`,
    [s.userId, s.clientId, s.tokenHash, s.expiresAt],
  )
  return rows[0]!.id
}

export type LiveSession = { sessionId: string; userId: string; clientId: string; email: string; role: ClientUserRole; expiresAt: Date }

/** A session that is unrevoked, within both expiries, of an active login whose client may sign in. */
export async function findLiveSession(db: LoginDb, tokenHash: Buffer): Promise<LiveSession | null> {
  const { rows } = await db.query<{ id: string; user_id: string; client_id: string; email: string; role: ClientUserRole; expires_at: Date }>(
    `SELECT s.id, s.user_id, s.client_id, u.email, u.role, s.expires_at
     FROM rag_client_sessions s
     JOIN rag_client_users u ON u.id = s.user_id AND u.client_id = s.client_id
     JOIN rag_clients c ON c.client_id = s.client_id
     WHERE s.token_hash = $1 AND ${LIVE_SESSION} AND u.status = 'active' AND c.status NOT IN (${LOCKED_OUT})`,
    [tokenHash],
  )
  const r = rows[0]
  return r ? { sessionId: r.id, userId: r.user_id, clientId: r.client_id, email: r.email, role: r.role, expiresAt: r.expires_at } : null
}

export async function touchSession(db: LoginDb, sessionId: string): Promise<void> {
  await db.query(`UPDATE rag_client_sessions SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '${SESSION_TOUCH_SECONDS} seconds'`, [sessionId])
}

export type OpenLink = {
  linkId: string
  kind: LinkKind
  userId: string
  clientId: string
  email: string
  name: string | null
  userStatus: ClientUserStatus
  clientName: string
  clientStatus: string
  expiresAt: Date
}

export async function findOpenLink(db: LoginDb, tokenHash: Buffer, opts: { forUpdate?: boolean } = {}): Promise<OpenLink | null> {
  const { rows } = await db.query<{
    id: string
    kind: LinkKind
    user_id: string
    client_id: string
    email: string
    name: string | null
    status: ClientUserStatus
    client_name: string
    client_status: string
    expires_at: Date
  }>(
    `SELECT l.id::text, l.kind, l.user_id, l.client_id, u.email, u.name, u.status, c.name AS client_name, c.status AS client_status, l.expires_at
     FROM rag_client_user_links l
     JOIN rag_client_users u ON u.id = l.user_id AND u.client_id = l.client_id
     JOIN rag_clients c ON c.client_id = l.client_id
     WHERE l.token_hash = $1 AND l.used_at IS NULL AND l.expires_at > now()
     ${opts.forUpdate ? 'FOR UPDATE OF l, u' : ''}`,
    [tokenHash],
  )
  const r = rows[0]
  return r
    ? {
        linkId: r.id,
        kind: r.kind,
        userId: r.user_id,
        clientId: r.client_id,
        email: r.email,
        name: r.name,
        userStatus: r.status,
        clientName: r.client_name,
        clientStatus: r.client_status,
        expiresAt: r.expires_at,
      }
    : null
}

export async function setClientUserName(db: LoginDb | ClientDb, userId: string, name: string): Promise<void> {
  await db.query(`UPDATE rag_client_users SET name = $2, updated_at = now() WHERE id = $1`, [userId, name])
}

// --- maintenance (platform scope) ----------------------------------------------------------------------------------

/** Drops sessions and links that can no longer be used, a day after they ended. */
export async function pruneClientLogins(db: PlatformDb): Promise<{ sessions: number; links: number }> {
  const s = await db.query(
    `DELETE FROM rag_client_sessions
     WHERE coalesce(revoked_at, least(expires_at, last_seen_at + interval '${SESSION_IDLE_SECONDS} seconds')) < now() - interval '1 day'`,
  )
  const l = await db.query(`DELETE FROM rag_client_user_links WHERE coalesce(used_at, expires_at) < now() - interval '1 day'`)
  return { sessions: s.rowCount ?? 0, links: l.rowCount ?? 0 }
}
