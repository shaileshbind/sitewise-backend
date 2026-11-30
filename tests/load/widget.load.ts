import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { POST as mintRoute } from '@/app/api/v1/auth/token/route'
import { POST as searchRoute } from '@/app/api/v1/search/route'
import { clearChatProviders, registerChatProvider, type ChatProvider } from '@/rag/ai/chat'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { runUsageRollup } from '@/rag/analytics/service'
import { issueCredential } from '@/rag/credentials/service'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { createWebsite, setAllowedOrigins } from '@/rag/websites/service'

import { drain, MemoryQueue } from '../integration/crawlHarness'
import { adminCtx, projectCtx, publicResolver, rawAs, resetSchema, seedClient, systemCtx } from '../integration/helpers'

/**
 * Load test of the widget paths (PLAN_V2 §21, Phase 8): token minting, token searches streamed as server-sent events
 * from an allowed origin, many streams held open at once, the per-key browser limit under a burst, and the hourly
 * roll-up over the resulting usage. AI providers are fakes, so the numbers are the platform's own overhead.
 *
 *   npm run test:load                                  (both load files)
 *   LOAD_DOCS=300 LOAD_REQUESTS=600 npm run test:load
 */

const CLIENTS = 3
const DOCS = Number(process.env.LOAD_DOCS ?? 100)
const REQUESTS = Number(process.env.LOAD_REQUESTS ?? 300)
const OPEN_STREAMS = Number(process.env.LOAD_OPEN_STREAMS ?? 100)
const HOLD_MS = 1_500
const KEYS_PER_CLIENT = 20

const REPORT = process.env.LOAD_REPORT_FILE_WIDGET ?? 'load-report-widget.txt'
const report = (text: string) => {
  console.log(text)
  appendFileSync(REPORT, `${text}\n`)
}

let modelDelayMs = 0
const model: ChatProvider = {
  provider: 'bedrock',
  model: 'fake-chat',
  async generate() {
    if (modelDelayMs) await new Promise((r) => setTimeout(r, modelDelayMs))
    return { text: JSON.stringify({ answerable: true, answer: 'From the store pages, which explain this in detail. [c1]', cited_ids: ['c1'] }), promptTokens: 400, completionTokens: 30 }
  },
}

type Site = { projectId: string; site: string; origin: string; slug: string; keys: string[]; tokens: string[] }
const sites: Site[] = []
let limited: { origin: string; key: string }

let ipCounter = 0
const nextIp = () => `203.0.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`

const request = (url: string, key: string, body: unknown, origin?: string) =>
  new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-forwarded-for': nextIp(), ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  })
const noParams = { params: Promise.resolve({}) }

async function mint(key: string, origin: string) {
  const started = performance.now()
  const res = await mintRoute(request('/api/v1/auth/token', key, { origin, ttlSeconds: 3600 }), noParams)
  const body = (await res.json()) as { accessToken?: string }
  return { status: res.status, ms: performance.now() - started, token: body.accessToken }
}

/** A streamed search, read like the widget reads it: time to the first event and to the end. */
async function stream(token: string, query: string, origin: string) {
  const started = performance.now()
  const res = await searchRoute(request('/api/v1/search', token, { query, stream: true }, origin), noParams)
  if (res.status !== 200 || !res.headers.get('content-type')?.includes('text/event-stream')) {
    await res.text()
    return { status: res.status, first: null, ms: performance.now() - started, events: [] as string[], urls: [] as string[] }
  }
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let first: number | null = null
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    first ??= performance.now() - started
    text += decoder.decode(value, { stream: true })
  }
  const blocks = text.split('\n\n').filter((b) => b && !b.startsWith(':'))
  const events = blocks.map((b) => /^event: (.+)$/m.exec(b)![1]!)
  const sourcesBlock = blocks.find((b) => b.startsWith('event: sources'))
  const urls = sourcesBlock ? (JSON.parse(/^data: (.+)$/m.exec(sourcesBlock)![1]!) as { sources: { url: string }[] }).sources.map((s) => s.url) : []
  return { status: 200, first, ms: performance.now() - started, events, urls }
}

const pct = (sorted: number[], p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0)

