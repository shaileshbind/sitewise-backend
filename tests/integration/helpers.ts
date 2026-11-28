import { randomUUID } from 'node:crypto'

import { getPool } from '@/rag/db/pool'
import { insertClient, type ClientStatus } from '@/rag/db/repositories/clients'
import { getPlanByCode } from '@/rag/db/repositories/plans'
import { withPlatformTx } from '@/rag/db/tx'
import type { LimitOverrides } from '@/rag/domain/limits'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import type { Resolver } from '@/rag/net/websiteUrl'
import { createAdminContext, createProjectContext, type AdminContext, type ProjectContext } from '@/rag/tenancy/context'
import { createWebsite } from '@/rag/websites/service'

/** Fresh rag_* schema for a test file. */
export async function resetSchema(): Promise<void> {
  const pool = getPool()
  for (const step of [...RAG_SCHEMA_STEPS].reverse()) await pool.query(step.down)
  for (const step of RAG_SCHEMA_STEPS) await pool.query(step.up)
}

export async function dropSchema(): Promise<void> {
  for (const step of [...RAG_SCHEMA_STEPS].reverse()) await getPool().query(step.down)
}

export const publicResolver: Resolver = async () => ['93.184.216.34']

export function adminCtx(userId = '1'): AdminContext {
  return createAdminContext({ actor: { type: 'admin', userId, email: `admin${userId}@example.com` }, meta: { requestId: `req_test_${randomUUID()}`, ip: '203.0.113.1' } })
}

export function systemCtx(): AdminContext {
  return createAdminContext({ actor: { type: 'system', job: 'test' }, meta: { requestId: 'req_system', ip: null } })
}

/** A project context as the worker builds one for a project it has loaded and checked. */
export function projectCtx(projectId: string): ProjectContext {
  return createProjectContext({ projectId, actor: { type: 'system', job: 'test' }, scopes: ['search:read'], meta: { requestId: 'req_test', ip: null } })
}

/**
 * A client (company) for tests: active by default, on the unlimited Enterprise plan with a 1-hour minimum recrawl,
 * so v1 tests keep their v1 meaning. Pass a status, plan or overrides to test the v2 rules.
 */
export async function seedClient(
  name = `Client ${randomUUID().slice(0, 8)}`,
  opts: { status?: ClientStatus; plan?: string; overrides?: Partial<LimitOverrides> } = {},
): Promise<string> {
  return withPlatformTx(adminCtx(), async (db) => {
    const plan = await getPlanByCode(db, opts.plan ?? 'enterprise')
    if (!plan) throw new Error(`no plan ${opts.plan}`)
    const client = await insertClient(db, { name, planId: plan.id, minRecrawlHours: 1, ...opts.overrides }, opts.status ?? 'active')
    return client.clientId
  })
}

export type SeededWebsite = { projectId: string; clientId: string; name: string; secret: string; credentialId: string }

/** A website with its first secret key; under `clientId`, or under a new active client of its own. */
export async function seedWebsite(name: string, site: string, clientId?: string): Promise<SeededWebsite> {
  const owner = clientId ?? (await seedClient(`${name} Ltd`))
  const { website, credential } = await createWebsite(adminCtx(), owner, { name, websiteUrl: site }, publicResolver)
  return { projectId: website.projectId, clientId: owner, name: website.name, secret: credential.token, credentialId: credential.credential.id }
}

/** Raw query as the app role with explicit session settings (for RLS tests). */
export async function rawAs<T extends Record<string, unknown>>(settings: { scope?: string; projectId?: string; clientId?: string }, sql: string, values: unknown[] = []): Promise<T[]> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.scope', $1, true), set_config('app.project_id', $2, true), set_config('app.client_id', $3, true)`, [
      settings.scope ?? '',
      settings.projectId ?? '',
      settings.clientId ?? '',
    ])
    const r = await client.query<T>(sql, values)
    await client.query('COMMIT')
    return r.rows
  } catch (e) {
    await client.query('ROLLBACK')
    throw e
  } finally {
    client.release()
  }
}

export const meta = { requestId: 'req_test', ip: '203.0.113.50' }
