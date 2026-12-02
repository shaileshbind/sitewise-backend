import type { CredentialKind } from '../../credentials/token'
import type { AuthDb, PlatformDb, ProjectDb } from '../tx'

/** rag_credentials. Hashes never leave this module except to the verifier in tenancy/resolveCredential. */

export type CredentialStatus = 'active' | 'expiring' | 'expired' | 'revoked'

export type Credential = {
  id: string
  projectId: string
  kind: CredentialKind
  lookupPrefix: string
  scopes: string[]
  label: string | null
  expiresAt: string | null
  lastUsedAt: string | null
  revokedAt: string | null
  rotatedFrom: string | null
  overlapUntil: string | null
  createdBy: string
  createdAt: string
  status: CredentialStatus
}

type CredentialRow = {
  id: string
  project_id: string
  kind: CredentialKind
  lookup_prefix: string
  scopes: string[]
  label: string | null
  expires_at: Date | null
  last_used_at: Date | null
  revoked_at: Date | null
  rotated_from: string | null
  overlap_until: Date | null
  created_by: string
  created_at: Date
}

const COLUMNS = `id::text, project_id, kind, lookup_prefix, scopes, label, expires_at, last_used_at, revoked_at,
  rotated_from::text, overlap_until, created_by, created_at`

export function credentialStatus(r: { revokedAt: Date | null; expiresAt: Date | null; overlapUntil: Date | null }, now = new Date()): CredentialStatus {
  if (r.revokedAt) return 'revoked'
  if (r.expiresAt && r.expiresAt <= now) return 'expired'
  if (r.overlapUntil) return r.overlapUntil <= now ? 'expired' : 'expiring'
  return 'active'
}

function toCredential(r: CredentialRow): Credential {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    lookupPrefix: r.lookup_prefix,
    scopes: r.scopes,
    label: r.label,
    expiresAt: r.expires_at?.toISOString() ?? null,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    revokedAt: r.revoked_at?.toISOString() ?? null,
    rotatedFrom: r.rotated_from,
    overlapUntil: r.overlap_until?.toISOString() ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    status: credentialStatus({ revokedAt: r.revoked_at, expiresAt: r.expires_at, overlapUntil: r.overlap_until }),
  }
}

export type NewCredential = {
  projectId: string
  kind: CredentialKind
  lookupPrefix: string
  hash: Buffer
  pepperVersion: number
  scopes: string[]
  label: string | null
  expiresAt: Date | null
  rotatedFrom: string | null
  createdBy: string
}

export async function insertCredential(db: PlatformDb | ProjectDb, c: NewCredential): Promise<Credential> {
  const { rows } = await db.query<CredentialRow>(
    `INSERT INTO rag_credentials (project_id, kind, lookup_prefix, credential_hash, pepper_version, scopes, label, expires_at, rotated_from, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${COLUMNS}`,
    [c.projectId, c.kind, c.lookupPrefix, c.hash, c.pepperVersion, c.scopes, c.label, c.expiresAt, c.rotatedFrom, c.createdBy],
  )
  return toCredential(rows[0]!)
}

export async function listCredentials(db: PlatformDb | ProjectDb, projectId: string): Promise<Credential[]> {
  const { rows } = await db.query<CredentialRow>(
    `SELECT ${COLUMNS} FROM rag_credentials WHERE project_id = $1 ORDER BY created_at DESC, id DESC`,
    [projectId],
  )
  return rows.map(toCredential)
}

export async function getCredential(db: PlatformDb | ProjectDb, id: string, opts: { forUpdate?: boolean } = {}): Promise<Credential | null> {
  const { rows } = await db.query<CredentialRow>(
    `SELECT ${COLUMNS} FROM rag_credentials WHERE id = $1 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [id],
  )
  return rows[0] ? toCredential(rows[0]) : null
}

export async function revokeCredential(db: PlatformDb | ProjectDb, id: string): Promise<Credential | null> {
  const { rows } = await db.query<CredentialRow>(
    `UPDATE rag_credentials SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING ${COLUMNS}`,
    [id],
  )
  return rows[0] ? toCredential(rows[0]) : null
}

/** Ends a rotated credential's life at `until` (overlap window). Never extends an earlier end. */
export async function setOverlapEnd(db: PlatformDb | ProjectDb, id: string, until: Date): Promise<void> {
  await db.query(
    `UPDATE rag_credentials SET overlap_until = least(coalesce(overlap_until, $2), $2) WHERE id = $1 AND revoked_at IS NULL`,
    [id, until],
  )
}

export type CredentialForAuth = {
  id: string
  projectId: string
  kind: CredentialKind
  hash: Buffer
  pepperVersion: number
  scopes: string[]
  expiresAt: Date | null
  revokedAt: Date | null
  overlapUntil: Date | null
  websiteStatus: string
  websiteDeleted: boolean
  clientId: string
  clientStatus: string
  allowedOrigins: string[]
}

/** Pre-authentication lookup by the non-secret prefix (scope 'auth'). */
export function findCredentialForAuth(db: AuthDb, prefix: string): Promise<CredentialForAuth | null> {
  return lookupForAuth(db, 'c.lookup_prefix = $1', prefix)
}

/** Pre-authentication lookup of an access token's parent key by its ID (scope 'auth'). */
export function findCredentialForAuthById(db: AuthDb, id: string): Promise<CredentialForAuth | null> {
  return lookupForAuth(db, 'c.id = $1', id)
}

async function lookupForAuth(db: AuthDb, where: string, value: string): Promise<CredentialForAuth | null> {
  const { rows } = await db.query<{
    id: string
    project_id: string
    kind: CredentialKind
    credential_hash: Buffer
    pepper_version: number
    scopes: string[]
    expires_at: Date | null
    revoked_at: Date | null
    overlap_until: Date | null
    status: string
    deleted_at: Date | null
    client_id: string
    client_status: string
    allowed_origins: string[]
  }>(
    `SELECT c.id::text, c.project_id, c.kind, c.credential_hash, c.pepper_version, c.scopes, c.expires_at, c.revoked_at,
            c.overlap_until, k.status, k.deleted_at, k.client_id, cl.status AS client_status, k.allowed_origins
     FROM rag_credentials c JOIN rag_websites k ON k.project_id = c.project_id JOIN rag_clients cl ON cl.client_id = k.client_id
     WHERE ${where}`,
    [value],
  )
  const r = rows[0]
  if (!r) return null
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    hash: r.credential_hash,
    pepperVersion: r.pepper_version,
    scopes: r.scopes,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    overlapUntil: r.overlap_until,
    websiteStatus: r.status,
    websiteDeleted: r.deleted_at !== null,
    clientId: r.client_id,
    clientStatus: r.client_status,
    allowedOrigins: r.allowed_origins,
  }
}

/** Throttled to one write per minute per credential, so busy keys don't turn every search into a row update. */
export async function touchLastUsed(db: ProjectDb, credentialId: string): Promise<void> {
  await db.query(
    `UPDATE rag_credentials SET last_used_at = now()
     WHERE project_id = $1 AND id = $2 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [db.ctx.projectId, credentialId],
  )
}

/** Credentials of the authenticated project (client-facing; no hashes). */
export async function listOwnCredentials(db: ProjectDb): Promise<Credential[]> {
  const { rows } = await db.query<CredentialRow>(`SELECT ${COLUMNS} FROM rag_credentials WHERE project_id = $1 ORDER BY id`, [db.ctx.projectId])
  return rows.map(toCredential)
}
