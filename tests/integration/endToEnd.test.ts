import { NextRequest } from 'next/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { POST as mint } from '@/app/api/v1/auth/token/route'
import { GET as config } from '@/app/api/v1/config/route'
import { POST as feedback } from '@/app/api/v1/feedback/route'
import { POST as search } from '@/app/api/v1/search/route'
import { clearChatProviders, registerChatProvider, type ChatProvider } from '@/rag/ai/chat'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { clientAnalytics, healthFor, platformAnalytics, questionsFor, resolveRange, runUsageRollup, websiteAnalytics } from '@/rag/analytics/service'
import { changeClientStatus, createClientAccount } from '@/rag/clients/service'
import { issueCredential } from '@/rag/credentials/service'
import { getPlanByCode } from '@/rag/db/repositories/plans'
import { withPlatformTx } from '@/rag/db/tx'
import { overrideVerification } from '@/rag/verification/service'
import { createWebsite, setAllowedOrigins } from '@/rag/websites/service'

import { crawl, drain, fixtureDeps, MemoryQueue, startFixtureServer, type FixtureServer } from './crawlHarness'
import { adminCtx, publicResolver, rawAs, resetSchema, systemCtx } from './helpers'

/**
 * PLAN_V2 §21, Phase 8: the whole journey through the real services and route handlers, with fake AI providers and
 * a fixture site on loopback. Create a client → add its website → crawling is refused until verified → override →
 * crawl and index → the widget's calls (config, site-key search, token mint, streamed search, feedback) → the
 * hourly roll-up → analytics, questions and index health show exactly that usage.
 */

const SHOP = 'https://www.harbor-shop.example'

const page = (title: string, text: string) =>
  `<html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${text}</p><p>${'Harbor Shop sells outdoor gear from its store on the harbour and online. '.repeat(4)}</p></main></body></html>`

const STOP = new Set(['the', 'a', 'an', 'is', 'are', 'how', 'what', 'does', 'do', 'of', 'to', 'in', 'for', 'and', 'on', 'it', 'can', 'i', 'my', 'long', 'take'])
const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter((w) => !STOP.has(w)))

/** Answers from the source sharing the most words with the question, citing it; declines below two shared words. */
const model: ChatProvider = {
  provider: 'bedrock',
  model: 'fake-chat',
  async generate(req) {
    // The search's routing call (retrieval/intent.ts): keeps the question as it is.
    if ('question' in ((req.jsonSchema as { properties?: object }).properties ?? {})) {
      return { text: JSON.stringify({ question: /<question>\n([\s\S]*?)\n<\/question>/.exec(req.user)![1] }), promptTokens: 40, completionTokens: 10 }
    }
    const q = words(/<question>\n([\s\S]*?)\n<\/question>/.exec(req.user)![1]!)
    let best: { id: string; text: string; score: number } | null = null
    for (const m of req.user.matchAll(/<source id="(c\d+)">\n[\s\S]*?\n---\n([\s\S]*?)\n<\/source>/g)) {
      const score = [...words(m[2]!)].filter((w) => q.has(w)).length
      if (!best || score > best.score) best = { id: m[1]!, text: m[2]!, score }
    }
    const ok = !!best && best.score >= 2
    const sentence = best?.text.split('\n').find((l) => q.size && [...words(l)].some((w) => q.has(w))) ?? ''
    return { text: JSON.stringify({ answerable: ok, answer: ok ? `${sentence.trim()} [${best!.id}]` : '', cited_ids: ok ? [best!.id] : [] }), promptTokens: 100, completionTokens: 20 }
  },
}

