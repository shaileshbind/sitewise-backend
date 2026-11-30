import { createHash } from 'node:crypto'

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  clientAnalytics,
  getModelPrices,
  healthFor,
  modelPricesSchema,
  platformAnalytics,
  questionsFor,
  resolveRange,
  runUsageRollup,
  setModelPrices,
  websiteAnalytics,
} from '@/rag/analytics/service'
import { issueCredential } from '@/rag/credentials/service'
import { getPool } from '@/rag/db/pool'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { rollupSearchDay, utcDay } from '@/rag/db/repositories/rollups'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { runRetention } from '@/rag/jobs/maintenance'

import { adminCtx, projectCtx, rawAs, resetSchema, seedClient, seedWebsite, systemCtx, type SeededWebsite } from './helpers'

/**
 * Phase 7: daily roll-ups reconcile with the raw events, prices apply by effective date, reported and estimated
 * tokens stay apart, and analytics are per platform, client, website and key.
 */

const TODAY = utcDay(0)
const YESTERDAY = utcDay(1)
const LONG_AGO = utcDay(45)

let acme: string
let A: SeededWebsite // acme's shop
let A2: SeededWebsite // acme's blog
let B: SeededWebsite // another client
let aPublishableId: string

/** One usage event at noon (UTC) of `day`. */
async function usage(
  w: SeededWebsite,
  day: string,
  e: { kind?: string; model?: string; via?: string | null; key?: string | null; input?: number | null; output?: number | null; estimated?: number | null; requests?: number },
) {
  await rawAs(
    { scope: 'platform' },
    `INSERT INTO rag_usage_events (project_id, kind, provider, model, requests, input_tokens, output_tokens, estimated_input_tokens, credential_id, via, created_at)
     VALUES ($1, $2, 'bedrock', $3, $4, $5, $6, $7, $8, $9, ($10::date + time '12:00') AT TIME ZONE 'UTC')`,
    [w.projectId, e.kind ?? 'generate', e.model ?? 'chat', e.requests ?? 1, e.input ?? null, e.output ?? null, e.estimated ?? null, e.key ?? null, e.via === undefined ? 'secret' : e.via, day],
  )
}

let seq = 0
/** One search log at `hour`:00 (UTC) of `day`, optionally with feedback. */
async function searchLog(
  w: SeededWebsite,
  day: string,
  s: { status?: string; latency?: number; key?: string | null; channel?: string; query?: string | null; rating?: 1 | -1; hour?: number },
) {
  const requestId = `req_an_${++seq}`
  await rawAs(
    { scope: 'platform' },
    `INSERT INTO rag_search_logs (project_id, request_id, credential_id, channel, status, query_redacted, latency_ms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, ($8::date + make_time($9, 0, 0)) AT TIME ZONE 'UTC')`,
    [w.projectId, requestId, s.key === undefined ? w.credentialId : s.key, s.channel ?? 'api', s.status ?? 'answered', s.query === undefined ? 'how long is shipping' : s.query, s.latency ?? 100, day, s.hour ?? 12],
  )
  if (s.rating) await rawAs({ scope: 'platform' }, `INSERT INTO rag_search_feedback (project_id, request_id, rating) VALUES ($1, $2, $3)`, [w.projectId, requestId, s.rating])
}

const daily = (table: 'rag_usage_daily' | 'rag_search_daily') => rawAs<Record<string, unknown>>({ scope: 'platform' }, `SELECT * FROM ${table} ORDER BY 1, 2, 3, 4, 5, 6, 7, 8`)

