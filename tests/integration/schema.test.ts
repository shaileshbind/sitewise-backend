import { beforeAll, describe, expect, it } from 'vitest'

import { getPool } from '@/rag/db/pool'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import { checkReadiness } from '@/rag/ops/readiness'

import { dropSchema, rawAs, resetSchema, seedWebsite } from './helpers'

const ragObjects = async () =>
  (
    await getPool().query<{ name: string }>(
      `SELECT relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE nspname = 'public' AND relname LIKE 'rag\\_%'
       UNION ALL
       SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE nspname = 'public' AND proname LIKE 'rag\\_%'`,
    )
  ).rows.map((r) => r.name)

describe('rag migrations', () => {
  it('down removes every rag_* object and up recreates them (repeatable)', async () => {
    await resetSchema()
    expect((await ragObjects()).length).toBeGreaterThan(10)
    await dropSchema()
    expect(await ragObjects()).toEqual([])
    for (const step of RAG_SCHEMA_STEPS) await getPool().query(step.up)
    await dropSchema()
    for (const step of RAG_SCHEMA_STEPS) await getPool().query(step.up)
    expect(await ragObjects()).toEqual(expect.arrayContaining(['rag_websites', 'rag_documents', 'rag_crawl_urls']))
  })

  it('forces row-level security on every table with a project_id, except the append-only audit log policy set', async () => {
    const { rows } = await getPool().query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM information_schema.columns col JOIN pg_class c ON c.relname = col.table_name
       WHERE col.table_schema = 'public' AND col.column_name = 'project_id' AND col.table_name LIKE 'rag\\_%'`,
    )
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const r of rows) expect({ table: r.relname, rls: r.relrowsecurity, forced: r.relforcerowsecurity }).toEqual({ table: r.relname, rls: true, forced: true })
  })
})

describe('row-level security defaults', () => {
  beforeAll(async () => {
    await resetSchema()
    await seedWebsite('Acme', 'https://acme.example')
  })

  it('shows nothing when no scope or project is set', async () => {
    expect(await rawAs({}, 'SELECT * FROM rag_websites')).toEqual([])
    expect(await rawAs({}, 'SELECT * FROM rag_credentials')).toEqual([])
    expect(await rawAs({}, 'SELECT * FROM rag_audit_logs')).toEqual([])
    // Even the table owner (the app role) is subject to RLS because it is FORCEd.
    expect((await getPool().query('SELECT * FROM rag_websites')).rows).toEqual([])
  })

  it('shows nothing for a random project ID', async () => {
    expect(await rawAs({ scope: 'project', projectId: '00000000-0000-4000-8000-000000000000' }, 'SELECT * FROM rag_websites')).toEqual([])
  })

  it('auth scope can read credentials but not change them', async () => {
    expect((await rawAs({ scope: 'auth' }, 'SELECT id FROM rag_credentials')).length).toBe(1)
    expect(await rawAs({ scope: 'auth' }, 'UPDATE rag_credentials SET label = $1 RETURNING id', ['x'])).toEqual([])
    expect(await rawAs({ scope: 'auth' }, 'DELETE FROM rag_websites RETURNING id')).toEqual([])
  })

  it('audit log is append-only, even in platform scope', async () => {
    const before = await rawAs<{ id: string; action: string }>({ scope: 'platform' }, 'SELECT id::text, action FROM rag_audit_logs ORDER BY id')
    expect(before.length).toBeGreaterThan(0)
    // No UPDATE/DELETE policy exists, so RLS exposes zero rows to change...
    expect(await rawAs({ scope: 'platform' }, 'UPDATE rag_audit_logs SET action = $1 RETURNING id', ['tampered'])).toEqual([])
    expect(await rawAs({ scope: 'platform' }, 'DELETE FROM rag_audit_logs RETURNING id')).toEqual([])
    // ...and TRUNCATE, which RLS does not cover, is stopped by the trigger (as is anything run by an RLS-exempt role).
    await expect(rawAs({ scope: 'platform' }, 'TRUNCATE rag_audit_logs')).rejects.toThrow(/append-only/)
    expect(await rawAs({ scope: 'platform' }, 'SELECT id::text, action FROM rag_audit_logs ORDER BY id')).toEqual(before)
  })

  it('readiness passes as an ordinary role', async () => {
    const report = await checkReadiness()
    expect(report.checks.find((c) => c.name === 'rls_enforced')?.ok).toBe(true)
    expect(report.ok).toBe(true)
  })
})
