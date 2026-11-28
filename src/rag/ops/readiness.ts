import { getPool } from '../db/pool'
import { log } from '../logging/logger'

/**
 * Readiness checks. The role check matters for security, not just uptime: a superuser or BYPASSRLS role skips
 * row-level security, which would silently remove one of the tenant-isolation layers.
 */

export type ReadinessCheck = { name: string; ok: boolean; detail?: string }

const REQUIRED_TABLES = ['rag_clients', 'rag_plans', 'rag_websites', 'rag_credentials', 'rag_audit_logs', 'rag_rate_limits']

export async function checkReadiness(): Promise<{ ok: boolean; checks: ReadinessCheck[] }> {
  const checks: ReadinessCheck[] = []
  try {
    const pool = getPool()
    const role = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    )
    checks.push({ name: 'database', ok: true })
    const r = role.rows[0]
    checks.push({
      name: 'rls_enforced',
      ok: !!r && !r.rolsuper && !r.rolbypassrls,
      detail: r ? `superuser=${r.rolsuper} bypassrls=${r.rolbypassrls}` : 'role not found',
    })
    const ext = await pool.query<{ extversion: string }>(`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)
    const version = ext.rows[0]?.extversion
    const [major = 0, minor = 0] = (version ?? '0.0').split('.').map(Number)
    // 0.8+ for iterative index scans (filtered vector search).
    checks.push({ name: 'pgvector', ok: major > 0 || minor >= 8, detail: version ?? 'missing' })
    const tables = await pool.query<{ relname: string; relforcerowsecurity: boolean }>(
      `SELECT relname, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)`,
      [REQUIRED_TABLES],
    )
    const found = new Set(tables.rows.map((t) => t.relname))
    checks.push({ name: 'migrations', ok: REQUIRED_TABLES.every((t) => found.has(t)) })
  } catch (err) {
    checks.push({ name: 'database', ok: false, detail: err instanceof Error ? err.message : 'error' })
  }
  const ok = checks.every((c) => c.ok)
  if (!ok) log.warn('not ready', { checks })
  return { ok, checks }
}