beforeAll(async () => {
  await resetSchema()
  acme = await seedClient('Acme Ltd')
  A = await seedWebsite('Acme shop', 'https://shop.acme-an.example/', acme)
  A2 = await seedWebsite('Acme blog', 'https://blog.acme-an.example/', acme)
  B = await seedWebsite('Beta', 'https://beta-an.example/')
  aPublishableId = (await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: A.projectId, kind: 'publishable' }))).credential.id
  await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)

  // Usage: reported and estimated tokens, several keys and channels, two days, and one long ago.
  await usage(A, TODAY, { key: A.credentialId, input: 1000, output: 200 })
  await usage(A, TODAY, { key: A.credentialId, input: 500, output: 100 })
  await usage(A, TODAY, { kind: 'embed_query', model: 'emb', key: A.credentialId, estimated: 30 })
  await usage(A, TODAY, { key: aPublishableId, via: 'publishable', input: 400, output: 40 })
  await usage(A, TODAY, { key: aPublishableId, via: 'token', input: 100, output: 10 })
  await usage(A, TODAY, { kind: 'embed_document', model: 'emb', via: 'indexing', estimated: 5000, requests: 2 })
  await usage(A, YESTERDAY, { via: 'playground', input: 300, output: 30 })
  await usage(A2, TODAY, { key: A2.credentialId, input: 50, output: 5 })
  await usage(B, TODAY, { key: B.credentialId, input: 7000, output: 700 })
  await usage(A, LONG_AGO, { key: A.credentialId, input: 9, output: 1 })
  // Written before the migration: no channel.
  await usage(B, YESTERDAY, { via: null, input: 10, output: 2 })

  // Searches: outcomes, latency, feedback, keys, the playground.
  await searchLog(A, TODAY, { status: 'answered', latency: 100, rating: 1, query: 'How long is shipping?', hour: 14 })
  await searchLog(A, TODAY, { status: 'answered', latency: 200, rating: -1, query: 'how  long is SHIPPING?', hour: 14 })
  await searchLog(A, TODAY, { status: 'no_answer', latency: 300, query: 'Do you ship to Mars?', hour: 16 })
  await searchLog(A, TODAY, { status: 'error', latency: 400, query: 'Do you ship to Mars?', hour: 16 })
  await searchLog(A, TODAY, { status: 'answered', latency: 50, key: aPublishableId, query: 'Returns policy', hour: 10 })
  await searchLog(A, TODAY, { status: 'no_answer', latency: 70, key: null, channel: 'playground', query: 'admin test question' })
  await searchLog(A, YESTERDAY, { status: 'answered', latency: 120, query: 'Returns policy' })
  await searchLog(B, TODAY, { status: 'answered', latency: 999, query: 'Beta question' })
})

afterEach(() => vi.unstubAllEnvs())

describe('daily roll-ups', () => {
  it('backfill the first time, then equal the raw events per day, website, key and channel', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '1')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '4')
    expect(await runUsageRollup(systemCtx())).toBeGreaterThan(0)

    const raw = await rawAs<{ n: string; requests: string; input: string; output: string; estimated: string; unreported: string }>(
      { scope: 'platform' },
      `SELECT count(DISTINCT (project_id, (created_at AT TIME ZONE 'UTC')::date, kind, provider, model, coalesce(credential_id, 0), coalesce(via, 'unknown')))::text AS n,
              sum(requests)::text AS requests, sum(coalesce(input_tokens, 0))::text AS input, sum(coalesce(output_tokens, 0))::text AS output,
              sum(coalesce(estimated_input_tokens, 0))::text AS estimated, sum(requests) FILTER (WHERE input_tokens IS NULL)::text AS unreported
       FROM rag_usage_events`,
    )
    const rolled = await rawAs<{ n: string; requests: string; input: string; output: string; estimated: string; unreported: string }>(
      { scope: 'platform' },
      `SELECT count(*)::text AS n, sum(requests)::text AS requests, sum(input_tokens)::text AS input, sum(output_tokens)::text AS output,
              sum(estimated_input_tokens)::text AS estimated, sum(unreported_requests)::text AS unreported FROM rag_usage_daily`,
    )
    expect(rolled).toEqual(raw)
    // The day 45 days back was filled by the backfill.
    expect(await rawAs({ scope: 'platform' }, `SELECT requests FROM rag_usage_daily WHERE day = $1`, [LONG_AGO])).toEqual([{ requests: 1 }])
    // Rows written before the migration have no channel.
    expect(await rawAs({ scope: 'platform' }, `SELECT via FROM rag_usage_daily WHERE project_id = $1 AND day = $2`, [B.projectId, YESTERDAY])).toEqual([{ via: 'unknown' }])

    const rows = await rawAs<{ cost_micros: string }>(
      { scope: 'platform' },
      `SELECT cost_micros::text FROM rag_usage_daily WHERE project_id = $1 AND day = $2 AND kind = 'generate' AND via = 'secret'`,
      [A.projectId, TODAY],
    )
    // (1000 + 500) in at $1 and (200 + 100) out at $4 per million tokens.
    expect(rows).toEqual([{ cost_micros: String(1500 * 1 + 300 * 4) }])
  })

  it('recomputing is harmless: running again gives the same rows', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '1')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '4')
    const before = [await daily('rag_usage_daily'), await daily('rag_search_daily')]
    await runUsageRollup(systemCtx())
    await runUsageRollup(systemCtx())
    expect([await daily('rag_usage_daily'), await daily('rag_search_daily')]).toEqual(before)
  })

  it('search roll-ups count outcomes, feedback and latency per key and channel', async () => {
    const rows = await rawAs<Record<string, unknown>>(
      { scope: 'platform' },
      `SELECT credential_id::text AS key, channel, answered, no_answer, errors, feedback_up, feedback_down, latency_p50_ms, latency_p95_ms
       FROM rag_search_daily WHERE project_id = $1 AND day = $2 ORDER BY credential_id, channel`,
      [A.projectId, TODAY],
    )
    expect(rows).toEqual([
      { key: '0', channel: 'playground', answered: 0, no_answer: 1, errors: 0, feedback_up: 0, feedback_down: 0, latency_p50_ms: 70, latency_p95_ms: 70 },
      // Latencies 100, 200, 300, 400: p50 250, p95 385 (linear interpolation).
      { key: A.credentialId, channel: 'api', answered: 2, no_answer: 1, errors: 1, feedback_up: 1, feedback_down: 1, latency_p50_ms: 250, latency_p95_ms: 385 },
      { key: aPublishableId, channel: 'api', answered: 1, no_answer: 0, errors: 0, feedback_up: 0, feedback_down: 0, latency_p50_ms: 50, latency_p95_ms: 50 },
    ].sort((x, y) => Number(x.key) - Number(y.key)))
  })

  it('a day whose logs are past retention keeps the figures computed while they existed', async () => {
    const old = utcDay(40)
    await searchLog(B, old, { status: 'answered', latency: 10 })
    // While the logs exist (retention raised for the test), the day is rolled up.
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET log_retention_days = 60 WHERE project_id = $1`, [B.projectId])
    await withPlatformTx(systemCtx(), (db) => rollupSearchDay(db, old))
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET log_retention_days = 30 WHERE project_id = $1`, [B.projectId])
    expect(await runRetention()).toBeGreaterThan(0)
    await withPlatformTx(systemCtx(), (db) => rollupSearchDay(db, old))
    expect(await rawAs({ scope: 'platform' }, `SELECT answered FROM rag_search_daily WHERE project_id = $1 AND day = $2`, [B.projectId, old])).toEqual([{ answered: 1 }])
  })
})

