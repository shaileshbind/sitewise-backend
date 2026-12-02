import { effectiveLimits, type LimitOverrides, type Limits } from '../../domain/limits'
import { ensureClientScope, type ClientDb, type PlatformDb, type ProjectDb } from '../tx'
import { toPlan, type Plan } from './plans'

/**
 * rag_clients: the companies you serve (PLAN_V2 §4.1). Each owns websites and has a plan and a status.
 * Platform scope manages them; a website's own transactions may read only their own client (ensureClientScope).
 */

export type ClientStatus = 'pending' | 'active' | 'inactive' | 'suspended' | 'pending_deletion'

export type Client = {
  clientId: string
  name: string
  companyName: string | null
  contactName: string | null
  contactEmail: string | null
  contactPhone: string | null
  status: ClientStatus
  statusReason: string | null
  plan: { id: number; code: string; name: string }
  overrides: LimitOverrides
  limits: Limits
  websiteCount: number
  deletedAt: string | null
  hardDeleteAfter: string | null
  createdAt: string
  updatedAt: string
}

type ClientRow = {
  client_id: string
  name: string
  company_name: string | null
  contact_name: string | null
  contact_email: string | null
  contact_phone: string | null
  status: ClientStatus
  status_reason: string | null
  monthly_searches: number | null
  monthly_tokens: string | null
  max_websites: number | null
  max_pages_per_website: number | null
  min_recrawl_hours: number | null
  allowed_chat_models: string[] | null
  website_count: number
  deleted_at: Date | null
  hard_delete_after: Date | null
  created_at: Date
  updated_at: Date
  plan: Parameters<typeof toPlan>[0]
}

const SELECT = `SELECT c.client_id, c.name, c.company_name, c.contact_name, c.contact_email, c.contact_phone, c.status, c.status_reason,
    c.monthly_searches, c.monthly_tokens::text, c.max_websites, c.max_pages_per_website, c.min_recrawl_hours, c.allowed_chat_models,
    (SELECT count(*)::int FROM rag_websites w WHERE w.client_id = c.client_id AND w.deleted_at IS NULL) AS website_count,
    c.deleted_at, c.hard_delete_after, c.created_at, c.updated_at,
    (SELECT to_jsonb(p) || jsonb_build_object('monthly_tokens', p.monthly_tokens::text) FROM rag_plans p WHERE p.id = c.plan_id) AS plan
  FROM rag_clients c`

function toClient(r: ClientRow): Client {
  const plan: Plan = toPlan({
    ...r.plan,
    archived_at: r.plan.archived_at ? new Date(r.plan.archived_at) : null,
    created_at: new Date(r.plan.created_at),
    updated_at: new Date(r.plan.updated_at),
  })
  const overrides: LimitOverrides = {
    monthlySearches: r.monthly_searches,
    monthlyTokens: r.monthly_tokens === null ? null : Number(r.monthly_tokens),
    maxWebsites: r.max_websites,
    maxPagesPerWebsite: r.max_pages_per_website,
    minRecrawlHours: r.min_recrawl_hours,
    allowedChatModels: r.allowed_chat_models,
  }
  return {
    clientId: r.client_id,
    name: r.name,
    companyName: r.company_name,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    contactPhone: r.contact_phone,
    status: r.status,
    statusReason: r.status_reason,
    plan: { id: plan.id, code: plan.code, name: plan.name },
    overrides,
    limits: effectiveLimits(plan, overrides),
    websiteCount: r.website_count,
    deletedAt: r.deleted_at?.toISOString() ?? null,
    hardDeleteAfter: r.hard_delete_after?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }
}

export type ClientDetails = {
  name: string
  companyName?: string | null
  contactName?: string | null
  contactEmail?: string | null
  contactPhone?: string | null
  planId: number
} & Partial<LimitOverrides>

const DETAIL_COLUMNS: Record<keyof ClientDetails, string> = {
  name: 'name',
  companyName: 'company_name',
  contactName: 'contact_name',
  contactEmail: 'contact_email',
  contactPhone: 'contact_phone',
  planId: 'plan_id',
  monthlySearches: 'monthly_searches',
  monthlyTokens: 'monthly_tokens',
  maxWebsites: 'max_websites',
  maxPagesPerWebsite: 'max_pages_per_website',
  minRecrawlHours: 'min_recrawl_hours',
  allowedChatModels: 'allowed_chat_models',
}

