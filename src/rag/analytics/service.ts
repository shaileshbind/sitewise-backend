import { z } from 'zod'

import { crawlSchedule } from '../crawler/service'
import {
  analyticsBreakdown,
  analyticsSeries,
  problemCandidates,
  usageByKind,
  websiteIndexHealth,
  websiteQuestions,
  type AnalyticsScope,
  type DayRange,
} from '../db/repositories/analytics'
import { audit } from '../db/repositories/audit'
import { getClient } from '../db/repositories/clients'
import { listModelPrices, replaceModelPrices, usedModels } from '../db/repositories/modelPrices'
import { daysToBackfill, recomputeCosts, rollupIsEmpty, rollupSearchDay, rollupUsageDay, utcDay } from '../db/repositories/rollups'
import { tokenPrices } from '../db/repositories/stats'
import { getWebsite } from '../db/repositories/websites'
import { withPlatformTx, type PlatformDb } from '../db/tx'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'

/**
 * Usage roll-ups, analytics and model prices (PLAN_V2 §13–14; ADR-050). Platform administrators only; the hourly
 * roll-up runs as the system.
 */

const MAX_RANGE_DAYS = 400

/** `?from=YYYY-MM-DD&to=YYYY-MM-DD` or `?days=N` (default 30, ending today, UTC). */
export const rangeQuery = z
  .object({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    days: z.coerce.number().int().min(1).max(MAX_RANGE_DAYS).optional(),
  })
  .strict()

export function resolveRange(q: z.infer<typeof rangeQuery>, now = new Date()): DayRange {
  const to = q.to ?? utcDay(0, now)
  const from = q.from ?? utcDay((q.days ?? 30) - 1, new Date(`${to}T00:00:00Z`))
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
  if (span < 0) throw new ApiError('invalid_request', '`from` must not be after `to`')
  if (span >= MAX_RANGE_DAYS) throw new ApiError('invalid_request', `At most ${MAX_RANGE_DAYS} days at a time`)
  return { from, to }
}

// --- roll-up job ---------------------------------------------------------------------------------------------------

/**
 * Hourly (maint.usage-rollup): recomputes yesterday and today (UTC). When a roll-up table is empty (first run after
 * the migration) every day with raw rows is filled first. Each day is its own transaction.
 */
export async function runUsageRollup(admin: AdminContext, now = new Date()): Promise<number> {
  const fallback = tokenPrices()
  const recent = [utcDay(1, now), utcDay(0, now)]
  const usageDays = (await withPlatformTx(admin, (db) => rollupIsEmpty(db, 'rag_usage_daily')))
    ? await withPlatformTx(admin, (db) => daysToBackfill(db, 'rag_usage_events', MAX_RANGE_DAYS))
    : recent
  const searchDays = (await withPlatformTx(admin, (db) => rollupIsEmpty(db, 'rag_search_daily')))
    ? await withPlatformTx(admin, (db) => daysToBackfill(db, 'rag_search_logs', MAX_RANGE_DAYS))
    : recent
  let rows = 0
  for (const day of new Set([...usageDays, ...recent])) rows += await withPlatformTx(admin, (db) => rollupUsageDay(db, day, fallback))
  for (const day of new Set([...searchDays, ...recent])) rows += await withPlatformTx(admin, (db) => rollupSearchDay(db, day))
  return rows
}

// --- reads ---------------------------------------------------------------------------------------------------------

export async function platformAnalytics(admin: AdminContext, range: DayRange) {
  return withPlatformTx(admin, async (db) => ({
    range,
    ...(await analyticsSeries(db, {}, range)),
    byClient: await analyticsBreakdown(db, {}, range, 'client', 20),
    byWebsite: await analyticsBreakdown(db, {}, range, 'website', 20),
    byKind: await usageByKind(db, {}, range),
    problems: await problemWebsites(db),
  }))
}