describe('model prices', () => {
  it('apply from their effective date; the env prices cover days before', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '1')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '4')
    const input = modelPricesSchema.parse({
      prices: [{ provider: 'bedrock', model: 'chat', effectiveFrom: TODAY, inputUsdPer1M: 2, outputUsdPer1M: 10 }],
    })
    const saved = await setModelPrices(adminCtx(), input)
    expect(saved).toMatchObject({ repricedFrom: TODAY, prices: [{ provider: 'bedrock', model: 'chat', effectiveFrom: TODAY, inputUsdPer1M: 2, outputUsdPer1M: 10, createdBy: 'admin1@example.com' }] })

    const cost = (day: string, via: string) =>
      rawAs<{ cost_micros: string }>(
        { scope: 'platform' },
        `SELECT cost_micros::text FROM rag_usage_daily WHERE project_id = $1 AND day = $2 AND kind = 'generate' AND via = $3`,
        [A.projectId, day, via],
      )
    expect(await cost(TODAY, 'secret')).toEqual([{ cost_micros: String(1500 * 2 + 300 * 10) }]) // the new row
    expect(await cost(YESTERDAY, 'playground')).toEqual([{ cost_micros: String(300 * 1 + 30 * 4) }]) // before it: env
    // The hourly job keeps using it.
    await runUsageRollup(systemCtx())
    expect(await cost(TODAY, 'secret')).toEqual([{ cost_micros: String(1500 * 2 + 300 * 10) }])

    const audit = await rawAs<{ action: string; details: { repricedFrom: string } }>({ scope: 'platform' }, `SELECT action, details FROM rag_audit_logs WHERE action = 'model_prices.update'`)
    expect(audit).toEqual([{ action: 'model_prices.update', details: expect.objectContaining({ repricedFrom: TODAY }) }])
  })

  it('saving the same list again changes nothing; removing a row goes back to the fallback', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '1')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '4')
    const current = await getModelPrices(adminCtx())
    expect(current.fallback).toEqual({ inputPer1M: 1, outputPer1M: 4 })
    expect(current.models.map((m) => m.model)).toEqual(['chat', 'emb'])
    const again = await setModelPrices(adminCtx(), { prices: current.prices.map(({ createdBy: _c, createdAt: _t, ...p }) => p) })
    expect(again.repricedFrom).toBeNull()
    expect((await setModelPrices(adminCtx(), { prices: [] })).repricedFrom).toBe(TODAY)
    const [row] = await rawAs<{ cost_micros: string }>(
      { scope: 'platform' },
      `SELECT cost_micros::text FROM rag_usage_daily WHERE project_id = $1 AND day = $2 AND kind = 'generate' AND via = 'secret'`,
      [A.projectId, TODAY],
    )
    expect(row!.cost_micros).toBe(String(1500 * 1 + 300 * 4))
  })

  it('refuses duplicates, negative prices and odd precision', () => {
    const p = { provider: 'bedrock', model: 'chat', effectiveFrom: TODAY, inputUsdPer1M: 1, outputUsdPer1M: 1 }
    expect(modelPricesSchema.safeParse({ prices: [p, p] }).success).toBe(false)
    expect(modelPricesSchema.safeParse({ prices: [{ ...p, inputUsdPer1M: -1 }] }).success).toBe(false)
    expect(modelPricesSchema.safeParse({ prices: [{ ...p, inputUsdPer1M: 0.0000001 }] }).success).toBe(false)
    expect(modelPricesSchema.safeParse({ prices: [{ ...p, effectiveFrom: '2026-02-30' }] }).success).toBe(false)
  })

  it('are visible in platform scope only', async () => {
    await setModelPrices(adminCtx(), { prices: [{ provider: 'bedrock', model: 'chat', effectiveFrom: '2020-01-01', inputUsdPer1M: 1, outputUsdPer1M: 4 }] })
    expect(await rawAs({ projectId: A.projectId }, `SELECT * FROM rag_model_prices`)).toEqual([])
    expect(await rawAs({ scope: 'platform' }, `SELECT provider FROM rag_model_prices`)).toEqual([{ provider: 'bedrock' }])
  })
})

