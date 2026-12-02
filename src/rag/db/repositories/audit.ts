import { actorOf } from '../../tenancy/context'
import type { AnyDb, ClientDb, PlatformDb, ProjectDb } from '../tx'

/** Append-only audit trail (rag_audit_logs). Details must never contain secrets, hashes or page content. */

export type AuditEntry = {
  action: string
  targetType?: string
  targetId?: string
  projectId?: string | null
  details?: Record<string, unknown>
}

export type AuditActor = { actorType: 'admin' | 'credential' | 'system' | 'anonymous' | 'client_user'; actorId: string | null }
export type AuditMeta = { requestId: string | null; ip: string | null }

export async function appendAudit(db: AnyDb, actor: AuditActor, meta: AuditMeta, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO rag_audit_logs (actor_type, actor_id, action, target_type, target_id, project_id, request_id, ip, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::inet, $9)`,
    [
      actor.actorType,
      actor.actorId,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.projectId ?? null,
      meta.requestId,
      meta.ip,
      entry.details ?? {},
    ],
  )
}

/** Audit entry written by the context that owns the transaction. */
/**
 * Old and new values of the listed fields that changed, for the audit log (Phase 8 review: field names alone don't
 * say who widened a website's scope, turned on storing answers or raised a quota). Only list fields that never hold
 * free text written by admins or clients.
 */
export function changedValues<T extends object>(before: T, after: T, fields: readonly (keyof T)[]): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {}
  for (const f of fields) {
    if (JSON.stringify(before[f]) !== JSON.stringify(after[f])) out[String(f)] = { from: before[f] ?? null, to: after[f] ?? null }
  }
  return out
}

export function audit(db: PlatformDb | ProjectDb | ClientDb, entry: AuditEntry): Promise<void> {
  const { actorType, actorId } = actorOf(db.ctx)
  const projectId = db.scope === 'project' ? db.ctx.projectId : entry.projectId
  return appendAudit(db, { actorType, actorId }, db.ctx.meta, { ...entry, projectId })
}

export type AuditRow = {
  id: string
  actorType: string
  actorId: string | null
  action: string
  targetType: string | null
  targetId: string | null
  projectId: string | null
  requestId: string | null
  ip: string | null
  details: Record<string, unknown>
  createdAt: string
}

export type AuditFilter = { projectId?: string; targetId?: string; action?: string; actorId?: string; from?: Date; to?: Date; beforeId?: string; limit: number }

export async function listAudit(db: PlatformDb, f: AuditFilter): Promise<AuditRow[]> {
  const where: string[] = []
  const values: unknown[] = []
  const add = (sql: string, v: unknown) => {
    values.push(v)
    where.push(sql.replace('?', `$${values.length}`))
  }
  if (f.projectId) add('project_id = ?', f.projectId)
  if (f.targetId) add('target_id = ?', f.targetId)
  if (f.action) add('action = ?', f.action)
  if (f.actorId) add('actor_id = ?', f.actorId)
  if (f.from) add('created_at >= ?', f.from)
  if (f.to) add('created_at < ?', f.to)
  if (f.beforeId) add('id < ?', f.beforeId)
  values.push(f.limit)
  const { rows } = await db.query<{
    id: string
    actor_type: string
    actor_id: string | null
    action: string
    target_type: string | null
    target_id: string | null
    project_id: string | null
    request_id: string | null
    ip: string | null
    details: Record<string, unknown>
    created_at: Date
  }>(
    `SELECT id::text, actor_type, actor_id, action, target_type, target_id, project_id, request_id, host(ip) AS ip, details, created_at
     FROM rag_audit_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC LIMIT $${values.length}`,
    values,
  )
  return rows.map((r) => ({
    id: r.id,
    actorType: r.actor_type,
    actorId: r.actor_id,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    projectId: r.project_id,
    requestId: r.request_id,
    ip: r.ip,
    details: r.details,
    createdAt: r.created_at.toISOString(),
  }))
}
