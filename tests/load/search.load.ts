import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { POST } from '@/app/api/v1/search/route'
import { clearChatProviders, registerChatProvider, type ChatProvider } from '@/rag/ai/chat'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { createWebsite } from '@/rag/websites/service'
import { issueCredential } from '@/rag/credentials/service'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'

import { drain, MemoryQueue } from '../integration/crawlHarness'
import { adminCtx, projectCtx, publicResolver, rawAs, resetSchema, seedClient } from '../integration/helpers'

/**
 * Load test of the search path that this platform owns: key lookup, rate limits, quota, query embedding call,
 * hybrid SQL on real pgvector, prompt building, answer validation and logging. AI providers are fakes (a fixed
 * delay can be added with LOAD_MODEL_MS), so the numbers are the platform's own overhead, not Gemini's latency,
 * and the run costs no quota.
 *
 *   npm run test:load                       3 clients × 200 pages (~2,400 chunks)
 *   LOAD_CLIENTS=5 LOAD_DOCS=1000 npm run test:load
 */

const CLIENTS = Number(process.env.LOAD_CLIENTS ?? 3)
const DOCS = Number(process.env.LOAD_DOCS ?? 200)
const REQUESTS = Number(process.env.LOAD_REQUESTS ?? 300)
const MODEL_MS = Number(process.env.LOAD_MODEL_MS ?? 0)
const KEYS_PER_CLIENT = 20

const TOPICS = ['shipping', 'returns', 'warranty', 'sizing', 'payment', 'delivery', 'materials', 'care', 'stores', 'gift cards']
const FILLER =
  'Our team reviews every order by hand and packs it with recycled material. Customers can reach support by email or phone during business hours. Prices include local taxes unless stated otherwise at checkout.'.split(
    ' ',
  )

/** Cites the first source after an optional delay, like a model that always answers. */
const model: ChatProvider = {
  provider: 'bedrock',
  model: 'fake-chat',
  async generate() {
    if (MODEL_MS) await new Promise((r) => setTimeout(r, MODEL_MS))
    return { text: JSON.stringify({ answerable: true, answer: 'From the store pages. [c1]', cited_ids: ['c1'] }), promptTokens: 400, completionTokens: 30 }
  },
}

type Client = { projectId: string; site: string; slug: string; keys: string[] }
const clients: Client[] = []
let burstKey = ''

function pageBody(slug: string, n: number): string {
  const sections = TOPICS.slice(n % 4, (n % 4) + 4).map((topic, i) => {
    const words = Array.from({ length: 260 }, (_, w) => FILLER[(w * 7 + n + i) % FILLER.length]).join(' ')
    return `## ${topic}\n\nThe ${slug} ${topic} rule ${slug}code${n}x${i} applies to item ${n}. ${words}.`
  })
  return `# ${slug} page ${n}\n\n${sections.join('\n\n')}`
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
}

/** The report goes to the console and to load-report.txt (git-ignored): vitest may hide console output of passing tests. */
const REPORT = process.env.LOAD_REPORT_FILE ?? 'load-report.txt'
function report(text: string) {
  console.log(text)
  appendFileSync(REPORT, `${text}
`)
}

let ipCounter = 0
const nextIp = () => {
  ipCounter++
  return `198.51.${(ipCounter >> 8) & 255}.${ipCounter & 255}`
}

async function search(key: string, query: string, ip = nextIp()) {
  const started = performance.now()
  const res = await POST(
    new NextRequest('http://localhost/api/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-forwarded-for': ip },
      body: JSON.stringify({ query }),
    }),
    { params: Promise.resolve({}) },
  )
  const body = (await res.json()) as { citations?: { url: string }[]; error?: { code: string } }
  return { status: res.status, ms: performance.now() - started, body }
}

async function runLevel(concurrency: number, total: number) {
  const latencies: number[] = []
  const statuses: Record<string, number> = {}
  let crossTenant = 0
  let hits = 0
  let next = 0
  const started = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let i = next++; i < total; i = next++) {
        const c = clients[i % clients.length]!
        const n = (i * 13) % DOCS
        const r = await search(c.keys[i % KEYS_PER_CLIENT]!, `What is the ${c.slug}code${n}x1 rule for item ${n}?`)
        latencies.push(r.ms)
        statuses[r.status] = (statuses[r.status] ?? 0) + 1
        for (const cit of r.body.citations ?? []) if (!cit.url.startsWith(c.site)) crossTenant++
        if (r.body.citations?.some((cit) => cit.url === `${c.site}page-${n}`)) hits++
      }
    }),
  )
  const seconds = (performance.now() - started) / 1000
  latencies.sort((a, b) => a - b)
  return {
    concurrency,
    requests: total,
    'req/s': Math.round(total / seconds),
    p50: Math.round(percentile(latencies, 50)),
    p95: Math.round(percentile(latencies, 95)),
    p99: Math.round(percentile(latencies, 99)),
    max: Math.round(latencies.at(-1)!),
    statuses: JSON.stringify(statuses),
    'cited right page': `${Math.round((hits / total) * 100)}%`,
    crossTenant,
  }
}