describe('analytics', () => {
  const range = () => resolveRange({ days: 7 })

  it('platform: per day and in total, with the busiest clients and websites', async () => {
    const p = await platformAnalytics(adminCtx(), range())
    expect(p.days).toHaveLength(7)
    expect(p.days.at(-1)!.day).toBe(TODAY)
    // Searches today: A 6, B 1 (the 40-day-old search is outside the range).
    expect(p.days.at(-1)!.searches).toEqual({ answered: 4, noAnswer: 2, errors: 1, total: 7 })
    expect(p.totals.searches.total).toBe(8)
    expect(p.totals.tokens).toMatchObject({ input: 1000 + 500 + 400 + 100 + 300 + 50 + 7000 + 10, estimatedInput: 30 + 5000 })
    expect(p.byClient.map((c) => c.label)).toEqual(['Acme Ltd', 'Beta Ltd'])
    expect(p.byWebsite[0]).toMatchObject({ label: 'Acme shop', detail: 'shop.acme-an.example', searches: { total: 7 } })
    // New websites aren't verified yet, so all three need attention.
    expect(p.problems.map((w) => [w.name, w.problems]).sort()).toEqual([
      ['Acme blog', ['Domain not verified']],
      ['Acme shop', ['Domain not verified']],
      ['Beta', ['Domain not verified']],
    ])
  })

  it('client: only its own websites and keys', async () => {
    const c = await clientAnalytics(adminCtx(), acme, range())
    expect(c.totals.searches.total).toBe(7)
    expect(c.totals.tokens.input).toBe(1000 + 500 + 400 + 100 + 300 + 50)
    expect(c.byWebsite.map((w) => w.label).sort()).toEqual(['Acme blog', 'Acme shop'])
    expect(c.byKey.map((k) => k.key)).not.toContain(B.credentialId)
    await expect(clientAnalytics(adminCtx(), '00000000-0000-4000-8000-000000000000', range())).rejects.toMatchObject({ code: 'not_found' })
  })

  it('website and key: tokens minted from a key count against that key', async () => {
    const w = await websiteAnalytics(adminCtx(), A.projectId, range())
    const pk = w.byKey.find((k) => k.key === aPublishableId)!
    expect(pk).toMatchObject({ detail: expect.stringMatching(/^publishable · [a-z2-7]{12}$/), searches: { total: 1 }, tokens: { input: 500, output: 50 } })
    expect(w.byKey.find((k) => k.key === '0')).toMatchObject({ label: 'No key (playground, indexing)', searches: { total: 1 } })

    const one = await websiteAnalytics(adminCtx(), A.projectId, range(), aPublishableId)
    expect(one.totals.tokens).toMatchObject({ input: 500, output: 50 })
    expect(one.byKind.map((k) => k.via).sort()).toEqual(['publishable', 'token'])
    // Another website's key gives nothing here.
    expect((await websiteAnalytics(adminCtx(), A.projectId, range(), B.credentialId)).totals.searches.total).toBe(0)
  })

  it('marks estimates: unreported calls and estimated tokens are counted apart', async () => {
    const w = await websiteAnalytics(adminCtx(), A.projectId, range())
    const embed = w.byKind.filter((k) => k.kind.startsWith('embed'))
    expect(embed.map((k) => [k.kind, k.tokens.input, k.tokens.estimatedInput, k.tokens.unreportedRequests])).toEqual([
      ['embed_document', 0, 5000, 2],
      ['embed_query', 0, 30, 1],
    ])
  })

  it('ranges are checked', () => {
    expect(resolveRange({ from: '2026-01-01', to: '2026-01-31' })).toEqual({ from: '2026-01-01', to: '2026-01-31' })
    expect(() => resolveRange({ from: '2026-02-01', to: '2026-01-31' })).toThrow()
    expect(() => resolveRange({ from: '2024-01-01', to: '2026-01-31' })).toThrow()
  })
})