export async function insertClient(db: PlatformDb, d: ClientDetails, status: ClientStatus = 'pending'): Promise<Client> {
  const keys = (Object.keys(DETAIL_COLUMNS) as (keyof ClientDetails)[]).filter((k) => d[k] !== undefined)
  const { rows } = await db.query<{ client_id: string }>(
    `INSERT INTO rag_clients (${[...keys.map((k) => DETAIL_COLUMNS[k]), 'status'].join(', ')})
     VALUES (${[...keys, 'status'].map((_, i) => `$${i + 1}`).join(', ')}) RETURNING client_id`,
    [...keys.map((k) => d[k]), status],
  )
  return (await getClient(db, rows[0]!.client_id))!
}

export type ClientListFilter = { status?: ClientStatus; planId?: number; q?: string; limit: number; offset: number }

export async function listClients(db: PlatformDb, f: ClientListFilter): Promise<{ items: Client[]; total: number }> {
  const where: string[] = []
  const values: unknown[] = []
  if (f.status) {
    values.push(f.status)
    where.push(`c.status = $${values.length}`)
  }
  if (f.planId) {
    values.push(f.planId)
    where.push(`c.plan_id = $${values.length}`)
  }
  if (f.q) {
    values.push(`%${f.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`)
    where.push(`(c.name ILIKE $${values.length} OR c.company_name ILIKE $${values.length} OR c.contact_email ILIKE $${values.length})`)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM rag_clients c ${whereSql}`, values)
  values.push(f.limit, f.offset)
  const { rows } = await db.query<ClientRow>(`${SELECT} ${whereSql} ORDER BY c.created_at DESC, c.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values)
  return { items: rows.map(toClient), total: Number(total.rows[0]!.n) }
}

export async function getClient(db: PlatformDb | ProjectDb | ClientDb, clientId: string, opts: { forUpdate?: boolean } = {}): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(`${SELECT} WHERE c.client_id = $1 ${opts.forUpdate ? 'FOR UPDATE OF c' : ''}`, [clientId])
  return rows[0] ? toClient(rows[0]) : null
}

/** The context website's own client, with its effective limits. */
export async function getOwnClient(db: ProjectDb): Promise<Client | null> {
  const clientId = await ensureClientScope(db)
  if (!clientId) return null
  const { rows } = await db.query<ClientRow>(`${SELECT} WHERE c.client_id = $1`, [clientId])
  return rows[0] ? toClient(rows[0]) : null
}

export async function updateClient(db: PlatformDb, clientId: string, patch: Partial<ClientDetails>): Promise<Client | null> {
  const sets: string[] = []
  const values: unknown[] = [clientId]
  for (const [key, value] of Object.entries(patch) as [keyof ClientDetails, unknown][]) {
    if (value === undefined) continue
    values.push(value)
    sets.push(`${DETAIL_COLUMNS[key]} = $${values.length}`)
  }
  if (sets.length) {
    const r = await db.query(`UPDATE rag_clients SET ${sets.join(', ')}, updated_at = now() WHERE client_id = $1 AND deleted_at IS NULL`, values)
    if (!r.rowCount) return null
  }
  return getClient(db, clientId)
}

export async function setClientStatus(db: PlatformDb, clientId: string, status: 'active' | 'inactive' | 'suspended', reason: string | null): Promise<Client | null> {
  const r = await db.query(
    `UPDATE rag_clients SET status = $2, status_reason = $3, updated_at = now() WHERE client_id = $1 AND deleted_at IS NULL`,
    [clientId, status, reason],
  )
  return r.rowCount ? getClient(db, clientId) : null
}

export async function markClientDeleted(db: PlatformDb, clientId: string, graceDays: number): Promise<Client | null> {
  const r = await db.query(
    `UPDATE rag_clients
     SET status_before_deletion = status, status = 'pending_deletion', deleted_at = now(),
         hard_delete_after = now() + make_interval(days => $2), updated_at = now()
     WHERE client_id = $1 AND deleted_at IS NULL`,
    [clientId, graceDays],
  )
  return r.rowCount ? getClient(db, clientId) : null
}