beforeAll(async () => {
  writeFileSync(REPORT, `Search load test, ${new Date().toISOString()}
`)
  writeFileSync(REPORT, `Search load test, ${new Date().toISOString()}\n`)
  // The platform-wide AI budgets protect the Gemini free tier; the fakes don't need them.
  Object.assign(process.env, { AI_CHAT_RPM: '1000000', AI_CHAT_RPD: '1000000', AI_EMBED_RPM: '1000000', AI_EMBED_TPM: '100000000', AI_EMBED_RPD: '1000000' })
  await resetSchema()
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model }))
  registerChatProvider('bedrock', () => model)

  for (let c = 0; c < CLIENTS; c++) {
    const slug = `store${c}`
    const site = `https://${slug}.example/`
    const created = await createWebsite(adminCtx(), await seedClient(), { name: `Load ${slug}`, websiteUrl: site }, publicResolver)
    const keys = [created.credential.token]
    for (let k = 1; k < KEYS_PER_CLIENT; k++) keys.push((await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: created.website.projectId, kind: 'secret' }))).token)
    clients.push({ projectId: created.website.projectId, site, slug, keys })
  }
  // A key used only by the burst test, so the latency runs haven't spent any of its allowance.
  burstKey = (await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: clients[0]!.projectId, kind: 'secret' }))).token
  await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)

  const started = performance.now()
  for (const c of clients) {
    await withProjectTx(projectCtx(c.projectId), async (db) => {
      const sourceId = await ensureWebsiteSource(db, c.projectId)
      for (let n = 0; n < DOCS; n++) {
        const url = `${c.site}page-${n}`
        const body = pageBody(c.slug, n)
        await upsertWebsiteDocument(db, {
          sourceId,
          normalizedUrl: url,
          sourceUrl: url,
          title: `${c.slug} page ${n}`,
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
  const seconds = (performance.now() - started) / 1000
  const [counts] = await rawAs<{ docs: number; chunks: number }>(
    { scope: 'platform' },
    `SELECT (SELECT count(*)::int FROM rag_documents WHERE status = 'indexed') AS docs, (SELECT count(*)::int FROM rag_document_chunks) AS chunks`,
  )
  const { docs, chunks } = counts!
  report(`\nIndexed ${docs} pages into ${chunks} chunks for ${CLIENTS} clients in ${seconds.toFixed(1)} s (fake embeddings: database and chunking cost only).`)
  expect(docs).toBe(CLIENTS * DOCS)
}, 1_800_000)

afterAll(() => {
  clearChatProviders()
  clearEmbeddingProviders()
})

describe('search under load', () => {
  it('stays isolated and measures latency at rising concurrency', async () => {
    await search(clients[0]!.keys[0]!, 'warm up')
    const rows = []
    for (const concurrency of [1, 8, 32]) rows.push(await runLevel(concurrency, concurrency === 1 ? Math.min(REQUESTS, 100) : REQUESTS))
    report(`\nSearch latency in ms (model delay ${MODEL_MS} ms):`)
    for (const r of rows) report(JSON.stringify(r))
    for (const r of rows) {
      expect(r.crossTenant).toBe(0)
      expect(JSON.parse(r.statuses)).toEqual({ 200: r.requests })
    }
  }, 600_000)

  it('a burst on one key gets exactly its per-minute allowance', async () => {
    const results = await Promise.all(Array.from({ length: 80 }, () => search(burstKey, 'shipping rule')))
    const byStatus = results.reduce<Record<number, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {})
    report(`\nBurst of 80 concurrent requests on one secret key (limit 60/min): ${JSON.stringify(byStatus)}`)
    expect(byStatus).toEqual({ 200: 60, 429: 20 })
    expect(results.filter((r) => r.status === 429).every((r) => r.body.error?.code === 'rate_limited')).toBe(true)
  }, 120_000)
})
