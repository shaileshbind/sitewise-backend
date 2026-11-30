import type { CoveringRecord, VerificationMethod, VerificationStatus } from '../../verification/coverage'
import type { PlatformDb, ProjectDb } from '../tx'

/** rag_domain_verifications: ownership proofs per website and host (PLAN_V2 §4.3, §9). */

export type Verification = CoveringRecord & {
  id: string
  projectId: string
  token: string
  status: VerificationStatus
  overrideReason: string | null
  createdBy: string
  checkRequestedAt: string | null
  verifiedAt: string | null
  lastCheckedAt: string | null
  consecutiveFailures: number
  lastError: string | null
  revokedAt: string | null
  createdAt: string
}

type Row = {
  id: string
  project_id: string
  host: string
  method: VerificationMethod
  token: string
  status: VerificationStatus
  covers_subdomains: boolean
  matched_record: string | null
  override_reason: string | null
  created_by: string
  check_requested_at: Date | null
  verified_at: Date | null
  last_checked_at: Date | null
  consecutive_failures: number
  last_error: string | null
  revoked_at: Date | null
  created_at: Date
}

const COLUMNS = `id::text, project_id, host, method, token, status, covers_subdomains, matched_record, override_reason, created_by,
  check_requested_at, verified_at, last_checked_at, consecutive_failures, last_error, revoked_at, created_at`

const iso = (d: Date | null) => d?.toISOString() ?? null

function toVerification(r: Row): Verification {
  return {
    id: r.id,
    projectId: r.project_id,
    host: r.host,
    method: r.method,
    token: r.token,
    status: r.status,
    coversSubdomains: r.covers_subdomains,
    matchedRecord: r.matched_record,
    overrideReason: r.override_reason,
    createdBy: r.created_by,
    checkRequestedAt: iso(r.check_requested_at),
    verifiedAt: iso(r.verified_at),
    lastCheckedAt: iso(r.last_checked_at),
    consecutiveFailures: r.consecutive_failures,
    lastError: r.last_error,
    revokedAt: iso(r.revoked_at),
    createdAt: r.created_at.toISOString(),
  }
}

/** Every record of a website, live ones first, newest first. */
export async function listVerifications(db: PlatformDb | ProjectDb, projectId: string): Promise<Verification[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM rag_domain_verifications WHERE project_id = $1 ORDER BY (status = 'revoked'), created_at DESC, id DESC LIMIT 100`,
    [projectId],
  )
  return rows.map(toVerification)
}

export async function getVerification(db: PlatformDb | ProjectDb, projectId: string, id: string, opts: { forUpdate?: boolean } = {}): Promise<Verification | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM rag_domain_verifications WHERE project_id = $1 AND id = $2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`, [projectId, id])
  return rows[0] ? toVerification(rows[0]) : null
}

/** A pending record for each host that has no live one. Returns the records created. */
export async function insertPendingVerifications(db: PlatformDb | ProjectDb, projectId: string, hosts: string[], tokenFor: () => string, createdBy: string): Promise<Verification[]> {
  if (hosts.length === 0) return []
  const { rows } = await db.query<Row>(
    `INSERT INTO rag_domain_verifications (project_id, host, method, token, status, created_by)
     SELECT $1, h, 'dns_txt', t, 'pending', $4 FROM unnest($2::text[], $3::text[]) AS u(h, t)
     ON CONFLICT (project_id, host) WHERE status <> 'revoked' DO NOTHING
     RETURNING ${COLUMNS}`,
    [projectId, hosts, hosts.map(() => tokenFor()), createdBy],
  )
  return rows.map(toVerification)
}

/** Replaces the live record of `host` (if any) with a verified admin override; `replaced` lists what it revoked. */
export async function insertOverride(
  db: PlatformDb,
  projectId: string,
  o: { host: string; token: string; reason: string; createdBy: string },
): Promise<Verification & { replaced: { id: string; method: string; status: string }[] }> {
  const replaced = await db.query<{ id: string; method: string; status: string }>(
    `UPDATE rag_domain_verifications v SET status = 'revoked', revoked_at = now(), check_requested_at = NULL, updated_at = now()
     FROM (SELECT id, status AS old_status FROM rag_domain_verifications WHERE project_id = $1 AND host = $2 AND status <> 'revoked' FOR UPDATE) o
     WHERE v.id = o.id
     RETURNING v.id::text, v.method, o.old_status AS status`,
    [projectId, o.host],
  )
  const { rows } = await db.query<Row>(
    `INSERT INTO rag_domain_verifications (project_id, host, method, token, status, covers_subdomains, override_reason, created_by, verified_at)
     VALUES ($1, $2, 'admin_override', $3, 'verified', true, $4, $5, now()) RETURNING ${COLUMNS}`,
    [projectId, o.host, o.token, o.reason, o.createdBy],
  )
  return { ...toVerification(rows[0]!), replaced: replaced.rows }
}

export async function revokeVerificationRow(db: PlatformDb, projectId: string, id: string): Promise<Verification | null> {
  const { rows } = await db.query<Row>(
    `UPDATE rag_domain_verifications SET status = 'revoked', revoked_at = now(), check_requested_at = NULL, updated_at = now()
     WHERE project_id = $1 AND id = $2 AND status <> 'revoked' RETURNING ${COLUMNS}`,
    [projectId, id],
  )
  return rows[0] ? toVerification(rows[0]) : null
}