/** Active websites with an unverified domain, failed pages or a failed last crawl, with the reasons. */
async function problemWebsites(db: PlatformDb) {
  const out = []
  for (const c of await problemCandidates(db)) {
    const w = await getWebsite(db, c.projectId)
    if (!w) continue
    const problems: string[] = []
    if (!w.verification.verified) problems.push('Domain not verified')
    if (c.failedPages) problems.push(`${c.failedPages} failed ${c.failedPages === 1 ? 'page' : 'pages'}`)
    if (c.lastCrawlState === 'failed') problems.push(c.lastCrawlError ? `Last crawl failed: ${c.lastCrawlError}` : 'Last crawl failed')
    if (problems.length) out.push({ websiteId: w.projectId, name: w.name, host: w.websiteHost, clientId: w.clientId, clientName: w.clientName, problems })
  }
  return out
}

export async function clientAnalytics(admin: AdminContext, clientId: string, range: DayRange) {
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, clientId))) throw new ApiError('not_found', 'Client not found')
    const scope: AnalyticsScope = { clientId }
    return {
      range,
      ...(await analyticsSeries(db, scope, range)),
      byWebsite: await analyticsBreakdown(db, scope, range, 'website'),
      byKey: await analyticsBreakdown(db, scope, range, 'key'),
      byKind: await usageByKind(db, scope, range),
    }
  })
}

/** One website; with `keyId`, only what that key (and tokens minted from it) did. */
export async function websiteAnalytics(admin: AdminContext, projectId: string, range: DayRange, keyId?: string) {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    const scope: AnalyticsScope = { projectId, credentialId: keyId }
    return {
      range,
      keyId: keyId ?? null,
      ...(await analyticsSeries(db, scope, range)),
      byKey: await analyticsBreakdown(db, { projectId }, range, 'key'),
      byKind: await usageByKind(db, scope, range),
    }
  })
}

/** Top and unanswered questions; never further back than the website's log retention. */
export async function questionsFor(admin: AdminContext, projectId: string, days?: number) {
  return withPlatformTx(admin, async (db) => {
    const website = await getWebsite(db, projectId)
    if (!website) throw new ApiError('not_found', 'Website not found')
    const window = Math.min(days ?? website.logRetentionDays, website.logRetentionDays)
    return { days: window, retentionDays: website.logRetentionDays, ...(await websiteQuestions(db, projectId, window)) }
  })
}

export async function healthFor(admin: AdminContext, projectId: string) {
  return withPlatformTx(admin, async (db) => {
    const website = await getWebsite(db, projectId)
    if (!website) throw new ApiError('not_found', 'Website not found')
    return { ...(await websiteIndexHealth(db, projectId)), schedule: await crawlSchedule(db, projectId), verification: website.verification }
  })
}

// --- model prices --------------------------------------------------------------------------------------------------

const price = z.number().min(0).max(1000).multipleOf(0.000001)
export const modelPricesSchema = z
  .object({
    prices: z
      .array(
        z
          .object({
            provider: z.string().trim().min(1).max(50),
            model: z.string().trim().min(1).max(200),
            effectiveFrom: z.iso.date(),
            inputUsdPer1M: price,
            outputUsdPer1M: price,
          })
          .strict(),
      )
      .max(500),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>()
    v.prices.forEach((p, i) => {
      const k = `${p.provider}\n${p.model}\n${p.effectiveFrom}`
      if (seen.has(k)) ctx.addIssue({ code: 'custom', path: ['prices', i], message: 'Duplicate provider, model and date' })
      seen.add(k)
    })
  })

export async function getModelPrices(admin: AdminContext) {
  return withPlatformTx(admin, async (db) => ({ prices: await listModelPrices(db), fallback: tokenPrices(), models: await usedModels(db) }))
}

/** Replaces the price list and re-prices stored days from the earliest change, in the same transaction. */
export async function setModelPrices(admin: AdminContext, input: z.infer<typeof modelPricesSchema>) {
  return withPlatformTx(admin, async (db) => {
    const createdBy = admin.actor.type === 'admin' ? admin.actor.email || admin.actor.userId : 'system'
    const from = await replaceModelPrices(db, input.prices, createdBy)
    const repriced = from ? await recomputeCosts(db, { from }, tokenPrices()) : 0
    if (from) await audit(db, { action: 'model_prices.update', targetType: 'settings', targetId: 'model-prices', details: { rows: input.prices.length, repricedFrom: from, repricedRows: repriced } })
    return { prices: await listModelPrices(db), fallback: tokenPrices(), models: await usedModels(db), repricedFrom: from }
  })
}
