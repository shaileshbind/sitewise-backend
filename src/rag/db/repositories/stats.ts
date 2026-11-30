import { z } from 'zod'

import { currentPeriod } from './search'
import type { PlatformDb } from '../tx'

/** Read-only figures for the dashboard (platform scope, admins only). */

const priceEnv = z.object({
  AI_PRICE_INPUT_PER_1M: z.coerce.number().min(0).max(1000).default(0),
  AI_PRICE_OUTPUT_PER_1M: z.coerce.number().min(0).max(1000).default(0),
})

/** USD per million tokens, for the cost estimate. Defaults to 0 (free tier). */
export function tokenPrices(env: Record<string, string | undefined> = process.env) {
  const e = priceEnv.parse(Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('AI_PRICE_') && v)))
  return { inputPer1M: e.AI_PRICE_INPUT_PER_1M, outputPer1M: e.AI_PRICE_OUTPUT_PER_1M }
}

export type UsageSummary = {
  period: string
  requests: number
  /** Reported by the provider. */
  inputTokens: number
  outputTokens: number
  /** Our estimate, for calls whose provider didn't report input tokens (shown with "≈"). */
  estimatedInputTokens: number
  byKind: Record<string, { requests: number; inputTokens: number; outputTokens: number; estimatedInputTokens: number }>
  estimatedCostUsd: number
}

/**
 * This month's usage, live from the raw events. Cost uses each call's model price in force that day
 * (rag_model_prices), else the AI_PRICE_* fallback; estimated input tokens are priced like reported ones.
 */
async function usage(db: PlatformDb, projectId: string | null): Promise<UsageSummary> {
  const period = currentPeriod()
  const p = tokenPrices()
  const { rows } = await db.query<{ kind: string; requests: string; input_tokens: string; output_tokens: string; estimated_input_tokens: string; cost: string }>(
    `SELECT e.kind, sum(e.requests)::text AS requests, sum(coalesce(e.input_tokens, 0))::text AS input_tokens,
            sum(coalesce(e.output_tokens, 0))::text AS output_tokens, sum(coalesce(e.estimated_input_tokens, 0))::text AS estimated_input_tokens,
            sum((coalesce(e.input_tokens, 0) + coalesce(e.estimated_input_tokens, 0)) * coalesce(mp.input_usd_per_1m, $3)
                + coalesce(e.output_tokens, 0) * coalesce(mp.output_usd_per_1m, $4))::text AS cost
     FROM rag_usage_events e
     LEFT JOIN LATERAL (
       SELECT input_usd_per_1m, output_usd_per_1m FROM rag_model_prices m
       WHERE m.provider = e.provider AND m.model = e.model AND m.effective_from <= (e.created_at AT TIME ZONE 'UTC')::date
       ORDER BY m.effective_from DESC LIMIT 1) mp ON true
     WHERE e.created_at >= $1::date AND ($2::uuid IS NULL OR e.project_id = $2) GROUP BY e.kind`,
    [period, projectId, p.inputPer1M, p.outputPer1M],
  )
  const byKind: UsageSummary['byKind'] = {}
  const sum = { requests: 0, inputTokens: 0, outputTokens: 0, estimatedInputTokens: 0, cost: 0 }
  for (const r of rows) {
    const k = { requests: Number(r.requests), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), estimatedInputTokens: Number(r.estimated_input_tokens) }
    byKind[r.kind] = k
    sum.requests += k.requests
    sum.inputTokens += k.inputTokens
    sum.outputTokens += k.outputTokens
    sum.estimatedInputTokens += k.estimatedInputTokens
    sum.cost += Number(r.cost)
  }
  const { cost, ...totals } = sum
  return { period, ...totals, byKind, estimatedCostUsd: cost / 1_000_000 }
}

export async function platformOverview(db: PlatformDb) {
  const clients = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM rag_clients GROUP BY status`)
  const websites = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM rag_websites GROUP BY status`)
  const counts = await db.query<{
    documents: number
    indexed: number
    pending: number
    failed_documents: number
    chunks: number
    active_crawls: number
    failed_crawls: number
    failed_cms_runs: number
    active_credentials: number
    searches: number
  }>(`SELECT
      (SELECT count(*)::int FROM rag_documents) AS documents,
      (SELECT count(*)::int FROM rag_documents WHERE status = 'indexed') AS indexed,
      (SELECT count(*)::int FROM rag_documents WHERE status = 'pending') AS pending,
      (SELECT count(*)::int FROM rag_documents WHERE status = 'failed') AS failed_documents,
      (SELECT count(*)::int FROM rag_document_chunks) AS chunks,
      (SELECT count(*)::int FROM rag_crawl_jobs WHERE state IN ('queued', 'running', 'paused')) AS active_crawls,
      (SELECT count(*)::int FROM rag_crawl_jobs WHERE state = 'failed' AND created_at > now() - interval '30 days') AS failed_crawls,
      (SELECT count(*)::int FROM rag_cms_sync_runs WHERE state = 'failed' AND created_at > now() - interval '30 days') AS failed_cms_runs,
      (SELECT count(*)::int FROM rag_credentials WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
         AND (overlap_until IS NULL OR overlap_until > now())) AS active_credentials,
      (SELECT count(*)::int FROM rag_search_logs WHERE created_at >= $1::date) AS searches`, [currentPeriod()])
  const c = counts.rows[0]!
  const clientsByStatus: Record<string, number> = { pending: 0, active: 0, inactive: 0, suspended: 0, pending_deletion: 0 }
  for (const r of clients.rows) clientsByStatus[r.status] = r.n
  const websitesByStatus: Record<string, number> = { active: 0, inactive: 0, pending_deletion: 0 }
  for (const r of websites.rows) websitesByStatus[r.status] = r.n
  return {
    clients: { ...clientsByStatus, total: clients.rows.reduce((s, r) => s + r.n, 0) },
    websites: { ...websitesByStatus, total: websites.rows.reduce((s, r) => s + r.n, 0) },
    documents: { total: c.documents, indexed: c.indexed, pending: c.pending, failed: c.failed_documents },
    chunks: c.chunks,
    activeCrawls: c.active_crawls,
    failedJobs: { documents: c.failed_documents, crawls: c.failed_crawls, cmsRuns: c.failed_cms_runs },
    activeCredentials: c.active_credentials,
    searchesThisMonth: c.searches,
    usage: await usage(db, null),
  }
}

/** One website's usage this month against its own quotas. */
export async function websiteUsage(db: PlatformDb, projectId: string) {
  const counter = await db.query<{ requests: number; tokens: string; soft_alerted_at: Date | null }>(
    `SELECT requests, tokens::text, soft_alerted_at FROM rag_usage_counters WHERE project_id = $1 AND period = $2`,
    [projectId, currentPeriod()],
  )
  const searches = await db.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM rag_search_logs WHERE project_id = $1 AND created_at >= $2::date GROUP BY status`,
    [projectId, currentPeriod()],
  )
  const row = counter.rows[0]
  return {
    quota: { requests: row?.requests ?? 0, tokens: Number(row?.tokens ?? 0), softAlertedAt: row?.soft_alerted_at?.toISOString() ?? null },
    searches: Object.fromEntries(searches.rows.map((r) => [r.status, r.n])),
    usage: await usage(db, projectId),
  }
}
