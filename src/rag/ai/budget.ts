import { z } from 'zod'

import { getPool } from '../db/pool'
import { consumeRateLimit } from '../http/rateLimit'
import { log } from '../logging/logger'

/**
 * Platform-wide budget for the embedding provider, shared by every worker through Postgres, so the combined load of
 * all clients stays under the provider's limits (section 9 "global limit"). Defaults sit under the account's Cohere
 * Embed v4 quota on Bedrock (2,000 requests/min, 300k tokens/min) with headroom; Bedrock has no daily quota, so the
 * daily figure is a cost guard. Set the AI_EMBED_* variables when the account's limits differ (the Gemini free tier
 * was 90 / 25,000 / 950).
 */

export type EmbedBudget = { requestsPerMinute: number; tokensPerMinute: number; requestsPerDay: number }

export const DEFAULT_EMBED_BUDGET: EmbedBudget = { requestsPerMinute: 1500, tokensPerMinute: 240_000, requestsPerDay: 50_000 }

const budgetEnv = z.object({
  AI_EMBED_RPM: z.coerce.number().int().min(1).max(1_000_000).default(DEFAULT_EMBED_BUDGET.requestsPerMinute),
  AI_EMBED_TPM: z.coerce.number().int().min(1).max(100_000_000).default(DEFAULT_EMBED_BUDGET.tokensPerMinute),
  AI_EMBED_RPD: z.coerce.number().int().min(1).max(100_000_000).default(DEFAULT_EMBED_BUDGET.requestsPerDay),
})

/** The budget from AI_EMBED_RPM / AI_EMBED_TPM / AI_EMBED_RPD, defaulting to DEFAULT_EMBED_BUDGET. */
export function embedBudgetFromEnv(env: Record<string, string | undefined> = process.env): EmbedBudget {
  const clean = Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('AI_EMBED_') && v))
  const e = budgetEnv.parse(clean)
  return { requestsPerMinute: e.AI_EMBED_RPM, tokensPerMinute: e.AI_EMBED_TPM, requestsPerDay: e.AI_EMBED_RPD }
}

export type BudgetDecision = { ok: true } | { ok: false; retryAfterSeconds: number; reason: string }

/** Reserves one request and `tokens` estimated tokens. Over budget → wait `retryAfterSeconds`. */
export async function reserveEmbedBudget(tokens: number, budget: EmbedBudget = embedBudgetFromEnv()): Promise<BudgetDecision> {
  const perMinute = await consumeRateLimit('global:embed:requests', budget.requestsPerMinute, 60)
  if (!perMinute.allowed) return { ok: false, retryAfterSeconds: perMinute.retryAfterSeconds, reason: 'requests per minute' }
  const perDay = await consumeRateLimit('global:embed:requests:day', budget.requestsPerDay, 86_400)
  if (!perDay.allowed) return { ok: false, retryAfterSeconds: perDay.retryAfterSeconds, reason: 'requests per day' }

  // Token budget: add this request's tokens to the current minute's counter in one statement.
  const { rows } = await getPool().query<{ count: number; reset_in: number }>(
    `WITH w AS (SELECT to_timestamp(floor(extract(epoch FROM now()) / 60) * 60) AS start)
     INSERT INTO rag_rate_limits (bucket_key, window_start, count) SELECT 'global:embed:tokens', w.start, $1 FROM w
     ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = rag_rate_limits.count + $1
     RETURNING count, ceil(extract(epoch FROM (window_start + interval '60 seconds') - now()))::int AS reset_in`,
    [tokens],
  )
  const row = rows[0]!
  // A single request larger than the whole budget is still let through once per window.
  if (row.count > budget.tokensPerMinute && row.count !== tokens) return { ok: false, retryAfterSeconds: Math.max(1, row.reset_in), reason: 'tokens per minute' }
  return { ok: true }
}

/** An optional per-client daily cap from the environment, or `fallback`. */
export function projectDailyCap(raw: string | undefined, fallback: number): number {
  return z.coerce.number().int().min(1).max(100_000_000).optional().parse(raw || undefined) ?? Math.max(1, fallback)
}

/**
 * Indexing: one client (company) may use at most AI_INDEX_CLIENT_RPD embedding requests a day (default half the
 * platform's daily budget, PLAN_V2 §10), so one client's pages, or a flood of its site webhooks, can't stall
 * every other client's indexing. Platform-driven re-embedding (a model change) doesn't count.
 */
export async function reserveIndexShare(clientId: string, budget: EmbedBudget = embedBudgetFromEnv(), env: Record<string, string | undefined> = process.env): Promise<BudgetDecision> {
  const share = await consumeRateLimit(`client:${clientId}:embed:index:day`, projectDailyCap(env.AI_INDEX_CLIENT_RPD, Math.ceil(budget.requestsPerDay / 2)), 86_400)
  return share.allowed ? { ok: true } : { ok: false, retryAfterSeconds: share.retryAfterSeconds, reason: 'client indexing share per day' }
}

/**
 * Search queries share the embedding budget with indexing. All queries together may use at most half of the daily
 * requests, and one client (all its websites) at most AI_QUERY_CLIENT_RPD, default a tenth. A flood of searches on
 * public keys then can't stop indexing, or every other client's search, for the rest of the day (ADR-030, Phase 8).
 * AI_QUERY_PROJECT_RPD is the older name, still read.
 */
export async function reserveQueryEmbedBudget(clientId: string, tokens: number, budget: EmbedBudget = embedBudgetFromEnv(), env: Record<string, string | undefined> = process.env): Promise<BudgetDecision> {
  const share = projectDailyCap(env.AI_QUERY_CLIENT_RPD || env.AI_QUERY_PROJECT_RPD, Math.ceil(budget.requestsPerDay / 10))
  const mine = await consumeRateLimit(`client:${clientId}:embed:query:day`, share, 86_400)
  if (!mine.allowed) return { ok: false, retryAfterSeconds: mine.retryAfterSeconds, reason: 'client query share per day' }
  const all = await consumeRateLimit('global:embed:query:day', Math.max(1, Math.ceil(budget.requestsPerDay / 2)), 86_400)
  if (!all.allowed) {
    log.error('platform search-query embedding budget used up for the day', { event: 'ai_budget_exhausted', budget: 'embed_query', requestsPerDay: budget.requestsPerDay })
    return { ok: false, retryAfterSeconds: all.retryAfterSeconds, reason: 'query share per day' }
  }
  return reserveEmbedBudget(tokens, budget)
}
