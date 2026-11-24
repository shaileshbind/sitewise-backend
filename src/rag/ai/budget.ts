import { z } from 'zod'

import { getPool } from '../db/pool'
import { consumeRateLimit } from '../http/rateLimit'

/**
 * Platform-wide budget for the embedding provider, shared by every worker through Postgres, so the combined load of
 * all clients stays under the provider's limits (section 9 "global limit"). Defaults match the Gemini free tier
 * (~100 requests/min, ~30k tokens/min, ~1,000 requests/day) with headroom; set the AI_EMBED_* variables when the
 * account's limits differ.
 */

export type EmbedBudget = { requestsPerMinute: number; tokensPerMinute: number; requestsPerDay: number }

export const DEFAULT_EMBED_BUDGET: EmbedBudget = { requestsPerMinute: 90, tokensPerMinute: 25_000, requestsPerDay: 950 }

const budgetEnv = z.object({
  AI_EMBED_RPM: z.coerce.number().int().min(1).max(1_000_000).default(DEFAULT_EMBED_BUDGET.requestsPerMinute),
  AI_EMBED_TPM: z.coerce.number().int().min(1).max(100_000_000).default(DEFAULT_EMBED_BUDGET.tokensPerMinute),
  AI_EMBED_RPD: z.coerce.number().int().min(1).max(100_000_000).default(DEFAULT_EMBED_BUDGET.requestsPerDay),
})

/** The budget from AI_EMBED_RPM / AI_EMBED_TPM / AI_EMBED_RPD, defaulting to the Gemini free tier. */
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
