import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'

/** Platform totals. Document, chunk, crawl and usage figures join this as their phases land. */
export const GET = adminRoute('overview', async ({ admin }) =>
  withPlatformTx(admin, async (db) => {
    const { rows } = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM rag_clients GROUP BY status`)
    const creds = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM rag_credentials
       WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND (overlap_until IS NULL OR overlap_until > now())`,
    )
    const clients: Record<string, number> = { active: 0, inactive: 0, pending_deletion: 0 }
    for (const r of rows) clients[r.status] = r.n
    return { clients: { ...clients, total: rows.reduce((s, r) => s + r.n, 0) }, activeCredentials: creds.rows[0]!.n }
  }),
)