async function level<T extends { status: number; ms: number }>(concurrency: number, total: number, one: (i: number) => Promise<T>, check?: (r: T, i: number) => void) {
  const results: T[] = []
  let next = 0
  const started = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let i = next++; i < total; i = next++) {
        const r = await one(i)
        check?.(r, i)
        results.push(r)
      }
    }),
  )
  const seconds = (performance.now() - started) / 1000
  const ms = results.map((r) => r.ms).sort((a, b) => a - b)
  const statuses: Record<number, number> = {}
  for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1
  return { results, row: { concurrency, requests: total, 'req/s': Math.round(total / seconds), p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), max: Math.round(ms.at(-1)!), statuses } }
}

beforeAll(async () => {
  writeFileSync(REPORT, `Widget paths load test, ${new Date().toISOString()}\n`)
  Object.assign(process.env, { AI_CHAT_RPM: '1000000', AI_CHAT_RPD: '1000000', AI_EMBED_RPM: '1000000', AI_EMBED_TPM: '100000000', AI_EMBED_RPD: '1000000' })
  await resetSchema()
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model }))
  registerChatProvider('bedrock', () => model)
  // A plan without per-key ceilings, so the latency runs measure the platform rather than the limiter.
  await rawAs({ scope: 'platform' }, `INSERT INTO rag_plans (code, name, key_rpm_secret, key_rpm_browser, min_recrawl_hours) VALUES ('load', 'Load test', 100000, 100000, 1)`)

  for (let c = 0; c < CLIENTS; c++) {
    const slug = `shop${c}`
    const site = `https://${slug}.example/`
    const origin = `https://www.${slug}.example`
    const created = await createWebsite(adminCtx(), await seedClient(`Load ${slug} Ltd`, { plan: 'load' }), { name: `Load ${slug}`, websiteUrl: site }, publicResolver)
    const projectId = created.website.projectId
    await setAllowedOrigins(adminCtx(), projectId, [origin])
    const keys = [created.credential.token]
    for (let k = 1; k < KEYS_PER_CLIENT; k++) keys.push((await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId, kind: 'secret' }))).token)
    sites.push({ projectId, site, origin, slug, keys, tokens: [] })
  }
  // A client on a normal plan (20 browser searches a minute per key) for the burst test.
  const normal = await createWebsite(adminCtx(), await seedClient('Burst Ltd', { plan: 'enterprise' }), { name: 'Burst', websiteUrl: 'https://burst.example/' }, publicResolver)
  await setAllowedOrigins(adminCtx(), normal.website.projectId, ['https://www.burst.example'])
  limited = { origin: 'https://www.burst.example', key: normal.credential.token }
  await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)

  const started = performance.now()
  for (const s of [...sites, { projectId: normal.website.projectId, slug: 'burst', site: 'https://burst.example/' }]) {
    await withProjectTx(projectCtx(s.projectId), async (db) => {
      const sourceId = await ensureWebsiteSource(db, s.projectId)
      for (let n = 0; n < DOCS; n++) {
        const url = `${s.site}page-${n}`
        const body = `# ${s.slug} page ${n}\n\n## Shipping\n\nThe ${s.slug} shipping rule ${s.slug}code${n} applies to item ${n}. ${'Orders are packed by hand and shipped from the harbour store. '.repeat(30)}`
        await upsertWebsiteDocument(db, {
          sourceId,
          normalizedUrl: url,
          sourceUrl: url,
          title: `${s.slug} page ${n}`,
          language: 'en',
          body,
          metadata: {},
          contentHash: createHash('sha256').update(body).digest(),
          etag: null,
          lastModified: null,
          crawlJobId: '0',
        })
      }
    })
  }
  const queue = new MemoryQueue()
  await drain(queue, { queue } as never, { maxSteps: 1_000_000 })
  report(`\nIndexed ${(CLIENTS + 1) * DOCS} pages for ${CLIENTS + 1} websites in ${((performance.now() - started) / 1000).toFixed(1)} s (fake embeddings).`)
}, 1_800_000)

afterAll(() => {
  clearChatProviders()
  clearEmbeddingProviders()
})