export async function restoreClient(db: PlatformDb, clientId: string): Promise<Client | null> {
  const r = await db.query(
    `UPDATE rag_clients
     SET status = coalesce(status_before_deletion, 'inactive'), status_before_deletion = NULL, deleted_at = NULL, hard_delete_after = NULL, updated_at = now()
     WHERE client_id = $1 AND deleted_at IS NOT NULL AND hard_delete_after > now()`,
    [clientId],
  )
  return r.rowCount ? getClient(db, clientId) : null
}

export async function listClientsDueForHardDelete(db: PlatformDb, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT client_id FROM rag_clients WHERE deleted_at IS NOT NULL AND hard_delete_after <= now() ORDER BY hard_delete_after LIMIT $1`,
    [limit],
  )
  return rows.map((r) => r.client_id)
}

/** Client-level tables, children first; deleted after every website of the client is gone. */
export const CLIENT_TABLES_DELETE_ORDER = ['rag_client_user_links', 'rag_client_sessions', 'rag_client_users', 'rag_client_usage_counters', 'rag_clients'] as const

export async function hardDeleteClientRows(db: PlatformDb, clientId: string): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {}
  for (const table of CLIENT_TABLES_DELETE_ORDER) {
    const r = await db.query(`DELETE FROM ${table} WHERE client_id = $1`, [clientId])
    deleted[table] = r.rowCount ?? 0
  }
  return deleted
}

// --- client-level monthly counters (project scope: the context website's own client only) ----------------------------

export type ClientUsage = { searches: number; tokens: number; softAlertedAt: Date | null }

/**
 * The counters are behind client-level row security: without ensureClientScope they read as nothing, which for a
 * quota would mean "unused". Fail closed instead, so a forgotten call can't switch quotas off (Phase 8 review).
 */
async function requireClientScope(db: ProjectDb, clientId: string): Promise<void> {
  const { rows } = await db.query<{ c: string | null }>(`SELECT nullif(current_setting('app.client_id', true), '') AS c`)
  if (rows[0]?.c !== clientId) throw new Error('client scope is not open for this client (call ensureClientScope first)')
}

export async function getClientUsage(db: ProjectDb, clientId: string, period: string): Promise<ClientUsage> {
  await requireClientScope(db, clientId)
  const { rows } = await db.query<{ searches: number; tokens: string; soft_alerted_at: Date | null }>(
    `SELECT searches, tokens::text, soft_alerted_at FROM rag_client_usage_counters WHERE client_id = $1 AND period = $2`,
    [clientId, period],
  )
  const r = rows[0]
  return { searches: r?.searches ?? 0, tokens: Number(r?.tokens ?? 0), softAlertedAt: r?.soft_alerted_at ?? null }
}

export async function addClientUsage(db: ProjectDb, clientId: string, period: string, searches: number, tokens: number): Promise<ClientUsage> {
  await requireClientScope(db, clientId)
  const { rows } = await db.query<{ searches: number; tokens: string; soft_alerted_at: Date | null }>(
    `INSERT INTO rag_client_usage_counters (client_id, period, searches, tokens) VALUES ($1, $2, $3, $4)
     ON CONFLICT (client_id, period) DO UPDATE SET searches = rag_client_usage_counters.searches + $3, tokens = rag_client_usage_counters.tokens + $4
     RETURNING searches, tokens::text, soft_alerted_at`,
    [clientId, period, searches, tokens],
  )
  return { searches: rows[0]!.searches, tokens: Number(rows[0]!.tokens), softAlertedAt: rows[0]!.soft_alerted_at }
}

/** Marks the client's soft-limit alert as sent for this month; true only the first time. */
export async function markClientSoftAlert(db: ProjectDb, clientId: string, period: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE rag_client_usage_counters SET soft_alerted_at = now() WHERE client_id = $1 AND period = $2 AND soft_alerted_at IS NULL`,
    [clientId, period],
  )
  return (rowCount ?? 0) > 0
}

/** This month's client counters for the admin views (platform scope) and the client's own dashboard (client scope). */
export async function clientMonthUsage(db: PlatformDb | ClientDb, clientId: string, period: string): Promise<{ searches: number; tokens: number }> {
  const { rows } = await db.query<{ searches: number; tokens: string }>(
    `SELECT searches, tokens::text FROM rag_client_usage_counters WHERE client_id = $1 AND period = $2`,
    [clientId, period],
  )
  return { searches: rows[0]?.searches ?? 0, tokens: Number(rows[0]?.tokens ?? 0) }
}
