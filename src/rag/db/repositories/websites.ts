import { aiConfigSchema, indexingConfigSchema, retrievalConfigSchema, type AiConfig, type IndexingConfig, type RetrievalConfig } from '../../domain/clientConfig'
import type { PlatformDb, ProjectDb } from '../tx'

/** rag_clients. Admin functions select a project by ID under the platform-admin role; ProjectDb functions read their own. */

export type ClientStatus = 'active' | 'inactive' | 'pending_deletion'

export type Client = {
  projectId: string
  name: string
  contactName: string | null
  contactEmail: string | null
  websiteUrl: string
  websiteHost: string
  includeSubdomains: boolean
  status: ClientStatus
  allowedOrigins: string[]
  aiConfig: AiConfig
  indexingConfig: IndexingConfig
  retrievalConfig: RetrievalConfig
  quotaMonthlyRequests: number | null
  quotaMonthlyTokens: number | null
  quotaSoftPct: number
  storeAnswers: boolean
  hasOwnAiKey: boolean
  activeEmbeddingSpace: number
  reembedTargetSpace: number | null
  logRetentionDays: number
  deletedAt: string | null
  hardDeleteAfter: string | null
  createdAt: string
  updatedAt: string
}

type ClientRow = {
  project_id: string
  name: string
  contact_name: string | null
  contact_email: string | null
  website_url: string
  website_host: string
  include_subdomains: boolean
  status: ClientStatus
  allowed_origins: string[]
  ai_config: unknown
  indexing_config: unknown
  retrieval_config: unknown
  quota_monthly_requests: number | null
  quota_monthly_tokens: string | null
  quota_soft_pct: number
  store_answers: boolean
  has_own_ai_key: boolean
  active_embedding_space: number
  reembed_target_space: number | null
  log_retention_days: number
  deleted_at: Date | null
  hard_delete_after: Date | null
  created_at: Date
  updated_at: Date
}

// Never select byo_ai_key_enc: encrypted secrets are read only by the code that uses them.
const COLUMNS = `project_id, name, contact_name, contact_email, website_url, website_host, include_subdomains, status,
  allowed_origins, ai_config, indexing_config, retrieval_config, quota_monthly_requests, quota_monthly_tokens::text,
  quota_soft_pct, store_answers, (byo_ai_key_enc IS NOT NULL) AS has_own_ai_key, active_embedding_space, reembed_target_space, log_retention_days, deleted_at, hard_delete_after,
  created_at, updated_at`

function toClient(r: ClientRow): Client {
  return {
    projectId: r.project_id,
    name: r.name,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    websiteUrl: r.website_url,
    websiteHost: r.website_host,
    includeSubdomains: r.include_subdomains,
    status: r.status,
    allowedOrigins: r.allowed_origins,
    aiConfig: aiConfigSchema.parse(r.ai_config),
    indexingConfig: indexingConfigSchema.parse(r.indexing_config),
    retrievalConfig: retrievalConfigSchema.parse(r.retrieval_config),
    quotaMonthlyRequests: r.quota_monthly_requests,
    quotaMonthlyTokens: r.quota_monthly_tokens === null ? null : Number(r.quota_monthly_tokens),
    quotaSoftPct: r.quota_soft_pct,
    storeAnswers: r.store_answers,
    hasOwnAiKey: r.has_own_ai_key,
    activeEmbeddingSpace: r.active_embedding_space,
    reembedTargetSpace: r.reembed_target_space,
    logRetentionDays: r.log_retention_days,
    deletedAt: r.deleted_at?.toISOString() ?? null,
    hardDeleteAfter: r.hard_delete_after?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }
}

export type NewClient = {
  name: string
  contactName?: string | null
  contactEmail?: string | null
  websiteUrl: string
  websiteHost: string
  includeSubdomains?: boolean
  allowedOrigins?: string[]
  aiConfig?: AiConfig
  indexingConfig?: IndexingConfig
  retrievalConfig?: RetrievalConfig
  quotaMonthlyRequests?: number | null
  quotaMonthlyTokens?: number | null
}

export async function insertClient(db: PlatformDb, c: NewClient): Promise<Client> {
  const { rows } = await db.query<ClientRow>(
    `INSERT INTO rag_clients (name, contact_name, contact_email, website_url, website_host, include_subdomains, allowed_origins,
       ai_config, indexing_config, retrieval_config, quota_monthly_requests, quota_monthly_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${COLUMNS}`,
    [
      c.name,
      c.contactName ?? null,
      c.contactEmail ?? null,
      c.websiteUrl,
      c.websiteHost,
      c.includeSubdomains ?? false,
      c.allowedOrigins ?? [],
      c.aiConfig ?? {},
      c.indexingConfig ?? {},
      c.retrievalConfig ?? {},
      c.quotaMonthlyRequests ?? null,
      c.quotaMonthlyTokens ?? null,
    ],
  )
  return toClient(rows[0]!)
}

export type ClientListFilter = { status?: ClientStatus; q?: string; limit: number; offset: number }

