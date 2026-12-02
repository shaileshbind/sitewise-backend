import type pg from 'pg'

import type { AdminContext, ClientContext, ProjectContext } from '../tenancy/context'
import { getPool } from './pool'

/**
 * Transaction handles. Repository functions take one of these instead of a raw connection, so a query can only run
 * inside a transaction that was opened for an authenticated context:
 *
 * - ProjectDb: opened by withProjectTx(ctx). Sets app.project_id, so row-level security shows only that project.
 *   Repositories still put `project_id = $n` in every statement (two independent filters).
 * - PlatformDb: opened by withPlatformTx(adminCtx). Sets app.scope = 'platform' for cross-project admin and worker
 *   work. Client-facing routes are barred from importing it by ESLint (eslint.config.mjs).
 * - AuthDb: credential lookup only, before a project is known (internal to tenancy/resolveCredential).
 * - ClientDb: opened by withClientTx(clientCtx) for a signed-in client user (ADR-066). Sets app.scope = 'client' and
 *   app.client_id from the verified session: its own client's logins and websites (read only), nothing per website.
 * - LoginDb: sign-in, invitation and reset handling before a client user is known (internal to portal/auth).
 *
 * set_config(..., true) is transaction-local (like SET LOCAL), so settings never leak to the next user of a pooled
 * connection, and it works behind PgBouncer in transaction mode.
 */

export type Queryable = { query: <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]) => Promise<pg.QueryResult<R>> }

export type ProjectDb = Queryable & { readonly scope: 'project'; readonly ctx: ProjectContext }
export type PlatformDb = Queryable & { readonly scope: 'platform'; readonly ctx: AdminContext }
export type AuthDb = Queryable & { readonly scope: 'auth' }
export type ClientDb = Queryable & { readonly scope: 'client'; readonly ctx: ClientContext }
export type LoginDb = Queryable & { readonly scope: 'login' }
export type AnyDb = ProjectDb | PlatformDb | AuthDb | ClientDb | LoginDb

async function inTransaction<T>(settings: { scope: string; projectId?: string; clientId?: string }, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.scope', $1, true), set_config('app.project_id', $2, true), set_config('app.client_id', $3, true)`, [
      settings.scope,
      settings.projectId ?? '',
      settings.clientId ?? '',
    ])
    const q: Queryable = { query: (text, values) => client.query(text, values) }
    const result = await fn(q)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export function withProjectTx<T>(ctx: ProjectContext, fn: (db: ProjectDb) => Promise<T>): Promise<T> {
  return inTransaction({ scope: 'project', projectId: ctx.projectId }, (q) => fn({ ...q, scope: 'project', ctx }))
}

export function withPlatformTx<T>(ctx: AdminContext, fn: (db: PlatformDb) => Promise<T>): Promise<T> {
  return inTransaction({ scope: 'platform' }, (q) => fn({ ...q, scope: 'platform', ctx }))
}

export function withAuthTx<T>(fn: (db: AuthDb) => Promise<T>): Promise<T> {
  return inTransaction({ scope: 'auth' }, (q) => fn({ ...q, scope: 'auth' }))
}

export function withClientTx<T>(ctx: ClientContext, fn: (db: ClientDb) => Promise<T>): Promise<T> {
  return inTransaction({ scope: 'client', clientId: ctx.clientId }, (q) => fn({ ...q, scope: 'client', ctx }))
}

export function withLoginTx<T>(fn: (db: LoginDb) => Promise<T>): Promise<T> {
  return inTransaction({ scope: 'login' }, (q) => fn({ ...q, scope: 'login' }))
}

/**
 * Opens the context website's own client-level rows (its client, the client's quota counters) for the rest of this
 * transaction by setting app.client_id. The value is read from the website's row, which row-level security already
 * restricts to the context project, so no request can choose it (ADR-044). Returns the client ID, or null.
 */
export async function ensureClientScope(db: ProjectDb): Promise<string | null> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT set_config('app.client_id', client_id::text, true) AS client_id FROM rag_websites WHERE project_id = $1`,
    [db.ctx.projectId],
  )
  return rows[0]?.client_id ?? null
}
