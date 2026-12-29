import { aiConfigSchema, indexingConfigSchema, retrievalConfigSchema, widgetConfigSchema, type AiConfig, type IndexingConfig, type RetrievalConfig, type WidgetConfig } from '../../domain/websiteConfig'
import { coverage, type CoveringRecord } from '../../verification/coverage'
import { ensureClientScope, type PlatformDb, type ProjectDb } from '../tx'
import type { ClientStatus } from './clients'

/**
 * rag_websites: one row per website, which is one isolated search index (v1's rag_clients, PLAN_V2 §4.1).
 * project_id is the website's ID. Admin functions select a website by ID under the platform-admin role; ProjectDb
 * functions read only their own. Every read carries the owning client's name and status.
 */

export type WebsiteStatus = 'active' | 'inactive' | 'pending_deletion'

/**
 * Domain verification (PLAN_V2 §9): `verified` when verified records cover the website's whole scope; crawls and
 * page refreshes need it. `failed` when a record failed its re-checks and nothing else covers the scope.
 */
export type WebsiteVerification = { status: 'verified' | 'unverified' | 'failed'; verified: boolean; missing: string[] }

export type Website = {
  projectId: string
  clientId: string
  clientName: string | null
  /** Null when the client row isn't visible (a project transaction that didn't open client scope). */
  clientStatus: ClientStatus | null
  name: string
  contactName: string | null
  contactEmail: string | null
  websiteUrl: string
  websiteHost: string
  includeSubdomains: boolean
  status: WebsiteStatus
  allowedOrigins: string[]
  aiConfig: AiConfig
  indexingConfig: IndexingConfig
  retrievalConfig: RetrievalConfig
  widgetConfig: WidgetConfig
  quotaMonthlyRequests: number | null
  quotaMonthlyTokens: number | null
  quotaSoftPct: number
  storeAnswers: boolean
  hasOwnAiKey: boolean
  activeEmbeddingSpace: number
  reembedTargetSpace: number | null
  logRetentionDays: number
  verification: WebsiteVerification
  deletedWithClient: boolean
  deletedAt: string | null
  hardDeleteAfter: string | null
  createdAt: string
  updatedAt: string
}

type WebsiteRow = {
  project_id: string
  client_id: string
  client_name: string | null
  client_status: ClientStatus | null
  name: string
  contact_name: string | null
  contact_email: string | null
  website_url: string
  website_host: string
  include_subdomains: boolean
  status: WebsiteStatus
  allowed_origins: string[]
  ai_config: unknown
  indexing_config: unknown
  retrieval_config: unknown
  widget_config: unknown
  quota_monthly_requests: number | null
  quota_monthly_tokens: string | null
  quota_soft_pct: number
  store_answers: boolean
  has_own_ai_key: boolean
  active_embedding_space: number
  reembed_target_space: number | null
  log_retention_days: number
  verified_records: CoveringRecord[]
  verification_failed: boolean
  deleted_with_client: boolean
  deleted_at: Date | null
  hard_delete_after: Date | null
  created_at: Date
  updated_at: Date
}

// Never select byo_ai_key_enc: encrypted secrets are read only by the code that uses them.
const COLUMNS = `w.project_id, w.client_id, c.name AS client_name, c.status AS client_status, w.name, w.contact_name, w.contact_email,
  w.website_url, w.website_host, w.include_subdomains, w.status, w.allowed_origins, w.ai_config, w.indexing_config, w.retrieval_config, w.widget_config,
  w.quota_monthly_requests, w.quota_monthly_tokens::text, w.quota_soft_pct, w.store_answers, (w.byo_ai_key_enc IS NOT NULL) AS has_own_ai_key,
  w.active_embedding_space, w.reembed_target_space, w.log_retention_days, w.deleted_with_client, w.deleted_at, w.hard_delete_after,
  w.created_at, w.updated_at,
  (SELECT coalesce(json_agg(json_build_object('host', v.host, 'method', v.method, 'coversSubdomains', v.covers_subdomains, 'matchedRecord', v.matched_record)), '[]')
     FROM rag_domain_verifications v WHERE v.project_id = w.project_id AND v.status = 'verified') AS verified_records,
  EXISTS (SELECT 1 FROM rag_domain_verifications v WHERE v.project_id = w.project_id AND v.status = 'failed') AS verification_failed`

