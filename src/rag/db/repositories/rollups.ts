import type { PlatformDb } from '../tx'

/**
 * Daily roll-ups (PLAN_V2 §13, ADR-050): rag_usage_events → rag_usage_daily and rag_search_logs (+ feedback) →
 * rag_search_daily, per UTC day. A day is recomputed from scratch (delete + insert under a per-day advisory lock), so
 * running it again is harmless and the hourly job and an on-demand refresh can't collide.
 *
 * Cost is stored in micro-dollars: tokens × USD per million tokens. It uses the model price in force on that day,
 * else the AI_PRICE_* fallback. Reported and estimated input tokens are priced alike but kept apart, so the
 * dashboard can mark estimates.
 */

export type Fallback = { inputPer1M: number; outputPer1M: number }

/** UTC bounds of a day, as SQL that turns the $n date parameter into timestamptz. */
const dayStart = (n: number) => `(($${n}::date)::timestamp AT TIME ZONE 'UTC')`
const dayEnd = (n: number) => `((($${n}::date) + 1)::timestamp AT TIME ZONE 'UTC')`

async function lockDay(db: PlatformDb, day: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(7421, ($1::date - DATE '2000-01-01'))`, [day])
}

/** Recomputes one day of usage: requests, reported and estimated tokens, unreported requests and cost. */
export async function rollupUsageDay(db: PlatformDb, day: string, fallback: Fallback): Promise<number> {
  await lockDay(db, day)
  await db.query(`DELETE FROM rag_usage_daily WHERE day = $1`, [day])
  const r = await db.query(
    `INSERT INTO rag_usage_daily (project_id, client_id, day, kind, provider, model, credential_id, via, requests, input_tokens, output_tokens,
                                  estimated_input_tokens, unreported_requests, cost_micros)
     SELECT e.project_id, w.client_id, $1::date, e.kind, e.provider, e.model, coalesce(e.credential_id, 0), coalesce(e.via, 'unknown'),
            sum(e.requests), sum(coalesce(e.input_tokens, 0)), sum(coalesce(e.output_tokens, 0)), sum(coalesce(e.estimated_input_tokens, 0)),
            coalesce(sum(e.requests) FILTER (WHERE e.input_tokens IS NULL), 0), 0
     FROM rag_usage_events e JOIN rag_websites w ON w.project_id = e.project_id
     WHERE e.created_at >= ${dayStart(1)} AND e.created_at < ${dayEnd(1)}
     GROUP BY e.project_id, w.client_id, e.kind, e.provider, e.model, coalesce(e.credential_id, 0), coalesce(e.via, 'unknown')`,
    [day],
  )
  await recomputeCosts(db, { from: day, to: day }, fallback)
  return r.rowCount ?? 0
}

/** Re-prices stored days (after a price change, or for one day's roll-up). */
export async function recomputeCosts(db: PlatformDb, range: { from: string; to?: string; provider?: string; model?: string }, fallback: Fallback): Promise<number> {
  const r = await db.query(
    `UPDATE rag_usage_daily d SET cost_micros = round(
        (d.input_tokens + d.estimated_input_tokens) * coalesce(p.input_usd_per_1m, $5) + d.output_tokens * coalesce(p.output_usd_per_1m, $6))::bigint
     FROM rag_usage_daily k
     LEFT JOIN LATERAL (
       SELECT input_usd_per_1m, output_usd_per_1m FROM rag_model_prices mp
       WHERE mp.provider = k.provider AND mp.model = k.model AND mp.effective_from <= k.day
       ORDER BY mp.effective_from DESC LIMIT 1) p ON true
     WHERE d.project_id = k.project_id AND d.day = k.day AND d.kind = k.kind AND d.provider = k.provider AND d.model = k.model
       AND d.credential_id = k.credential_id AND d.via = k.via
       AND k.day >= $1::date AND ($2::date IS NULL OR k.day <= $2::date)
       AND ($3::text IS NULL OR k.provider = $3) AND ($4::text IS NULL OR k.model = $4)`,
    [range.from, range.to ?? null, range.provider ?? null, range.model ?? null, fallback.inputPer1M, fallback.outputPer1M],
  )
  return r.rowCount ?? 0
}

/**
 * Recomputes one day of search outcomes, feedback and latency, for websites whose search logs still cover the
 * whole day (log retention): a day already partly pruned keeps the figures computed while its logs existed.
 */
export async function rollupSearchDay(db: PlatformDb, day: string): Promise<number> {
  await lockDay(db, day)
  const covered = `${dayStart(1)} >= now() - make_interval(days => w.log_retention_days)`
  await db.query(`DELETE FROM rag_search_daily d USING rag_websites w WHERE d.project_id = w.project_id AND d.day = $1 AND ${covered}`, [day])
  const r = await db.query(
    `INSERT INTO rag_search_daily (project_id, client_id, day, credential_id, channel, answered, no_answer, errors, feedback_up, feedback_down, latency_p50_ms, latency_p95_ms)
     SELECT l.project_id, w.client_id, $1::date, coalesce(l.credential_id, 0), l.channel,
            count(*) FILTER (WHERE l.status = 'answered'), count(*) FILTER (WHERE l.status = 'no_answer'), count(*) FILTER (WHERE l.status = 'error'),
            count(f.rating) FILTER (WHERE f.rating = 1), count(f.rating) FILTER (WHERE f.rating = -1),
            round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.latency_ms))::int, round(percentile_cont(0.95) WITHIN GROUP (ORDER BY l.latency_ms))::int
     FROM rag_search_logs l
       JOIN rag_websites w ON w.project_id = l.project_id
       LEFT JOIN rag_search_feedback f ON f.project_id = l.project_id AND f.request_id = l.request_id
     WHERE l.created_at >= ${dayStart(1)} AND l.created_at < ${dayEnd(1)} AND ${covered}
     GROUP BY l.project_id, w.client_id, coalesce(l.credential_id, 0), l.channel`,
    [day],
  )
  return r.rowCount ?? 0
}

/** UTC date string of `now` minus `daysAgo` days. */
export function utcDay(daysAgo = 0, now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
  return d.toISOString().slice(0, 10)
}

/** Days from the oldest raw row to today, at most `maxDays`, oldest first (backfill of an empty roll-up table). */
export async function daysToBackfill(db: PlatformDb, table: 'rag_usage_events' | 'rag_search_logs', maxDays = 400): Promise<string[]> {
  const { rows } = await db.query<{ first: string | null }>(`SELECT to_char(min(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS first FROM ${table}`)
  if (!rows[0]!.first) return []
  const days: string[] = []
  const today = utcDay()
  for (let i = maxDays - 1; i >= 0; i--) {
    const d = utcDay(i)
    if (d >= rows[0]!.first && d <= today) days.push(d)
  }
  return days
}

export async function rollupIsEmpty(db: PlatformDb, table: 'rag_usage_daily' | 'rag_search_daily'): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM ${table} LIMIT 1`)
  return rows.length === 0
}