/** Pending records for `hosts` are no longer needed (something else covers them): retired as revoked. */
export async function revokePendingHosts(db: PlatformDb | ProjectDb, projectId: string, hosts: string[]): Promise<number> {
  if (hosts.length === 0) return 0
  const r = await db.query(
    `UPDATE rag_domain_verifications SET status = 'revoked', revoked_at = now(), check_requested_at = NULL, updated_at = now()
     WHERE project_id = $1 AND status = 'pending' AND host = ANY($2::text[])`,
    [projectId, hosts],
  )
  return r.rowCount ?? 0
}

/** "Check now": live records that can be checked (not overrides) get queued for the worker. */
export async function requestChecks(db: PlatformDb, projectId: string, id?: string): Promise<number> {
  const r = await db.query(
    `UPDATE rag_domain_verifications SET check_requested_at = now(), updated_at = now()
     WHERE project_id = $1 AND ($2::bigint IS NULL OR id = $2) AND status IN ('pending', 'verified', 'failed') AND method <> 'admin_override'`,
    [projectId, id ?? null],
  )
  return r.rowCount ?? 0
}

/** Outbox → queue: claims requested checks of live websites. */
export async function claimVerificationChecks(db: PlatformDb, limit: number): Promise<{ projectId: string; verificationId: string }[]> {
  const { rows } = await db.query<{ project_id: string; id: string }>(
    `UPDATE rag_domain_verifications SET check_requested_at = NULL
     WHERE id IN (
       SELECT v.id FROM rag_domain_verifications v JOIN rag_websites w ON w.project_id = v.project_id
       WHERE v.check_requested_at IS NOT NULL AND v.status <> 'revoked' AND w.deleted_at IS NULL
       ORDER BY v.check_requested_at LIMIT $1 FOR UPDATE OF v SKIP LOCKED)
     RETURNING project_id, id::text`,
    [limit],
  )
  return rows.map((r) => ({ projectId: r.project_id, verificationId: r.id }))
}

/**
 * Queues the checks that are due: verified records weekly (overrides never), but daily once a re-check has failed,
 * so a domain that changed hands stops being crawled within days rather than weeks (Phase 8 review); failed records
 * daily so a fix is noticed; and new pending records hourly for their first week so the first crawl can start by itself.
 */
export async function requestDueChecks(db: PlatformDb, limit = 500): Promise<number> {
  const r = await db.query(
    `UPDATE rag_domain_verifications SET check_requested_at = now()
     WHERE id IN (
       SELECT v.id FROM rag_domain_verifications v
         JOIN rag_websites w ON w.project_id = v.project_id
         JOIN rag_clients k ON k.client_id = w.client_id
       WHERE v.check_requested_at IS NULL AND v.method <> 'admin_override'
         AND w.deleted_at IS NULL AND k.status <> 'pending_deletion'
         AND (
           (v.status = 'verified' AND coalesce(v.last_checked_at, v.verified_at) < now() - interval '7 days')
           OR (v.status = 'verified' AND v.consecutive_failures > 0 AND v.last_checked_at < now() - interval '1 day')
           OR (v.status = 'failed' AND coalesce(v.last_checked_at, v.created_at) < now() - interval '1 day')
           OR (v.status = 'pending' AND v.created_at > now() - interval '7 days' AND coalesce(v.last_checked_at, '-infinity') < now() - interval '1 hour')
         )
       ORDER BY v.id LIMIT $1)`,
    [limit],
  )
  return r.rowCount ?? 0
}

export type CheckOutcome = { ok: true; method: VerificationMethod; matchedRecord: string; coversSubdomains: boolean } | { ok: false; error: string }

/**
 * Applies a check result. Success verifies the record (whatever method proved it). A failure leaves a pending
 * record pending; a verified record fails after `failuresToFail` failures in a row. Returns the record before and after.
 */
export async function applyCheckOutcome(
  db: ProjectDb,
  id: string,
  outcome: CheckOutcome,
  failuresToFail: number,
): Promise<{ before: Verification; after: Verification } | null> {
  const before = await getVerification(db, db.ctx.projectId, id, { forUpdate: true })
  if (!before || before.status === 'revoked' || before.method === 'admin_override') return null
  const { rows } =
    outcome.ok
      ? await db.query<Row>(
          `UPDATE rag_domain_verifications SET status = 'verified', method = $3, matched_record = $4, covers_subdomains = $5,
             verified_at = CASE WHEN status = 'verified' THEN verified_at ELSE now() END,
             last_checked_at = now(), consecutive_failures = 0, last_error = NULL, updated_at = now()
           WHERE project_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [db.ctx.projectId, id, outcome.method, outcome.matchedRecord.slice(0, 300), outcome.coversSubdomains],
        )
      : await db.query<Row>(
          `UPDATE rag_domain_verifications SET
             consecutive_failures = CASE WHEN status = 'pending' THEN 0 ELSE consecutive_failures + 1 END,
             status = CASE WHEN status = 'verified' AND consecutive_failures + 1 >= $4 THEN 'failed' ELSE status END,
             last_checked_at = now(), last_error = $3, updated_at = now()
           WHERE project_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [db.ctx.projectId, id, outcome.error.slice(0, 500), failuresToFail],
        )
  return { before, after: toVerification(rows[0]!) }
}