/** SELECT of website rows from `source` (a table or a CTE named in the statement), with the owning client. */
const selectFrom = (source: string) => `SELECT ${COLUMNS} FROM ${source} w LEFT JOIN rag_clients c ON c.client_id = w.client_id`

/**
 * Stored settings are read leniently: a key this code doesn't know is dropped, not refused. During an upgrade, the
 * previous release (a worker not yet restarted) reads rows the new release wrote; refusing them would stop its every
 * job. Writes still go through the strict schemas, so nothing unknown is ever stored by mistake.
 */
const stored = {
  ai: aiConfigSchema.strip(),
  indexing: indexingConfigSchema.strip(),
  retrieval: retrievalConfigSchema.strip(),
  widget: widgetConfigSchema.strip(),
}

function toWebsite(r: WebsiteRow): Website {
  const indexingConfig = stored.indexing.parse(r.indexing_config)
  const cov = coverage({ websiteHost: r.website_host, includeSubdomains: r.include_subdomains, indexingConfig }, r.verified_records)
  return {
    projectId: r.project_id,
    clientId: r.client_id,
    clientName: r.client_name,
    clientStatus: r.client_status,
    name: r.name,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    websiteUrl: r.website_url,
    websiteHost: r.website_host,
    includeSubdomains: r.include_subdomains,
    status: r.status,
    allowedOrigins: r.allowed_origins,
    aiConfig: stored.ai.parse(r.ai_config),
    indexingConfig,
    retrievalConfig: stored.retrieval.parse(r.retrieval_config),
    widgetConfig: stored.widget.parse(r.widget_config),
    quotaMonthlyRequests: r.quota_monthly_requests,
    quotaMonthlyTokens: r.quota_monthly_tokens === null ? null : Number(r.quota_monthly_tokens),
    quotaSoftPct: r.quota_soft_pct,
    storeAnswers: r.store_answers,
    hasOwnAiKey: r.has_own_ai_key,
    activeEmbeddingSpace: r.active_embedding_space,
    reembedTargetSpace: r.reembed_target_space,
    logRetentionDays: r.log_retention_days,
    verification: { status: cov.verified ? 'verified' : r.verification_failed ? 'failed' : 'unverified', verified: cov.verified, missing: cov.missing },
    deletedWithClient: r.deleted_with_client,
    deletedAt: r.deleted_at?.toISOString() ?? null,
    hardDeleteAfter: r.hard_delete_after?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }
}

/** Whether search may be served: both the website and its client are active. */
export const canServe = (w: Pick<Website, 'status' | 'clientStatus'>) => w.status === 'active' && w.clientStatus === 'active'

/** Whether crawling and indexing may run: an active website of an active or not-yet-live (pending) client. */
export const canIndex = (w: Pick<Website, 'status' | 'clientStatus'>) => w.status === 'active' && (w.clientStatus === 'active' || w.clientStatus === 'pending')

/** Whether crawls and page refreshes may run: indexing is allowed and the domain is verified (ADR-036). */
export const canCrawl = (w: Pick<Website, 'status' | 'clientStatus' | 'verification'>) => canIndex(w) && w.verification.verified

/** Whether the website or its client is scheduled for deletion (crawls are cancelled, not paused). */
export const isBeingDeleted = (w: Pick<Website, 'status' | 'clientStatus'>) => w.status === 'pending_deletion' || w.clientStatus === 'pending_deletion'

