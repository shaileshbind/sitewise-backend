import { CURRENT_PEPPER_VERSION, hashCredential } from '../crypto/credentialHash'
import { getPepper } from '../crypto/keys'
import { audit } from '../db/repositories/audit'
import { getCredential, insertCredential, revokeCredential, setOverlapEnd, type Credential } from '../db/repositories/credentials'
import type { PlatformDb, ProjectDb } from '../db/tx'
import { ApiError } from '../http/errors'
import { generateToken, type CredentialKind } from './token'

/**
 * Credential lifecycle (section 4). The plaintext token exists only in the return value of issue/rotate: it is shown
 * to the administrator once and never stored, logged or returned again.
 */

export const SCOPES = ['search:read'] as const
export type Scope = (typeof SCOPES)[number]
export const PUBLISHABLE_SCOPES: Scope[] = ['search:read']
export const MAX_OVERLAP_HOURS = 168

export type IssueInput = {
  projectId: string
  kind: CredentialKind
  scopes?: Scope[]
  label?: string | null
  expiresAt?: Date | null
  rotatedFrom?: string | null
}

export type IssuedCredential = { credential: Credential; token: string }

function createdBy(db: PlatformDb | ProjectDb): string {
  const a = db.ctx.actor
  if (a.type === 'admin') return `admin:${a.userId}`
  if (a.type === 'client_user') return `client_user:${a.userId}`
  if (a.type === 'credential') return `credential:${a.credentialId}`
  return `system:${a.job}`
}

export async function issueCredential(db: PlatformDb | ProjectDb, input: IssueInput): Promise<IssuedCredential> {
  const scopes = input.kind === 'publishable' ? PUBLISHABLE_SCOPES : (input.scopes ?? ['search:read'])
  if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) throw new ApiError('invalid_request', 'expiresAt must be in the future')
  const { prefix, token } = generateToken(input.kind)
  const credential = await insertCredential(db, {
    projectId: input.projectId,
    kind: input.kind,
    lookupPrefix: prefix,
    hash: hashCredential(getPepper(CURRENT_PEPPER_VERSION), token),
    pepperVersion: CURRENT_PEPPER_VERSION,
    scopes: [...new Set(scopes)],
    label: input.label ?? null,
    expiresAt: input.expiresAt ?? null,
    rotatedFrom: input.rotatedFrom ?? null,
    createdBy: createdBy(db),
  })
  await audit(db, {
    action: input.rotatedFrom ? 'credential.rotate' : 'credential.create',
    targetType: 'credential',
    targetId: credential.id,
    projectId: input.projectId,
    details: { kind: credential.kind, prefix: credential.lookupPrefix, scopes: credential.scopes, rotatedFrom: input.rotatedFrom ?? null },
  })
  return { credential, token }
}

/**
 * Issues a replacement with the same kind, scopes and label. The old credential keeps working until the overlap
 * window ends (0 = immediately), so a client can deploy the new key without downtime.
 */
export async function rotateCredential(db: PlatformDb | ProjectDb, credentialId: string, overlapHours: number): Promise<IssuedCredential & { previous: Credential }> {
  if (!Number.isInteger(overlapHours) || overlapHours < 0 || overlapHours > MAX_OVERLAP_HOURS) {
    throw new ApiError('invalid_request', `overlapHours must be an integer from 0 to ${MAX_OVERLAP_HOURS}`)
  }
  const old = await getCredential(db, credentialId, { forUpdate: true })
  if (!old) throw new ApiError('not_found', 'Credential not found')
  if (old.status === 'revoked' || old.status === 'expired') throw new ApiError('conflict', 'Only an active credential can be rotated')

  const issued = await issueCredential(db, {
    projectId: old.projectId,
    kind: old.kind,
    scopes: old.scopes as Scope[],
    label: old.label,
    expiresAt: old.expiresAt ? new Date(old.expiresAt) : null,
    rotatedFrom: old.id,
  })
  if (overlapHours === 0) await revokeCredential(db, old.id)
  else await setOverlapEnd(db, old.id, new Date(Date.now() + overlapHours * 3_600_000))
  const previous = (await getCredential(db, old.id))!
  return { ...issued, previous }
}

export async function revoke(db: PlatformDb | ProjectDb, credentialId: string): Promise<Credential> {
  const existing = await getCredential(db, credentialId, { forUpdate: true })
  if (!existing) throw new ApiError('not_found', 'Credential not found')
  const revoked = await revokeCredential(db, credentialId)
  if (!revoked) throw new ApiError('conflict', 'Credential is already revoked')
  await audit(db, {
    action: 'credential.revoke',
    targetType: 'credential',
    targetId: credentialId,
    projectId: existing.projectId,
    details: { kind: existing.kind, prefix: existing.lookupPrefix },
  })
  return revoked
}