describe('questions and health', () => {
  it('top and unanswered questions are grouped, leave out the playground and stay within retention', async () => {
    const q = await questionsFor(adminCtx(), A.projectId)
    expect(q.days).toBe(30)
    expect(q.top[0]).toMatchObject({ asked: 2, answered: 2, disliked: 1 })
    expect(q.top[0]!.question.toLowerCase()).toContain('shipping')
    expect(q.top.map((t) => t.question)).not.toContain('admin test question')
    // Errors don't count as asked; the Mars question had one no_answer.
    expect(q.unanswered.map((u) => [u.question, u.noAnswer, u.disliked])).toEqual([
      ['Do you ship to Mars?', 1, 0],
      [q.top[0]!.question, 0, 1],
    ])
    expect((await questionsFor(adminCtx(), A.projectId, 365)).days).toBe(30)
    expect((await questionsFor(adminCtx(), B.projectId)).top.map((t) => t.question)).toEqual(['Beta question'])
  })

  it('health shows pages by status, stale and failed pages with reasons, and the crawl schedule', async () => {
    const page = async (url: string) =>
      withProjectTx(projectCtx(A.projectId), async (db) => {
        const sourceId = await ensureWebsiteSource(db, A.projectId)
        const body = `Body of ${url}`
        await upsertWebsiteDocument(db, {
          sourceId,
          normalizedUrl: url,
          sourceUrl: url,
          title: url,
          language: 'en',
          body,
          metadata: {},
          contentHash: createHash('sha256').update(body).digest(),
          etag: null,
          lastModified: null,
          crawlJobId: '0',
        })
      })
    await page('https://shop.acme-an.example/a')
    await page('https://shop.acme-an.example/b')
    // /a is live at version 1 while version 2 waits to be indexed; /b failed.
    await rawAs(
      { scope: 'platform' },
      `UPDATE rag_documents SET status = 'pending', live_version = 1, live_generation = 1, content_hash = decode(repeat('cd', 32), 'hex')
       WHERE project_id = $1 AND source_url = 'https://shop.acme-an.example/a'`,
      [A.projectId],
    )
    await rawAs(
      { scope: 'platform' },
      `UPDATE rag_documents SET status = 'failed', error = 'Page is empty after cleaning' WHERE project_id = $1 AND source_url = 'https://shop.acme-an.example/b'`,
      [A.projectId],
    )

    const [job] = await rawAs<{ id: string }>(
      { scope: 'platform' },
      `INSERT INTO rag_crawl_jobs (project_id, kind, state, seed_url, max_pages, max_depth, created_by, total, processed, failed, finished_at, dispatch_requested_at)
       VALUES ($1, 'full', 'completed', 'https://shop.acme-an.example/', 100, 3, 'test', 3, 3, 1, now(), NULL) RETURNING id::text`,
      [A.projectId],
    )
    await rawAs(
      { scope: 'platform' },
      `INSERT INTO rag_crawl_urls (project_id, crawl_job_id, url, depth, discovered_from, status, http_status, error) VALUES
         ($1, $2, 'https://shop.acme-an.example/gone', 1, 'link', 'failed', 500, 'HTTP 500'),
         ($1, $2, 'https://shop.acme-an.example/a', 1, 'link', 'done', 200, NULL)`,
      [A.projectId, job!.id],
    )

    const h = await healthFor(adminCtx(), A.projectId)
    expect(h.pages).toMatchObject({ pending: 1, failed: 1, stale: 1 })
    expect(h.failedPages).toEqual([expect.objectContaining({ url: 'https://shop.acme-an.example/b', reason: 'Page is empty after cleaning' })])
    expect(h.stalePages).toEqual([
      expect.objectContaining({ url: 'https://shop.acme-an.example/a', currentVersion: 2, liveVersion: 1, reason: 'Waiting to be indexed' }),
    ])
    expect(h.lastCrawl).toMatchObject({
      id: job!.id,
      state: 'completed',
      counts: { total: 3, processed: 3, failed: 1 },
      failedUrls: [{ url: 'https://shop.acme-an.example/gone', status: 'failed', httpStatus: 500, reason: 'HTTP 500' }],
    })
    expect(h.schedule).toHaveProperty('nextRunAt')
    expect(h.verification).toHaveProperty('verified')
    // Another website's health shows none of it.
    expect(await healthFor(adminCtx(), B.projectId)).toMatchObject({ pages: { pending: 0, failed: 0, stale: 0 }, failedPages: [], lastCrawl: null })
  })
})

