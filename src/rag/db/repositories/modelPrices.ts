import type { PlatformDb } from '../tx'

/** USD per million tokens per provider and model from a date (PLAN_V2 §13). Platform scope only (RLS). */

export type ModelPrice = {
  provider: string
  model: string
  effectiveFrom: string
  inputUsdPer1M: number
  outputUsdPer1M: number
  createdBy: string
  createdAt: string
}

type Row = { provider: string; model: string; effective_from: string; input_usd_per_1m: string; output_usd_per_1m: string; created_by: string; created_at: Date }

const toPrice = (r: Row): ModelPrice => ({
  provider: r.provider,
  model: r.model,
  effectiveFrom: r.effective_from,
  inputUsdPer1M: Number(r.input_usd_per_1m),
  outputUsdPer1M: Number(r.output_usd_per_1m),
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
})

export async function listModelPrices(db: PlatformDb): Promise<ModelPrice[]> {
  const { rows } = await db.query<Row>(
    `SELECT provider, model, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, input_usd_per_1m::text, output_usd_per_1m::text, created_by, created_at
     FROM rag_model_prices ORDER BY provider, model, effective_from`,
  )
  return rows.map(toPrice)
}

/**
 * Replaces the whole price list. Returns the earliest day whose price may have changed (a removed, added or edited
 * row), so the caller re-prices stored roll-ups from there; null when nothing changed.
 */
export async function replaceModelPrices(
  db: PlatformDb,
  prices: { provider: string; model: string; effectiveFrom: string; inputUsdPer1M: number; outputUsdPer1M: number }[],
  createdBy: string,
): Promise<string | null> {
  const before = await listModelPrices(db)
  const key = (p: { provider: string; model: string; effectiveFrom: string }) => `${p.provider}\n${p.model}\n${p.effectiveFrom}`
  const same = (a: { inputUsdPer1M: number; outputUsdPer1M: number }, b: { inputUsdPer1M: number; outputUsdPer1M: number }) =>
    a.inputUsdPer1M === b.inputUsdPer1M && a.outputUsdPer1M === b.outputUsdPer1M
  const old = new Map(before.map((p) => [key(p), p]))
  const next = new Map(prices.map((p) => [key(p), p]))
  const changed = [
    ...before.filter((p) => !next.has(key(p))),
    ...prices.filter((p) => !old.has(key(p)) || !same(old.get(key(p))!, p)),
  ].map((p) => p.effectiveFrom)
  if (changed.length === 0) return null

  await db.query(`DELETE FROM rag_model_prices`)
  for (const p of prices) {
    const kept = old.get(key(p))
    await db.query(
      `INSERT INTO rag_model_prices (provider, model, effective_from, input_usd_per_1m, output_usd_per_1m, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [p.provider, p.model, p.effectiveFrom, p.inputUsdPer1M, p.outputUsdPer1M, kept && same(kept, p) ? kept.createdBy : createdBy, kept && same(kept, p) ? kept.createdAt : new Date()],
    )
  }
  return changed.sort()[0]!
}

/** Provider and model pairs that have usage (rolled up, or in the last two days), so the settings page can offer them. */
export async function usedModels(db: PlatformDb): Promise<{ provider: string; model: string; lastUsedDay: string }[]> {
  const { rows } = await db.query<{ provider: string; model: string; last_used_day: string }>(
    `SELECT provider, model, to_char(max(day), 'YYYY-MM-DD') AS last_used_day FROM (
       SELECT provider, model, day FROM rag_usage_daily
       UNION ALL
       SELECT provider, model, (created_at AT TIME ZONE 'UTC')::date FROM rag_usage_events WHERE created_at > now() - interval '2 days'
     ) u GROUP BY provider, model ORDER BY provider, model`,
  )
  return rows.map((r) => ({ provider: r.provider, model: r.model, lastUsedDay: r.last_used_day }))
}
