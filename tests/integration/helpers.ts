import { randomUUID } from 'node:crypto'

import { createClient } from '@/rag/clients/service'
import { getPool } from '@/rag/db/pool'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import type { Resolver } from '@/rag/net/websiteUrl'
import { createAdminContext, createProjectContext, type AdminContext, type ProjectContext } from '@/rag/tenancy/context'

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

export type SeededClient = { projectId: string; name: string; secret: string; credentialId: string }

export async function seedClient(name: string, site: string): Promise<SeededClient> {
  const { client, credential } = await createClient(adminCtx(), { name, websiteUrl: site }, publicResolver)
  return { projectId: client.projectId, name: client.name, secret: credential.token, credentialId: credential.credential.id }
}

/** Raw query as the app role with explicit session settings (for RLS tests). */
export async function rawAs<T extends Record<string, unknown>>(settings: { scope?: string; projectId?: string }, sql: string, values: unknown[] = []): Promise<T[]> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.scope', $1, true), set_config('app.project_id', $2, true)`, [settings.scope ?? '', settings.projectId ?? ''])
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