const post = (handler: typeof search, url: string, key: string, body: unknown, headers: Record<string, string> = {}) =>
  handler(
    new NextRequest(`http://localhost${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  )

/** Server-sent events as [event, data] pairs (heartbeat comments dropped). */
const events = (text: string): [string, Record<string, unknown>][] =>
  text
    .split('\n\n')
    .filter((b) => b && !b.startsWith(':'))
    .map((b) => [/^event: (.+)$/m.exec(b)![1]!, JSON.parse(/^data: (.+)$/m.exec(b)![1]!) as Record<string, unknown>])

let fx: FixtureServer
const queue = new MemoryQueue()

beforeAll(async () => {
  await resetSchema()
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model }))
  registerChatProvider('bedrock', () => model)
  fx = await startFixtureServer()
  const base = fx.base('shop.test')
  fx.sites['shop.test'] = {
    '/robots.txt': { type: 'text/plain', body: `User-agent: *\nAllow: /\n` },
    '/': { body: page('Harbor Shop', `Welcome. Read about <a href="${base}/shipping">shipping</a> and <a href="${base}/returns">returns</a>.`) },
    '/shipping': { body: page('Shipping', 'Standard shipping takes 4 business days and costs 6 dollars; orders over 80 dollars ship free.') },
    '/returns': { body: page('Returns', 'You can return any unused item within 30 days for a full refund at the harbour store or by post.') },
  }
})

afterAll(async () => {
  clearChatProviders()
  clearEmbeddingProviders()
  await fx.close()
})

describe('end to end', () => {
  it('client → website → verification → crawl → widget answers → analytics shows the usage', async () => {
    // 1. A new client starts pending; the admin activates it.
    const plan = await withPlatformTx(adminCtx(), (db) => getPlanByCode(db, 'growth'))
    const client = await createClientAccount(adminCtx(), { name: 'Harbor Shop Ltd', contactEmail: 'owner@harbor-shop.example', planId: plan!.id })
    expect(client.status).toBe('pending')
    await changeClientStatus(adminCtx(), client.clientId, 'active')

    // 2. Its website, with the first secret key; nothing is crawled until the domain is proven.
    const created = await createWebsite(adminCtx(), client.clientId, { name: 'Harbor Shop', websiteUrl: 'http://shop.test/' }, publicResolver)
    const id = created.website.projectId
    expect(created.verification.verified).toBe(false)
    await expect(crawl(id)).rejects.toMatchObject({ code: 'conflict' })
    // The fixture listens on a random port; real websites use 80/443, which website creation enforces.
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET website_url = $2 WHERE project_id = $1`, [id, `${fx.base('shop.test')}/`])

    // 3. An audited override proves it and queues the first crawl; the worker crawls and indexes.
    const { crawl: first } = await overrideVerification(adminCtx(), id, 'End-to-end fixture site owned by the test')
    expect(first).not.toBeNull()
    await drain(queue, fixtureDeps(fx, queue))
    const health = await healthFor(adminCtx(), id)
    expect(health).toMatchObject({ pages: { indexed: 3, failed: 0, stale: 0 }, lastCrawl: { state: 'completed' }, verification: { verified: true } })

    // 4. The integration: an allowed origin and a site key for the widget.
    await setAllowedOrigins(adminCtx(), id, [SHOP])
    const pk = await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: id, kind: 'publishable' }))
    const cfg = await config(new NextRequest('http://localhost/api/v1/config', { headers: { authorization: `Bearer ${pk.token}`, origin: SHOP } }), { params: Promise.resolve({}) })
    expect([cfg.status, cfg.headers.get('access-control-allow-origin')]).toEqual([200, SHOP])

    // 5a. Site-key mode: a JSON search from the shop's page.
    const viaKey = await post(search, '/api/v1/search', pk.token, { query: 'How long does standard shipping take?' }, { origin: SHOP })
    const keyBody = (await viaKey.json()) as { answer: string; sources: { url: string }[] }
    expect(viaKey.status).toBe(200)
    expect(keyBody.answer).toContain('Standard shipping takes 4 business days')
    expect(keyBody.sources.map((s) => s.url)).toEqual([`${fx.base('shop.test')}/shipping`])

    // 5b. Token mode: the shop's server mints a token with its secret key; the widget streams with it.
    const minted = await post(mint, '/api/v1/auth/token', created.credential.token, { origin: SHOP })
    expect(minted.status).toBe(201)
    const { accessToken } = (await minted.json()) as { accessToken: string }
    const streamed = await post(search, '/api/v1/search', accessToken, { query: 'Can I return an unused item for a refund?', stream: true }, { origin: SHOP })
    expect(streamed.headers.get('content-type')).toContain('text/event-stream')
    const ev = events(await streamed.text())
    expect(ev.map(([e]) => e).filter((e, i, all) => all.indexOf(e) === i)).toEqual(['status', 'answer', 'sources', 'done'])
    expect(ev.filter(([e]) => e === 'answer').map(([, d]) => d.delta).join('')).toContain('return any unused item within 30 days')
    const done = ev.at(-1)![1] as { requestId: string; insufficientContext: boolean }
    expect(done.insufficientContext).toBe(false)

    // 5c. The visitor rates the answer.
    const rated = await post(feedback, '/api/v1/feedback', accessToken, { requestId: done.requestId, rating: 'up' }, { origin: SHOP })
    expect(rated.status).toBe(204)

    // 6. The hourly roll-up, then analytics.
    await runUsageRollup(systemCtx())
    const range = resolveRange({ days: 7 })
    const w = await websiteAnalytics(adminCtx(), id, range)
    expect(w.totals.searches).toEqual({ answered: 2, noAnswer: 0, errors: 0, total: 2 })
    expect(w.totals.feedback).toEqual({ up: 1, down: 0 })
    // Two answers at the fake model's 100 in / 20 out and two routing calls at 40 / 10; query and page embeddings are
    // estimates (no provider count).
    expect(w.totals.tokens).toMatchObject({ input: 280, output: 60 })
    expect(w.totals.tokens.estimatedInput).toBeGreaterThan(0)
    // The token's search counts against the secret key that minted it.
    const byKey = Object.fromEntries(w.byKey.map((k) => [k.key, k.searches.total]))
    expect(byKey).toMatchObject({ [pk.credential.id]: 1, [created.credential.credential.id]: 1 })
    expect(w.byKind.map((k) => `${k.kind}/${k.via}`).sort()).toEqual([
      'embed_document/indexing',
      'embed_query/publishable',
      'embed_query/token',
      'generate/publishable',
      'generate/token',
      'rewrite_query/publishable',
      'rewrite_query/token',
    ])

    const q = await questionsFor(adminCtx(), id)
    expect(q.top.map((t) => t.question).sort()).toEqual(['Can I return an unused item for a refund?', 'How long does standard shipping take?'])
    expect(q.unanswered).toEqual([])

    expect((await clientAnalytics(adminCtx(), client.clientId, range)).totals.searches.total).toBe(2)
    const platform = await platformAnalytics(adminCtx(), range)
    expect(platform.byWebsite.map((x) => x.label)).toContain('Harbor Shop')
    expect(platform.problems).toEqual([])
  })
})
