import { beforeEach, describe, expect, it } from 'vitest'

import { purgeDeletedWebsites, softDeleteWebsite } from '@/rag/websites/service'
import { getPool } from '@/rag/db/pool'
import { getOwnWebsite, PROJECT_TABLES_DELETE_ORDER, vectorTables } from '@/rag/db/repositories/websites'
import { listOwnCredentials, touchLastUsed } from '@/rag/db/repositories/credentials'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { resolveCredential } from '@/rag/tenancy/resolveCredential'

import { adminCtx, meta, projectCtx, rawAs, resetSchema, seedWebsite, systemCtx, type SeededWebsite } from './helpers'

/**
 * Two clients with deliberately overlapping data (same site path, same labels). Every repository function, raw SQL
 * under each scope, and deletion must stay inside the authenticated project.
 */

let a: SeededWebsite
let b: SeededWebsite

beforeEach(async () => {
  await resetSchema()
  a = await seedWebsite('Acme', 'https://acme.example/en/')
  b = await seedWebsite('Beta', 'https://beta.example/en/')
})

describe('repository functions', () => {
  it('getOwnWebsite returns only the context project', async () => {
    expect((await withProjectTx(projectCtx(a.projectId), getOwnWebsite))?.projectId).toBe(a.projectId)
    expect((await withProjectTx(projectCtx(b.projectId), getOwnWebsite))?.projectId).toBe(b.projectId)
  })

  it('listOwnCredentials returns only the context project', async () => {
    const own = await withProjectTx(projectCtx(a.projectId), listOwnCredentials)
    expect(own.map((c) => c.projectId)).toEqual([a.projectId])
  })

  it("touchLastUsed cannot touch another project's credential", async () => {
    await withProjectTx(projectCtx(a.projectId), (db) => touchLastUsed(db, b.credentialId))
    const rows = await rawAs<{ last_used_at: Date | null }>({ scope: 'platform' }, 'SELECT last_used_at FROM rag_credentials WHERE id = $1', [b.credentialId])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.last_used_at).toBeNull()
  })
})

describe('database layer (RLS) under a project scope', () => {
  it("cannot read another project's rows even when the SQL forgets the project filter", async () => {
    const clients = await rawAs<{ project_id: string }>({ scope: 'project', projectId: a.projectId }, 'SELECT project_id FROM rag_websites')
    expect(clients.map((c) => c.project_id)).toEqual([a.projectId])
    const creds = await rawAs<{ project_id: string }>({ scope: 'project', projectId: a.projectId }, 'SELECT project_id FROM rag_credentials')
    expect(new Set(creds.map((c) => c.project_id))).toEqual(new Set([a.projectId]))
  })

  it("cannot update or delete another project's rows", async () => {
    const updated = await rawAs({ scope: 'project', projectId: a.projectId }, `UPDATE rag_websites SET name = 'pwned' WHERE project_id = $1 RETURNING 1`, [b.projectId])
    expect(updated).toEqual([])
    const deleted = await rawAs({ scope: 'project', projectId: a.projectId }, 'DELETE FROM rag_credentials WHERE project_id = $1 RETURNING 1', [b.projectId])
    expect(deleted).toEqual([])
    const { rows } = await getPool().query('SELECT 1') // pool still healthy
    expect(rows).toHaveLength(1)
    const bRow = await rawAs<{ name: string }>({ scope: 'platform' }, 'SELECT name FROM rag_websites WHERE project_id = $1', [b.projectId])
    expect(bRow[0]?.name).toBe('Beta')
  })

  it('cannot write a row into another project (WITH CHECK)', async () => {
    await expect(
      rawAs(
        { scope: 'project', projectId: a.projectId },
        `INSERT INTO rag_credentials (project_id, kind, lookup_prefix, credential_hash, pepper_version, scopes, created_by)
         VALUES ($1, 'secret', 'aaaaaaaaaaaa', decode(repeat('00', 32), 'hex'), 1, ARRAY['search:read'], 'test')`,
        [b.projectId],
      ),
    ).rejects.toThrow(/row-level security/)
  })

  it('cannot move a row to another project', async () => {
    await expect(
      rawAs({ scope: 'project', projectId: a.projectId }, 'UPDATE rag_credentials SET project_id = $1 WHERE project_id = $2', [b.projectId, a.projectId]),
    ).rejects.toThrow(/row-level security|foreign key/)
  })
})

describe('authentication resolves only the credential’s own project', () => {
  it("A's key yields A's context; no request field can change it", async () => {
    const ra = await resolveCredential({ authorization: `Bearer ${a.secret}`, origin: null, requiredScope: 'search:read', meta })
    const rb = await resolveCredential({ authorization: `Bearer ${b.secret}`, origin: null, requiredScope: 'search:read', meta })
    expect(ra.ok && ra.ctx.projectId).toBe(a.projectId)
    expect(rb.ok && rb.ctx.projectId).toBe(b.projectId)
  })

  it("A's prefix with B's secret is refused", async () => {
    const aPrefix = a.secret.split('_')[2]!
    const bSecret = b.secret.split('_').slice(3).join('_')
    const r = await resolveCredential({ authorization: `Bearer rag_sk_${aPrefix}_${bSecret}`, origin: null, requiredScope: 'search:read', meta })
    expect(r).toEqual({ ok: false, reason: 'wrong_secret' })
  })
})

describe('deletion', () => {
  it('hard delete removes every row for the project and leaves the other client untouched', async () => {
    const before = await rawAs<{ n: number }>({ scope: 'platform' }, 'SELECT count(*)::int AS n FROM rag_credentials WHERE project_id = $1', [b.projectId])
    await softDeleteWebsite(adminCtx(), a.projectId, { confirmName: 'Acme', graceDays: 0 })
    const purged = await purgeDeletedWebsites(systemCtx())
    expect(purged.map((p) => p.projectId)).toEqual([a.projectId])

    for (const table of PROJECT_TABLES_DELETE_ORDER) {
      const left = await rawAs<{ n: number }>({ scope: 'platform' }, `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [a.projectId])
      expect({ table, n: left[0]!.n }).toEqual({ table, n: 0 })
    }
    const after = await rawAs<{ n: number }>({ scope: 'platform' }, 'SELECT count(*)::int AS n FROM rag_credentials WHERE project_id = $1', [b.projectId])
    expect(after[0]!.n).toBe(before[0]!.n)
    expect((await resolveCredential({ authorization: `Bearer ${b.secret}`, origin: null, requiredScope: 'search:read', meta })).ok).toBe(true)

    // The deletion itself stays on record.
    const auditRows = await rawAs<{ action: string }>({ scope: 'platform' }, `SELECT action FROM rag_audit_logs WHERE project_id = $1 AND action = 'website.hard_delete'`, [a.projectId])
    expect(auditRows).toHaveLength(1)
  })

  it('hard delete covers every rag_* table that has a project_id column', async () => {
    const { rows } = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'project_id' AND table_name LIKE 'rag\\_%' AND table_name <> 'rag_audit_logs'`,
    )
    const vectors = await withPlatformTx(systemCtx(), (db) => vectorTables(db))
    expect(new Set(rows.map((r) => r.table_name))).toEqual(new Set([...PROJECT_TABLES_DELETE_ORDER, ...vectors]))
  })
})