export type NewWebsite = {
  clientId: string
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

export async function insertWebsite(db: PlatformDb, w: NewWebsite): Promise<Website> {
  const { rows } = await db.query<WebsiteRow>(
    `WITH ins AS (
       INSERT INTO rag_websites (client_id, name, contact_name, contact_email, website_url, website_host, include_subdomains, allowed_origins,
         ai_config, indexing_config, retrieval_config, quota_monthly_requests, quota_monthly_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *)
     ${selectFrom('ins')}`,
    [
      w.clientId,
      w.name,
      w.contactName ?? null,
      w.contactEmail ?? null,
      w.websiteUrl,
      w.websiteHost,
      w.includeSubdomains ?? false,
      w.allowedOrigins ?? [],
      w.aiConfig ?? {},
      w.indexingConfig ?? {},
      w.retrievalConfig ?? {},
      w.quotaMonthlyRequests ?? null,
      w.quotaMonthlyTokens ?? null,
    ],
  )
  return toWebsite(rows[0]!)
}

export type WebsiteListFilter = { clientId?: string; status?: WebsiteStatus; q?: string; limit: number; offset: number }

export async function listWebsites(db: PlatformDb, f: WebsiteListFilter): Promise<{ items: Website[]; total: number }> {
  const where: string[] = []
  const values: unknown[] = []
  if (f.clientId) {
    values.push(f.clientId)
    where.push(`w.client_id = $${values.length}`)
  }
  if (f.status) {
    values.push(f.status)
    where.push(`w.status = $${values.length}`)
  }
  if (f.q) {
    values.push(`%${f.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`)
    where.push(`(w.name ILIKE $${values.length} OR w.website_url ILIKE $${values.length} OR c.name ILIKE $${values.length})`)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM rag_websites w LEFT JOIN rag_clients c ON c.client_id = w.client_id ${whereSql}`,
    values,
  )
  values.push(f.limit, f.offset)
  const { rows } = await db.query<WebsiteRow>(
    `${selectFrom('rag_websites')} ${whereSql} ORDER BY w.created_at DESC, w.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  )
  return { items: rows.map(toWebsite), total: Number(total.rows[0]!.n) }
}

export async function getWebsite(db: PlatformDb | ProjectDb, projectId: string, opts: { forUpdate?: boolean } = {}): Promise<Website | null> {
  const { rows } = await db.query<WebsiteRow>(`${selectFrom('rag_websites')} WHERE w.project_id = $1 ${opts.forUpdate ? 'FOR UPDATE OF w' : ''}`, [projectId])
  return rows[0] ? toWebsite(rows[0]) : null
}

/** The authenticated website's own record, with its client's status (opens client scope for this transaction). */
export async function getOwnWebsite(db: ProjectDb): Promise<Website | null> {
  await ensureClientScope(db)
  const { rows } = await db.query<WebsiteRow>(`${selectFrom('rag_websites')} WHERE w.project_id = $1`, [db.ctx.projectId])
  return rows[0] ? toWebsite(rows[0]) : null
}

export type WebsitePatch = Partial<Omit<NewWebsite, 'websiteHost' | 'clientId'>> & { websiteHost?: string; storeAnswers?: boolean; quotaSoftPct?: number; widgetConfig?: WidgetConfig }

const PATCH_COLUMNS: Record<keyof WebsitePatch, string> = {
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
  widgetConfig: 'widget_config',
  quotaMonthlyRequests: 'quota_monthly_requests',
  quotaMonthlyTokens: 'quota_monthly_tokens',
  quotaSoftPct: 'quota_soft_pct',
  storeAnswers: 'store_answers',
}

export async function updateWebsite(db: PlatformDb | ProjectDb, projectId: string, patch: WebsitePatch): Promise<Website | null> {
  const sets: string[] = []
  const values: unknown[] = [projectId]
  for (const [key, value] of Object.entries(patch) as [keyof WebsitePatch, unknown][]) {
    if (value === undefined) continue
    values.push(value)
    sets.push(`${PATCH_COLUMNS[key]} = $${values.length}`)
  }
  if (sets.length === 0) return getWebsite(db, projectId)
  const { rows } = await db.query<WebsiteRow>(
    `WITH upd AS (UPDATE rag_websites SET ${sets.join(', ')}, updated_at = now() WHERE project_id = $1 AND deleted_at IS NULL RETURNING *)
     ${selectFrom('upd')}`,
    values,
  )
  return rows[0] ? toWebsite(rows[0]) : null
}

export async function setWebsiteStatus(db: PlatformDb, projectId: string, status: 'active' | 'inactive'): Promise<Website | null> {
  const { rows } = await db.query<WebsiteRow>(
    `WITH upd AS (UPDATE rag_websites SET status = $2, updated_at = now() WHERE project_id = $1 AND deleted_at IS NULL RETURNING *)
     ${selectFrom('upd')}`,
    [projectId, status],
  )
  return rows[0] ? toWebsite(rows[0]) : null
}

export async function markWebsiteDeleted(db: PlatformDb, projectId: string, graceDays: number, opts: { withClient?: boolean } = {}): Promise<Website | null> {
  const { rows } = await db.query<WebsiteRow>(
    `WITH upd AS (
       UPDATE rag_websites
       SET status_before_deletion = status, status = 'pending_deletion', deleted_at = now(), deleted_with_client = $3,
           hard_delete_after = now() + make_interval(days => $2), updated_at = now()
       WHERE project_id = $1 AND deleted_at IS NULL
       RETURNING *)
     ${selectFrom('upd')}`,
    [projectId, graceDays, opts.withClient ?? false],
  )
  return rows[0] ? toWebsite(rows[0]) : null
}

/** Undo a soft delete during the grace period. Fails if another live website has since taken the URL. */
export async function restoreWebsite(db: PlatformDb, projectId: string): Promise<Website | null> {
  const { rows } = await db.query<WebsiteRow>(
    `WITH upd AS (
       UPDATE rag_websites
       SET status = coalesce(status_before_deletion, 'inactive'), status_before_deletion = NULL, deleted_at = NULL,
           hard_delete_after = NULL, deleted_with_client = false, updated_at = now()
       WHERE project_id = $1 AND deleted_at IS NOT NULL AND hard_delete_after > now()
       RETURNING *)
     ${selectFrom('upd')}`,
    [projectId],
  )
  return rows[0] ? toWebsite(rows[0]) : null
}

/** Live (not deleted) websites of a client. */
export async function countLiveWebsites(db: PlatformDb, clientId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_websites WHERE client_id = $1 AND deleted_at IS NULL`, [clientId])
  return rows[0]!.n
}

export async function websiteIdsOfClient(db: PlatformDb, clientId: string, opts: { live?: boolean; deletedWithClient?: boolean } = {}): Promise<string[]> {
  const { rows } = await db.query<{ project_id: string }>(
    `SELECT project_id FROM rag_websites WHERE client_id = $1
       AND ($2::boolean IS NULL OR (deleted_at IS NULL) = $2)
       AND ($3::boolean IS NULL OR deleted_with_client = $3)
     ORDER BY id`,
    [clientId, opts.live ?? null, opts.deletedWithClient ?? null],
  )
  return rows.map((r) => r.project_id)
}

export async function listWebsitesDueForHardDelete(db: PlatformDb, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ project_id: string }>(
    `SELECT project_id FROM rag_websites WHERE deleted_at IS NOT NULL AND hard_delete_after <= now() ORDER BY hard_delete_after LIMIT $1`,
    [limit],
  )
  return rows.map((r) => r.project_id)
}

/**
 * Every rag_* table holding per-website data, children first. Each later phase adds its tables here; the integration
 * test "hard delete covers every project table" fails if a table with a project_id column is missing from this list.
 * rag_audit_logs is deliberately absent: the deletion record must survive (ADR-013).
 */
export const PROJECT_TABLES_DELETE_ORDER = [
  'rag_page_refresh_requests',
  'rag_domain_verifications',
  'rag_webhook_nonces',
  'rag_cms_sync_requests',
  'rag_cms_sync_runs',
  'rag_crawl_urls',
  'rag_crawl_jobs',
  'rag_document_chunks',
  'rag_document_versions',
  'rag_documents',
  'rag_content_sources',
  'rag_search_feedback',
  'rag_search_logs',
  'rag_usage_counters',
  'rag_usage_events',
  'rag_usage_daily',
  'rag_search_daily',
  'rag_credentials',
  'rag_websites',
] as const

/** Vector tables of every registered embedding space (names validated against a strict pattern). */
export async function vectorTables(db: PlatformDb): Promise<string[]> {
  const { rows } = await db.query<{ table_name: string }>(`SELECT table_name FROM rag_embedding_spaces ORDER BY id`)
  return rows.map((r) => {
    if (!/^rag_chunk_vectors_s[0-9]{1,3}$/.test(r.table_name)) throw new Error('invalid embedding space table')
    return r.table_name
  })
}

export async function hardDeleteWebsiteData(db: PlatformDb, projectId: string): Promise<Record<string, number>> {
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