describe('migration', () => {
  it('moves embedding estimates out of input_tokens, and back on the way down', async () => {
    const step = RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-analytics')!
    await getPool().query(step.down)
    const owner = await seedClient('Legacy usage')
    const [w] = await rawAs<{ project_id: string }>(
      { scope: 'platform' },
      `INSERT INTO rag_websites (client_id, name, website_url, website_host) VALUES ($1, 'Legacy', 'https://legacy-usage.example/', 'legacy-usage.example') RETURNING project_id`,
      [owner],
    )
    const insert = `INSERT INTO rag_usage_events (project_id, kind, provider, model, input_tokens, output_tokens) VALUES ($1, $2, 'bedrock', 'm', $3, $4)`
    await rawAs({ scope: 'platform' }, insert, [w!.project_id, 'embed_document', 800, 0])
    await rawAs({ scope: 'platform' }, insert, [w!.project_id, 'generate', 100, 20])
    await getPool().query(step.up)

    const rows = () =>
      rawAs({ scope: 'platform' }, `SELECT kind, input_tokens, output_tokens, estimated_input_tokens, via FROM rag_usage_events WHERE project_id = $1 ORDER BY id`, [w!.project_id])
    expect(await rows()).toEqual([
      { kind: 'embed_document', input_tokens: null, output_tokens: null, estimated_input_tokens: 800, via: 'indexing' },
      { kind: 'generate', input_tokens: 100, output_tokens: 20, estimated_input_tokens: null, via: null },
    ])

    await getPool().query(step.down)
    expect(await rawAs({ scope: 'platform' }, `SELECT kind, input_tokens, output_tokens FROM rag_usage_events WHERE project_id = $1 ORDER BY id`, [w!.project_id])).toEqual([
      { kind: 'embed_document', input_tokens: 800, output_tokens: 0 },
      { kind: 'generate', input_tokens: 100, output_tokens: 20 },
    ])
    await getPool().query(step.up)
  })

  it('down then up gives the same schema', async () => {
    const snapshot = async () =>
      (
        await getPool().query<{ d: string }>(
          `SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '') AS d
           FROM information_schema.columns WHERE table_schema = 'public' AND table_name LIKE 'rag\\_%'
           UNION ALL SELECT indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename LIKE 'rag\\_%'
           UNION ALL SELECT conrelid::regclass || '.' || conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid::regclass::text LIKE 'rag\\_%'
           UNION ALL SELECT tablename || '.' || policyname || ':' || coalesce(qual, '') FROM pg_policies WHERE tablename LIKE 'rag\\_%'
           ORDER BY 1`,
        )
      ).rows.map((r) => r.d)
    const before = await snapshot()
    const step = RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-analytics')!
    await getPool().query(step.down)
    await getPool().query(step.up)
    expect(await snapshot()).toEqual(before)
  })
})
