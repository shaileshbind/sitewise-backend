import type { AnyDb, PlatformDb } from '../tx'

/** rag_plans: platform-wide plan tiers. Readable from every scope (they hold no client data); written by admins only. */

export type OverQuota = 'reject' | 'throttle'

export type Plan = {
  id: number
  code: string
  name: string
  monthlySearches: number | null
  monthlyTokens: number | null
  maxWebsites: number | null
  maxPagesPerWebsite: number | null
  minRecrawlHours: number
  allowedChatModels: string[]
  overQuota: OverQuota
  throttlePerMinute: number
  keyRpmSecret: number
  keyRpmBrowser: number
  softAlertPct: number
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

type PlanRow = {
  id: number
  code: string
  name: string
  monthly_searches: number | null
  monthly_tokens: string | null
  max_websites: number | null
  max_pages_per_website: number | null
  min_recrawl_hours: number
  allowed_chat_models: string[]
  over_quota: OverQuota
  throttle_per_minute: number
  key_rpm_secret: number
  key_rpm_browser: number
  soft_alert_pct: number
  archived_at: Date | null
  created_at: Date
  updated_at: Date
}

const COLUMNS = `id, code, name, monthly_searches, monthly_tokens::text, max_websites, max_pages_per_website, min_recrawl_hours,
  allowed_chat_models, over_quota, throttle_per_minute, key_rpm_secret, key_rpm_browser, soft_alert_pct, archived_at, created_at, updated_at`

export function toPlan(r: PlanRow): Plan {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    monthlySearches: r.monthly_searches,
    monthlyTokens: r.monthly_tokens === null ? null : Number(r.monthly_tokens),
    maxWebsites: r.max_websites,
    maxPagesPerWebsite: r.max_pages_per_website,
    minRecrawlHours: r.min_recrawl_hours,
    allowedChatModels: r.allowed_chat_models,
    overQuota: r.over_quota,
    throttlePerMinute: r.throttle_per_minute,
    keyRpmSecret: r.key_rpm_secret,
    keyRpmBrowser: r.key_rpm_browser,
    softAlertPct: r.soft_alert_pct,
    archivedAt: r.archived_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }
}

export async function listPlans(db: AnyDb, opts: { includeArchived?: boolean } = {}): Promise<Plan[]> {
  const { rows } = await db.query<PlanRow>(`SELECT ${COLUMNS} FROM rag_plans ${opts.includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY id`)
  return rows.map(toPlan)
}

export async function getPlan(db: AnyDb, id: number): Promise<Plan | null> {
  const { rows } = await db.query<PlanRow>(`SELECT ${COLUMNS} FROM rag_plans WHERE id = $1`, [id])
  return rows[0] ? toPlan(rows[0]) : null
}

export async function getPlanByCode(db: AnyDb, code: string): Promise<Plan | null> {
  const { rows } = await db.query<PlanRow>(`SELECT ${COLUMNS} FROM rag_plans WHERE code = $1`, [code])
  return rows[0] ? toPlan(rows[0]) : null
}

export type PlanInput = {
  code: string
  name: string
  monthlySearches: number | null
  monthlyTokens: number | null
  maxWebsites: number | null
  maxPagesPerWebsite: number | null
  minRecrawlHours: number
  allowedChatModels: string[]
  overQuota: OverQuota
  throttlePerMinute: number
  keyRpmSecret: number
  keyRpmBrowser: number
  softAlertPct: number
}

const PLAN_COLUMNS: Record<keyof PlanInput, string> = {
  code: 'code',
  name: 'name',
  monthlySearches: 'monthly_searches',
  monthlyTokens: 'monthly_tokens',
  maxWebsites: 'max_websites',
  maxPagesPerWebsite: 'max_pages_per_website',
  minRecrawlHours: 'min_recrawl_hours',
  allowedChatModels: 'allowed_chat_models',
  overQuota: 'over_quota',
  throttlePerMinute: 'throttle_per_minute',
  keyRpmSecret: 'key_rpm_secret',
  keyRpmBrowser: 'key_rpm_browser',
  softAlertPct: 'soft_alert_pct',
}

export async function insertPlan(db: PlatformDb, p: PlanInput): Promise<Plan> {
  const keys = Object.keys(PLAN_COLUMNS) as (keyof PlanInput)[]
  const { rows } = await db.query<PlanRow>(
    `INSERT INTO rag_plans (${keys.map((k) => PLAN_COLUMNS[k]).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING ${COLUMNS}`,
    keys.map((k) => p[k]),
  )
  return toPlan(rows[0]!)
}

export async function updatePlan(db: PlatformDb, id: number, patch: Partial<PlanInput> & { archived?: boolean }): Promise<Plan | null> {
  const sets: string[] = []
  const values: unknown[] = [id]
  for (const [key, value] of Object.entries(patch) as [keyof PlanInput | 'archived', unknown][]) {
    if (value === undefined) continue
    if (key === 'archived') {
      sets.push(value ? 'archived_at = coalesce(archived_at, now())' : 'archived_at = NULL')
      continue
    }
    values.push(value)
    sets.push(`${PLAN_COLUMNS[key]} = $${values.length}`)
  }
  if (sets.length === 0) return getPlan(db, id)
  const { rows } = await db.query<PlanRow>(`UPDATE rag_plans SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, values)
  return rows[0] ? toPlan(rows[0]) : null
}