describe('widget paths under load', () => {
  it('mints tokens at rising concurrency', async () => {
    report('\nToken minting (POST /api/v1/auth/token, secret key, origin-bound), ms:')
    for (const concurrency of [1, 8, 32]) {
      const total = concurrency === 1 ? Math.min(REQUESTS, 100) : REQUESTS
      const { results, row } = await level(concurrency, total, async (i) => {
        const s = sites[i % CLIENTS]!
        return { ...(await mint(s.keys[Math.floor(i / CLIENTS) % KEYS_PER_CLIENT]!, s.origin)), site: s }
      })
      report(JSON.stringify(row))
      expect(row.statuses).toEqual({ 201: total })
      // Results arrive in completion order, so each keeps the website it was minted for.
      if (concurrency === 8) for (const r of results) if (r.site.tokens.length < KEYS_PER_CLIENT) r.site.tokens.push(r.token!)
    }
    for (const s of sites) expect(s.tokens.length).toBeGreaterThan(0)
  }, 600_000)

  it('streams token searches at rising concurrency, each from its own website only', async () => {
    report('\nStreamed token searches (SSE), ms to the first event and to the end:')
    for (const concurrency of [1, 8, 32]) {
      const total = concurrency === 1 ? Math.min(REQUESTS, 100) : REQUESTS
      let crossTenant = 0
      let incomplete = 0
      const { results, row } = await level(
        concurrency,
        total,
        (i) => {
          const s = sites[i % CLIENTS]!
          const n = (i * 7) % DOCS
          return stream(s.tokens[i % s.tokens.length]!, `What is the ${s.slug}code${n} shipping rule?`, s.origin)
        },
        (r, i) => {
          const s = sites[i % CLIENTS]!
          if (r.urls.some((u) => !u.startsWith(s.site))) crossTenant++
          if (r.status === 200 && r.events.at(-1) !== 'done') incomplete++
        },
      )
      const firsts = results.map((r) => r.first ?? 0).sort((a, b) => a - b)
      report(JSON.stringify({ ...row, 'first p50': pct(firsts, 50), 'first p95': pct(firsts, 95), crossTenant, incomplete }))
      expect(row.statuses).toEqual({ 200: total })
      expect([crossTenant, incomplete]).toEqual([0, 0])
    }
  }, 600_000)

  it(`holds ${OPEN_STREAMS} streams open at once while the model is slow`, async () => {
    modelDelayMs = HOLD_MS
    try {
      const started = performance.now()
      const results = await Promise.all(
        Array.from({ length: OPEN_STREAMS }, (_, i) => {
          const s = sites[i % CLIENTS]!
          return stream(s.tokens[i % s.tokens.length]!, `What is the ${s.slug}code${i % DOCS} shipping rule?`, s.origin)
        }),
      )
      const wall = performance.now() - started
      const done = results.filter((r) => r.events.at(-1) === 'done').length
      const ms = results.map((r) => r.ms).sort((a, b) => a - b)
      report(`\n${OPEN_STREAMS} concurrent streams with a ${HOLD_MS} ms model: ${done} finished, wall ${Math.round(wall)} ms, p50 ${pct(ms, 50)} ms, max ${Math.round(ms.at(-1)!)} ms`)
      expect(done).toBe(OPEN_STREAMS)
    } finally {
      modelDelayMs = 0
    }
  }, 300_000)

  it('a burst of token searches on one key gets exactly its browser allowance', async () => {
    const { token } = await mint(limited.key, limited.origin)
    const results = await Promise.all(Array.from({ length: 40 }, () => stream(token!, 'burst shipping rule', limited.origin)))
    const byStatus = results.reduce<Record<number, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {})
    report(`\nBurst of 40 concurrent token searches on one key (browser limit 20/min): ${JSON.stringify(byStatus)}`)
    expect(byStatus).toEqual({ 200: 20, 429: 20 })
  }, 120_000)

  it('the roll-up over all of it is quick and reconciles', async () => {
    const started = performance.now()
    const rows = await runUsageRollup(systemCtx())
    const ms = performance.now() - started
    const [raw] = await rawAs<{ events: string; searches: string }>(
      { scope: 'platform' },
      `SELECT (SELECT sum(requests) FROM rag_usage_events)::text AS events, (SELECT count(*) FROM rag_search_logs)::text AS searches`,
    )
    const [rolled] = await rawAs<{ events: string; searches: string }>(
      { scope: 'platform' },
      `SELECT (SELECT sum(requests) FROM rag_usage_daily)::text AS events, (SELECT sum(answered + no_answer + errors) FROM rag_search_daily)::text AS searches`,
    )
    report(`\nRoll-up: ${rows} rows in ${Math.round(ms)} ms over ${raw!.events} AI calls and ${raw!.searches} searches`)
    expect(rolled).toEqual(raw)
  }, 300_000)
})