export async function listClients(db: PlatformDb, f: ClientListFilter): Promise<{ items: Client[]; total: number }> {
  const where: string[] = []
  const values: unknown[] = []
  if (f.status) {
    values.push(f.status)
    where.push(`status = $${values.length}`)
  }
  if (f.q) {
    values.push(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
    where.push(`(name ILIKE $${values.length} OR website_url ILIKE $${values.length})`)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM rag_clients ${whereSql}`, values)
  values.push(f.limit, f.offset)
  const { rows } = await db.query<ClientRow>(
    `SELECT ${COLUMNS} FROM rag_clients ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  )
  return { items: rows.map(toClient), total: Number(total.rows[0]!.n) }
}

export async function getClient(db: PlatformDb, projectId: string, opts: { forUpdate?: boolean } = {}): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(
    `SELECT ${COLUMNS} FROM rag_clients WHERE project_id = $1 ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [projectId],
  )
  return rows[0] ? toClient(rows[0]) : null
}

/** The authenticated project's own record. */
export async function getOwnClient(db: ProjectDb): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(`SELECT ${COLUMNS} FROM rag_clients WHERE project_id = $1`, [db.ctx.projectId])
  return rows[0] ? toClient(rows[0]) : null
}

export type ClientPatch = Partial<Omit<NewClient, 'websiteHost'>> & { websiteHost?: string; storeAnswers?: boolean; quotaSoftPct?: number }

const PATCH_COLUMNS: Record<keyof ClientPatch, string> = {
  name: 'name',
  contactName: 'contact_name',
  contactEmail: 'contact_email',
  websiteUrl: 'website_url',
  websiteHost: 'website_host',
  includeSubdomains: 'include_subdomains',
  allowedOrigins: 'allowed_origins',
  aiConfig: 'ai_config',
  indexingConfig: 'indexing_config',
  retrievalConfig: 'retrieval_config',
  quotaMonthlyRequests: 'quota_monthly_requests',
  quotaMonthlyTokens: 'quota_monthly_tokens',
  quotaSoftPct: 'quota_soft_pct',
  storeAnswers: 'store_answers',
}

export async function updateClient(db: PlatformDb, projectId: string, patch: ClientPatch): Promise<Client | null> {
  const sets: string[] = []
  const values: unknown[] = [projectId]
  for (const [key, value] of Object.entries(patch) as [keyof ClientPatch, unknown][]) {
    if (value === undefined) continue
    values.push(value)
    sets.push(`${PATCH_COLUMNS[key]} = $${values.length}`)
  }
  if (sets.length === 0) return getClient(db, projectId)
  const { rows } = await db.query<ClientRow>(
    `UPDATE rag_clients SET ${sets.join(', ')}, updated_at = now() WHERE project_id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
    values,
  )
  return rows[0] ? toClient(rows[0]) : null
}

export async function setClientStatus(db: PlatformDb, projectId: string, status: 'active' | 'inactive'): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(
    `UPDATE rag_clients SET status = $2, updated_at = now() WHERE project_id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
    [projectId, status],
  )
  return rows[0] ? toClient(rows[0]) : null
}

export async function markClientDeleted(db: PlatformDb, projectId: string, graceDays: number): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(
    `UPDATE rag_clients
     SET status_before_deletion = status, status = 'pending_deletion', deleted_at = now(),
         hard_delete_after = now() + make_interval(days => $2), updated_at = now()
     WHERE project_id = $1 AND deleted_at IS NULL
     RETURNING ${COLUMNS}`,
    [projectId, graceDays],
  )
  return rows[0] ? toClient(rows[0]) : null
}

/** Undo a soft delete during the grace period. Fails if another live client has since taken the website URL. */
export async function restoreClient(db: PlatformDb, projectId: string): Promise<Client | null> {
  const { rows } = await db.query<ClientRow>(
    `UPDATE rag_clients
     SET status = coalesce(status_before_deletion, 'inactive'), status_before_deletion = NULL, deleted_at = NULL,
         hard_delete_after = NULL, updated_at = now()
     WHERE project_id = $1 AND deleted_at IS NOT NULL AND hard_delete_after > now()
     RETURNING ${COLUMNS}`,
    [projectId],
  )
  return rows[0] ? toClient(rows[0]) : null
}

export async function listClientsDueForHardDelete(db: PlatformDb, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ project_id: string }>(
    `SELECT project_id FROM rag_clients WHERE deleted_at IS NOT NULL AND hard_delete_after <= now() ORDER BY hard_delete_after LIMIT $1`,
    [limit],
  )
  return rows.map((r) => r.project_id)
}

/**
 * Every rag_* table holding per-project data, children first. Each later phase adds its tables here; the integration
 * test "hard delete covers every project table" fails if a table with a project_id column is missing from this list.
 * rag_audit_logs is deliberately absent: the deletion record must survive (ADR-013).
 */
export const PROJECT_TABLES_DELETE_ORDER = [
  'rag_webhook_nonces',
  'rag_cms_sync_requests',
  'rag_cms_sync_runs',
  'rag_crawl_urls',
  'rag_crawl_jobs',
  'rag_document_chunks',
  'rag_documents',
  'rag_content_sources',
  'rag_search_logs',
  'rag_usage_counters',
  'rag_usage_events',
  'rag_credentials',
  'rag_clients',
] as const

/** Vector tables of every registered embedding space (names validated against a strict pattern). */
export async function vectorTables(db: PlatformDb): Promise<string[]> {
  const { rows } = await db.query<{ table_name: string }>(`SELECT table_name FROM rag_embedding_spaces ORDER BY id`)
  return rows.map((r) => {
    if (!/^rag_chunk_vectors_s[0-9]{1,3}$/.test(r.table_name)) throw new Error('invalid embedding space table')
    return r.table_name
  })
}

export async function hardDeleteClientData(db: PlatformDb, projectId: string): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {}
  for (const table of await vectorTables(db)) {
    const r = await db.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId])
    deleted[table] = r.rowCount ?? 0
  }
  for (const table of PROJECT_TABLES_DELETE_ORDER) {
    const r = await db.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId])
    deleted[table] = r.rowCount ?? 0
  }
  return deleted
}
