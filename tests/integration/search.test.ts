import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { OPTIONS, POST } from '@/app/api/v1/search/route'
import { ChatError, clearChatProviders, registerChatProvider, type ChatProvider, type ChatRequest } from '@/rag/ai/chat'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { setAllowedOrigins, updateWebsiteDetails } from '@/rag/websites/service'
import { issueCredential, revoke } from '@/rag/credentials/service'
import { getPool } from '@/rag/db/pool'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { hybridSql, pagesForPeriod } from '@/rag/retrieval/hybrid'
import { noAnswerText } from '@/rag/retrieval/answer'
import { runSearch } from '@/rag/retrieval/search'
import { newConversation, sealConversation, withTurn } from '@/rag/conversation/state'
import { runRetention } from '@/rag/jobs/maintenance'
import { createProjectContext } from '@/rag/tenancy/context'

import { drain, MemoryQueue } from './crawlHarness'
import { adminCtx, projectCtx, publicResolver, rawAs, resetSchema, seedClient } from './helpers'
import { createWebsite } from '@/rag/websites/service'

/**
 * The whole search path through the real route handler: key → project → embed → hybrid SQL → context → model →
 * validated answer, against real pgvector. A fake model stands in for Gemini: it answers only from the sources it
 * is given, and every prompt it receives is recorded for inspection.
 */

const prompts: ChatRequest[] = []
/** The answer calls among the prompts (each search also makes a routing call first). */
const answerPrompts = () => prompts.filter((p) => 'answerable' in ((p.jsonSchema as { properties?: object }).properties ?? {}))
const STOP = new Set(['the', 'a', 'an', 'is', 'are', 'how', 'what', 'does', 'do', 'of', 'to', 'in', 'for', 'and', 'on', 'it', 'long', 'much', 'which'])
const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter((w) => !STOP.has(w)))

const lastVisitorLine = (user: string) => [...(/<history>\n([\s\S]*?)\n<\/history>/.exec(user)?.[1] ?? '').matchAll(/^Visitor: (.*)$/gm)].pop()?.[1] ?? null

/**
 * Picks the source sharing the most words with the question; declines below two shared words. Like a real model, it
 * reads a follow-up together with the earlier question, and rewrites "it" in a follow-up to what the earlier question
 * named.
 */
const faithfulModel: ChatProvider = {
  provider: 'bedrock',
  model: 'fake-chat',
  async generate(req) {
    prompts.push(req)
    const question = /<question>\n([\s\S]*?)\n<\/question>/.exec(req.user)![1]!
    const earlier = lastVisitorLine(req.user)
    if ('question' in ((req.jsonSchema as { properties?: object }).properties ?? {})) {
      const subject = /\bthe ([\w-]+ \w+)/i.exec(earlier ?? '')?.[1]
      return { text: JSON.stringify({ question: subject ? question.replace(/\bit\b/i, `the ${subject}`) : question }), promptTokens: 40, completionTokens: 10 }
    }
    const q = words(`${question} ${earlier ?? ''}`)
    let best: { id: string; text: string; score: number } | null = null
    for (const m of req.user.matchAll(/<source id="(c\d+)">\n[\s\S]*?\n---\n([\s\S]*?)\n<\/source>/g)) {
      const score = [...words(m[2]!)].filter((w) => q.has(w)).length
      if (!best || score > best.score) best = { id: m[1]!, text: m[2]!, score }
    }
    const answerable = !!best && best.score >= 2
    const sentence = best?.text.split(/(?<=\.)\s/)[0] ?? ''
    return {
      text: JSON.stringify({ answerable, answer: answerable ? `${sentence} [${best!.id}]` : '', cited_ids: answerable ? [best!.id] : [] }),
      promptTokens: 100,
      completionTokens: 20,
    }
  },
}

let queue: MemoryQueue
let A: string
let B: string
let aSecret: string
let bSecret: string
let aPublishable: string
let aPublishableId: string
let aSecretId: string
let aClientId: string

async function addDoc(projectId: string, url: string, title: string, body: string) {
  await withProjectTx(projectCtx(projectId), async (db) => {
    const sourceId = await ensureWebsiteSource(db, projectId)
    await upsertWebsiteDocument(db, {
      sourceId,
      normalizedUrl: url,
      sourceUrl: url,
      title,
      language: 'en',
      body,
      metadata: {},
      contentHash: createHash('sha256').update(title + body).digest(),
      etag: null,
      lastModified: null,
      crawlJobId: '0',
    })
  })
}

async function search(key: string | null, query: unknown, headers: Record<string, string> = {}) {
  const res = await POST(
    new NextRequest('http://localhost/api/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      body: typeof query === 'string' ? JSON.stringify({ query }) : JSON.stringify(query),
    }),
    { params: Promise.resolve({}) },
  )
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as {
      answer?: string
      insufficientContext?: boolean
      answerType?: string
      sources?: { id: string; pageId: string; url: string; title: string; similarity: number | null }[]
      usage?: { inputTokens: number; outputTokens: number; estimated: boolean }
      conversation?: { id: string; turn: number; token: string }
      error?: { code: string }
    },
  }
}

beforeEach(async () => {
  await resetSchema()
  prompts.length = 0
  queue = new MemoryQueue()
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model }))
  registerChatProvider('bedrock', () => faithfulModel)

  const a = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
  const b = await createWebsite(adminCtx(), await seedClient(), { name: 'Beta', websiteUrl: 'https://beta.example' }, publicResolver)
  A = a.website.projectId
  B = b.website.projectId
  aSecret = a.credential.token
  aSecretId = a.credential.credential.id
  aClientId = a.website.clientId
  bSecret = b.credential.token
  const pk = await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: A, kind: 'publishable' }))
  aPublishable = pk.token
  aPublishableId = pk.credential.id
  await setAllowedOrigins(adminCtx(), A, ['https://shop.acme.example'])
  // The crawls queued at client creation would try the network; these tests index documents directly.
  await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)

  // Overlapping topics, different facts: any cross-client leak would show up as the wrong number.
  await addDoc(A, 'https://acme.example/shipping', 'Acme shipping', '## Shipping\n\nAcme standard shipping takes 3 business days. Express shipping costs 15 dollars.')
  await addDoc(A, 'https://acme.example/widget', 'XJ-9000 widget', '## XJ-9000\n\nThe XJ-9000 widget weighs 2 kilograms and has a 5 year warranty.')
  await addDoc(B, 'https://beta.example/shipping', 'Beta shipping', '## Shipping\n\nBeta standard shipping takes 9 business days. Express shipping costs 40 dollars.')
  await drain(queue, { queue } as never)
})

afterEach(() => {
  clearChatProviders()
  clearEmbeddingProviders()
  delete process.env.AI_CHAT_RPD
})

describe('answers come only from the key’s own client', () => {
  it('the same question gives each client its own facts, with server-built citations', async () => {
    const a = await search(aSecret, 'How long does standard shipping take?')
    expect(a.status).toBe(200)
    // The answer's tokens and the routing call's (40 in, 10 out).
    expect(a.body).toMatchObject({ insufficientContext: false, answerType: 'answer', answer: 'Acme standard shipping takes 3 business days. [c1]', usage: { inputTokens: 140, outputTokens: 30, estimated: false } })
    expect(a.body.sources).toEqual([
      { id: 'c1', pageId: expect.stringMatching(/^\d+$/), title: 'Acme shipping', url: 'https://acme.example/shipping', snippet: expect.stringContaining('Acme standard shipping'), similarity: expect.any(Number) },
    ])

    const b = await search(bSecret, 'How long does standard shipping take?')
    expect(b.body.answer).toBe('Beta standard shipping takes 9 business days. [c1]')
    expect(b.body.sources!.map((c) => c.url)).toEqual(['https://beta.example/shipping'])
  })

  it("the model never sees another client's content, any key, or platform configuration", async () => {
    await search(aSecret, 'How long does standard shipping take?')
    const prompt = prompts.map((p) => `${p.system}\n${p.user}`).join('\n')
    expect(prompt).toContain('Acme standard shipping')
    expect(prompt).not.toMatch(/Beta|beta\.example|9 business days/)
    expect(prompt).not.toMatch(/rag_(sk|pk)_|whsec_|DATABASE_URL|PAYLOAD_SECRET|RAG_MASTER|postgres:\/\//)
  })

  it('finds exact product codes through full-text search', async () => {
    const r = await search(aSecret, 'XJ-9000 warranty')
    expect(r.body.sources!.map((c) => c.url)).toEqual(['https://acme.example/widget'])
  })

  it('only indexed documents are searchable (not pending, tombstoned or superseded)', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_documents SET status = 'tombstoned', tombstoned_at = now() WHERE normalized_url = 'https://acme.example/shipping'`)
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect(r.body.sources ?? []).not.toContainEqual(expect.objectContaining({ url: 'https://acme.example/shipping' }))
  })
})

describe('no-answer behaviour', () => {
  it('declines when the content has no answer, and never invents a citation', async () => {
    const r = await search(aSecret, 'Who founded the company and when?')
    // The model was asked and declined: its tokens are reported.
    expect(r.body).toEqual({
      requestId: expect.any(String),
      answer: noAnswerText('Acme'),
      insufficientContext: true,
      answerType: 'not_found',
      sources: [],
      relatedQuestions: [],
      usage: { inputTokens: 140, outputTokens: 30, estimated: false },
      conversation: expect.objectContaining({ turn: 1 }),
    })
  })

  it('below the calibrated threshold, it gives no answer without calling the model for one', async () => {
    await updateWebsiteDetails(adminCtx(), A, { retrievalConfig: { similarityThreshold: 0.999 } }, publicResolver)
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect(r.body).toMatchObject({ answer: noAnswerText('Acme'), insufficientContext: true, answerType: 'not_found', sources: [] })
    expect(answerPrompts()).toHaveLength(0)
  })

  it('when the model declines but names an on-topic source, that page comes back to try (stored URL, one per page)', async () => {
    registerChatProvider('bedrock', () => ({
      provider: 'bedrock',
      model: 'fake-chat',
      async generate(req) {
        const shipping = /<source id="(c\d+)">\ntitle: Acme shipping/.exec(req.user)![1]!
        return { text: JSON.stringify({ answerable: false, answer: '', cited_ids: [], related_ids: [shipping, 'c99'] }), promptTokens: 100, completionTokens: 20 }
      },
    }))
    const r = await search(aSecret, 'Do you ship to Iceland by boat?')
    expect(r.body).toMatchObject({ answer: noAnswerText('Acme', true), insufficientContext: true })
    expect(r.body.sources!.map((s) => [s.id, s.url])).toEqual([['c1', 'https://acme.example/shipping']])
  })
})

describe('small talk', () => {
  const queryEmbeds = () => rawAs({ scope: 'platform' }, `SELECT 1 FROM rag_usage_events WHERE project_id = $1 AND kind = 'embed_query'`, [A])

  it('a greeting gets a friendly fixed reply, with no embedding, no model call and no counted search', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET quota_monthly_requests = 1 WHERE project_id = $1`, [A])
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    prompts.length = 0
    const before = (await queryEmbeds()).length

    // Over the quota now, yet small talk still answers: it costs nothing.
    const r = await search(aSecret, 'Hi!')
    expect(r.body).toEqual({
      requestId: expect.any(String),
      answer: "Hi! I'm Acme's AI assistant. I can answer your questions about Acme. What would you like to know?",
      insufficientContext: false,
      answerType: 'chat',
      sources: [],
      relatedQuestions: [],
      usage: { inputTokens: 0, outputTokens: 0, estimated: false },
      conversation: expect.objectContaining({ turn: 0 }),
    })
    expect(prompts).toHaveLength(0)
    expect(await queryEmbeds()).toHaveLength(before)
    expect((await search(aSecret, 'How long does standard shipping take?')).body.error?.code).toBe('quota_exceeded')

    const [row] = await rawAs<{ status: string; grounded: boolean | null }>({ scope: 'platform' }, `SELECT status, grounded FROM rag_search_logs WHERE project_id = $1 AND query_redacted = 'Hi!'`, [A])
    expect(row).toEqual({ status: 'answered', grounded: null })
  })

  it("greets with the site's own welcome message, and thanks in the widget's language", async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET widget_config = $2 WHERE project_id = $1`, [A, JSON.stringify({ welcomeMessage: 'Welcome to Acme! Ask about shipping or the XJ-9000.', language: 'fr' })])
    expect((await search(aSecret, 'hello there')).body.answer).toBe('Welcome to Acme! Ask about shipping or the XJ-9000.')
    expect((await search(aSecret, 'Merci beaucoup !')).body.answer).toBe('Avec plaisir ! Puis-je vous aider avec autre chose ?')
  })

  it('a question that starts with a greeting is searched without it, and greeted back', async () => {
    const r = await search(aSecret, 'Hi, how long does standard shipping take?')
    expect(r.body.answer).toMatch(/^Hi! .*3 business days/)
    expect(answerPrompts()).toHaveLength(1)
    expect(answerPrompts()[0]!.user).toContain('<question>\nhow long does standard shipping take?\n</question>')
  })

  it("isn't a turn of the conversation: the next question still follows on from the last real one", async () => {
    const first = await search(aSecret, 'How heavy is the XJ-9000 widget?')
    const thanks = await search(aSecret, { query: 'thanks', conversation: first.body.conversation!.token })
    expect(thanks.body.answer).toBe("You're welcome! Is there anything else you'd like to know?")
    expect(thanks.body.conversation).toMatchObject({ id: first.body.conversation!.id, turn: 1 })

    const follow = await search(aSecret, { query: 'What warranty does it have?', conversation: thanks.body.conversation!.token })
    expect(follow.body.answer).toMatch(/5 year warranty/)
    expect(follow.body.conversation).toMatchObject({ id: first.body.conversation!.id, turn: 2 })
  })
})

describe('keys, origins and CORS', () => {
  it.each([
    [null, 401, 'unauthorized'],
    ['rag_sk_aaaaaaaaaaaa_' + 'A'.repeat(43), 401, 'unauthorized'],
    ['nonsense', 401, 'unauthorized'],
  ])('refuses key %s', async (key, status, code) => {
    const r = await search(key, 'shipping')
    expect([r.status, r.body.error?.code]).toEqual([status, code])
  })

  it('a revoked key stops working at once', async () => {
    await withPlatformTx(adminCtx(), (db) => revoke(db, aSecretId))
    expect((await search(aSecret, 'shipping')).status).toBe(401)
  })

  it('publishable keys work only from allowed origins, with CORS for exactly that origin', async () => {
    const ok = await search(aPublishable, 'How long does standard shipping take?', { origin: 'https://shop.acme.example' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://shop.acme.example')
    expect(ok.headers.get('vary')).toBe('Origin')

    const wrong = await search(aPublishable, 'shipping', { origin: 'https://evil.example' })
    expect([wrong.status, wrong.body.error?.code]).toEqual([403, 'origin_not_allowed'])
    expect(wrong.headers.get('access-control-allow-origin')).toBeNull()
    expect((await search(aPublishable, 'shipping')).status).toBe(403) // no Origin at all
  })

  it('records each AI call against its key and channel; unreported token counts are kept as estimates', async () => {
    await search(aSecret, 'How long does standard shipping take?')
    await search(aPublishable, 'How long does standard shipping take?', { origin: 'https://shop.acme.example' })
    const ctx = createProjectContext({ projectId: A, actor: { type: 'system', job: 'playground' }, scopes: ['search:read'], meta: { requestId: 'req_pg', ip: null } })
    await runSearch(ctx, 'How long does standard shipping take?', { channel: 'playground', requestId: 'req_pg' })
    const rows = await rawAs<Record<string, unknown>>(
      { scope: 'platform' },
      `SELECT kind, via, credential_id::text AS key, input_tokens, output_tokens, estimated_input_tokens FROM rag_usage_events
       WHERE project_id = $1 AND kind <> 'embed_document' ORDER BY id`,
      [A],
    )
    // The fake embedder reports no token count, so query embeddings carry our estimate; the model reports its own.
    const embed = (via: string, key: string | null) => ({ kind: 'embed_query', via, key, input_tokens: null, output_tokens: null, estimated_input_tokens: expect.any(Number) })
    const generate = (via: string, key: string | null) => ({ kind: 'generate', via, key, input_tokens: 100, output_tokens: 20, estimated_input_tokens: null })
    const route = (via: string, key: string | null) => ({ kind: 'rewrite_query', via, key, input_tokens: 40, output_tokens: 10, estimated_input_tokens: null })
    // Routing and the first search run side by side, so their rows come in either order: compare per channel.
    const byChannel = [...rows].sort((a, b) => `${a.via} ${a.kind}`.localeCompare(`${b.via} ${b.kind}`))
    expect(byChannel).toEqual([
      embed('playground', null),
      generate('playground', null),
      route('playground', null),
      embed('publishable', aPublishableId),
      generate('publishable', aPublishableId),
      route('publishable', aPublishableId),
      embed('secret', aSecretId),
      generate('secret', aSecretId),
      route('secret', aSecretId),
    ])
    const indexing = await rawAs<{ via: string; input_tokens: number | null; estimated: boolean }>(
      { scope: 'platform' },
      `SELECT DISTINCT via, input_tokens, estimated_input_tokens > 0 AS estimated FROM rag_usage_events WHERE project_id = $1 AND kind = 'embed_document'`,
      [A],
    )
    expect(indexing).toEqual([{ via: 'indexing', input_tokens: null, estimated: true }])
  })

  it('secret keys never get CORS headers', async () => {
    const r = await search(aSecret, 'How long does standard shipping take?', { origin: 'https://shop.acme.example' })
    expect(r.status).toBe(200)
    expect(r.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('preflight answers only for origins some active client allows', async () => {
    const pre = (origin: string) =>
      OPTIONS(new NextRequest('http://localhost/api/v1/search', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } }), { params: Promise.resolve({}) })
    expect((await pre('https://shop.acme.example')).headers.get('access-control-allow-origin')).toBe('https://shop.acme.example')
    expect((await pre('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('request limits', () => {
  it('validates the body strictly', async () => {
    expect((await search(aSecret, { query: 'shipping', projectId: B })).body.error?.code).toBe('invalid_request') // no project choice in the body
    expect((await search(aSecret, { query: '   ' })).body.error?.code).toBe('invalid_request')
    expect((await search(aSecret, { query: 'x'.repeat(501) })).body.error?.code).toBe('invalid_request')
    expect((await search(aSecret, { query: 'x'.repeat(20_000) })).status).toBe(413)
  })

  it('rate-limits per key', async () => {
    await getPool().query(
      `INSERT INTO rag_rate_limits (bucket_key, window_start, count) VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 60) * 60), 60)`,
      [`cred:${aSecretId}:search`],
    )
    const r = await search(aSecret, 'shipping')
    expect([r.status, r.body.error?.code]).toEqual([429, 'rate_limited'])
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await search(bSecret, 'How long does standard shipping take?')).status).toBe(200) // other keys unaffected
  })

  it('enforces the monthly quota and alerts once at the soft limit', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET quota_monthly_requests = 2, quota_soft_pct = 50 WHERE project_id = $1`, [A])
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    const third = await search(aSecret, 'How long does standard shipping take?')
    expect([third.status, third.body.error?.code]).toEqual([429, 'quota_exceeded'])
    const alerts = await rawAs({ scope: 'platform' }, `SELECT 1 FROM rag_audit_logs WHERE action = 'quota.soft_limit' AND project_id = $1`, [A])
    expect(alerts).toHaveLength(1)
  })

  it('when the generation budget is used up: 503 with Retry-After, and the client is not charged', async () => {
    process.env.AI_CHAT_RPD = '1'
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect([r.status, r.body.error?.code]).toEqual([503, 'provider_unavailable'])
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0)
    const counter = await rawAs<{ requests: number }>({ scope: 'platform' }, 'SELECT requests FROM rag_usage_counters WHERE project_id = $1', [A])
    expect(counter[0]!.requests).toBe(1)
  })

  it('one client using up its daily share of answers leaves the others theirs', async () => {
    process.env.AI_CHAT_RPD = '20' // per-client share defaults to a tenth: 2
    for (let i = 0; i < 2; i++) expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    expect((await search(aSecret, 'How long does standard shipping take?')).body.error?.code).toBe('provider_unavailable')
    expect((await search(bSecret, 'How long does standard shipping take?')).status).toBe(200)
  })

  it("a client's websites draw on one daily share, so more public keys don't mean more answers", async () => {
    const sibling = await createWebsite(adminCtx(), aClientId, { name: 'Acme outlet', websiteUrl: 'https://outlet.acme.example' }, publicResolver)
    await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)
    await addDoc(sibling.website.projectId, 'https://outlet.acme.example/shipping', 'Outlet shipping', '## Shipping\n\nOutlet standard shipping takes 5 business days.')
    await drain(queue, { queue } as never)
    process.env.AI_CHAT_RPD = '20'
    for (let i = 0; i < 2; i++) expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    expect((await search(sibling.credential.token, 'How long does standard shipping take?')).body.error?.code).toBe('provider_unavailable')
  })

  it('a refused or cut-off answer fails the search but its billed tokens are recorded and metered', async () => {
    const refusing: ChatProvider = {
      provider: 'bedrock',
      model: 'fake-chat',
      generate: async () => {
        throw Object.assign(new ChatError('generation provider ran out of output tokens', false), { usage: { promptTokens: 300, completionTokens: 2000 } })
      },
    }
    registerChatProvider('bedrock', () => refusing)
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect(r.body.error?.code).toBe('provider_unavailable')
    const rows = await rawAs<{ input_tokens: number; output_tokens: number }>(
      { scope: 'platform' },
      `SELECT input_tokens, output_tokens FROM rag_usage_events WHERE project_id = $1 AND kind = 'generate'`,
      [A],
    )
    expect(rows).toEqual([{ input_tokens: 300, output_tokens: 2000 }])
    const [counter] = await rawAs<{ requests: number; tokens: string }>({ scope: 'platform' }, 'SELECT requests, tokens::text FROM rag_usage_counters WHERE project_id = $1', [A])
    // Not counted as a search (it failed), but the tokens are.
    expect(counter!.requests).toBe(0)
    expect(Number(counter!.tokens)).toBeGreaterThanOrEqual(2300)
  })

  it('search queries can use only part of the embedding budget, per client and in total', async () => {
    // Queries may use half of the 20 daily embedding requests (10) in total, and 6 per client.
    Object.assign(process.env, { AI_EMBED_RPD: '20', AI_QUERY_CLIENT_RPD: '6', AI_CHAT_RPM: '100' })
    try {
      for (let i = 0; i < 6; i++) expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
      expect((await search(aSecret, 'How long does standard shipping take?')).body.error?.code).toBe('provider_unavailable')
      for (let i = 0; i < 4; i++) expect((await search(bSecret, 'How long does standard shipping take?')).status).toBe(200)
      // B is within its own share, but all queries together have used their half; the other half is indexing's.
      expect((await search(bSecret, 'How long does standard shipping take?')).body.error?.code).toBe('provider_unavailable')
    } finally {
      delete process.env.AI_EMBED_RPD
      delete process.env.AI_QUERY_CLIENT_RPD
      delete process.env.AI_CHAT_RPM
    }
  })

  it('without a configured provider: 503, nothing leaks', async () => {
    clearChatProviders()
    const key = process.env.GEMINI_API_KEY
    delete process.env.GEMINI_API_KEY
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect(r.body).toEqual({ error: { code: 'provider_unavailable', message: 'Search is temporarily unavailable. Try again shortly.', requestId: expect.any(String) } })
    if (key) process.env.GEMINI_API_KEY = key
  })
})

describe('logging and privacy', () => {
  it('logs searches with the query redacted and no answer unless the client opted in', async () => {
    await search(aSecret, 'How long does standard shipping take to jane@example.com?')
    const [row] = await rawAs<{ query_redacted: string; answer: string | null; status: string; grounded: boolean; retrieved: unknown[]; channel: string; credential_id: string }>(
      { scope: 'platform' },
      'SELECT query_redacted, answer, status, grounded, retrieved, channel, credential_id::text FROM rag_search_logs WHERE project_id = $1',
      [A],
    )
    expect(row).toMatchObject({ query_redacted: 'How long does standard shipping take to [email]?', answer: null, status: 'answered', grounded: true, channel: 'api', credential_id: aSecretId })
    expect(row!.retrieved.length).toBeGreaterThan(0)

    await updateWebsiteDetails(adminCtx(), A, { storeAnswers: true }, publicResolver)
    await search(aSecret, 'How long does standard shipping take?')
    const stored = await rawAs<{ answer: string | null }>({ scope: 'platform' }, 'SELECT answer FROM rag_search_logs WHERE project_id = $1 ORDER BY id DESC LIMIT 1', [A])
    expect(stored[0]!.answer).toContain('3 business days')
  })

  it('deletes logs older than the client retention period', async () => {
    await search(aSecret, 'How long does standard shipping take?')
    await rawAs({ scope: 'platform' }, `UPDATE rag_search_logs SET created_at = now() - interval '31 days'`)
    await search(aSecret, 'How long does standard shipping take?')
    expect(await runRetention()).toBe(1)
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_search_logs WHERE project_id = $1', [A])).toHaveLength(1)
  })
})

describe('playground', () => {
  it('returns retrieved chunks and scores, and does not count against the client quota', async () => {
    const ctx = createProjectContext({ projectId: A, actor: { type: 'system', job: 'playground' }, scopes: ['search:read'], meta: { requestId: 'req_pg', ip: null } })
    const r = await runSearch(ctx, 'How long does standard shipping take?', { channel: 'playground', requestId: 'req_pg', includeDebug: true })
    expect(r.grounded).toBe(true)
    expect(r.debug!.retrieved[0]).toMatchObject({ id: 'c1', url: 'https://acme.example/shipping', similarity: expect.any(Number) })
    expect(r.debug!.model).toBe('fake-chat')
    const counter = await rawAs<{ requests: number }>({ scope: 'platform' }, 'SELECT requests FROM rag_usage_counters WHERE project_id = $1', [A])
    expect(counter[0]?.requests ?? 0).toBe(0)
  })
})

describe('keyword matching', () => {
  const ctx = () => createProjectContext({ projectId: A, actor: { type: 'system', job: 'playground' }, scopes: ['search:read'], meta: { requestId: 'req_kw', ip: null } })
  const keywordHits = async (q: string) =>
    (await runSearch(ctx(), q, { channel: 'playground', requestId: 'req_kw', includeDebug: true })).debug!.retrieved.filter((c) => c.keywordRank !== null).map((c) => [c.url, c.keywordRank] as const)

  it("finds a passage that has the question's rare words even when it lacks the common ones", async () => {
    // "Acme", "give" and "warranty" aren't all in the widget passage; requiring every word used to miss it.
    const hits = await keywordHits('What warranty does Acme give on the XJ-9000?')
    expect(hits[0]?.[0]).toBe('https://acme.example/widget')
  })

  it('ranks by how rare the matched words are on the site, not by how often a common word repeats', async () => {
    await addDoc(A, 'https://acme.example/news', 'Acme news', `## News\n\n${'Acme ships news about Acme and Acme products. '.repeat(20)}`)
    await drain(queue, { queue } as never)
    const hits = await keywordHits('Acme XJ-9000 warranty')
    expect(hits[0]?.[0]).toBe('https://acme.example/widget')
  })
})

describe('retrieval SQL', () => {
  it('filters by project inside the statement, in both the vector and the keyword scans', async () => {
    const space = { id: 1, provider: 'gemini', model: 'gemini-embedding-001', dimensions: 768, modelVersion: 'gemini-embedding-001@768', tableName: 'rag_chunk_vectors_s1' }
    const vector = `[${Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`
    const plan = await rawAs<{ 'QUERY PLAN': string }>({ scope: 'project', projectId: A }, `EXPLAIN (COSTS OFF) ${hybridSql(space, 1)}`, [A, vector, 'shipping', 40, 24, 'english'])
    const text = plan.map((r) => r['QUERY PLAN']).join('\n')
    expect(text).toMatch(/rag_chunk_vectors_s1[\s\S]*project_id = /)
    expect(text).toMatch(/rag_document_chunks[\s\S]*project_id = /)
    expect(text).not.toMatch(new RegExp(B))
  })
})

describe('client-level status and quotas (v2)', () => {
  const clientOf = async (projectId: string) =>
    (await rawAs<{ client_id: string }>({ scope: 'platform' }, 'SELECT client_id FROM rag_websites WHERE project_id = $1', [projectId]))[0]!.client_id

  /** A second website of A's client, with its own key and the same shipping page. */
  async function siblingOfA(): Promise<{ projectId: string; secret: string }> {
    const created = await createWebsite(adminCtx(), await clientOf(A), { name: 'Acme help', websiteUrl: 'https://help.acme.example' }, publicResolver)
    await rawAs({ scope: 'platform' }, `UPDATE rag_crawl_jobs SET state = 'cancelled', dispatch_requested_at = NULL`)
    await addDoc(created.website.projectId, 'https://help.acme.example/shipping', 'Acme shipping help', '## Shipping\n\nAcme standard shipping takes 3 business days.')
    await drain(queue, { queue } as never)
    return { projectId: created.website.projectId, secret: created.credential.token }
  }

  it('counts searches of all the client’s websites against one monthly quota, alerting once', async () => {
    await rawAs({ scope: 'platform' }, 'UPDATE rag_clients SET monthly_searches = 2 WHERE client_id = $1', [await clientOf(A)])
    const sibling = await siblingOfA()
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200)
    expect((await search(sibling.secret, 'How long does standard shipping take?')).status).toBe(200)
    const third = await search(aSecret, 'How long does standard shipping take?')
    expect([third.status, third.body.error?.code]).toEqual([429, 'quota_exceeded'])
    expect((await search(bSecret, 'How long does standard shipping take?')).status).toBe(200) // another client is unaffected
    const alerts = await rawAs({ scope: 'platform' }, `SELECT 1 FROM rag_audit_logs WHERE action = 'quota.client_soft_limit' AND target_id = $1`, [await clientOf(A)])
    expect(alerts).toHaveLength(1)
  })

  it('a throttling plan keeps serving a few searches a minute after the quota', async () => {
    const plans = await rawAs<{ id: number }>(
      { scope: 'platform' },
      `INSERT INTO rag_plans (code, name, monthly_searches, over_quota, throttle_per_minute) VALUES ('soft', 'Soft', 1, 'throttle', 1) RETURNING id`,
    )
    await rawAs({ scope: 'platform' }, 'UPDATE rag_clients SET plan_id = $1 WHERE client_id = $2', [plans[0]!.id, await clientOf(A)])
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200) // within the quota
    expect((await search(aSecret, 'How long does standard shipping take?')).status).toBe(200) // over it: throttled, still served
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect([r.status, r.body.error?.code]).toEqual([429, 'quota_exceeded'])
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('an inactive or suspended client gets client_inactive; the playground still works for admins', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_clients SET status = 'suspended', status_reason = 'test' WHERE client_id = $1`, [await clientOf(A)])
    const r = await search(aSecret, 'How long does standard shipping take?')
    expect([r.status, r.body.error?.code]).toEqual([401, 'unauthorized'])
    const playground = await runSearch(projectCtx(A), 'How long does standard shipping take?', { channel: 'playground', requestId: 'req_pg' })
    expect(playground.grounded).toBe(true)
  })
})

describe('conversations (follow-up questions)', () => {
  const logs = () =>
    rawAs<{ turn: number; conversation_id: string; standalone_query_redacted: string | null; prompt_tokens: number | null }>(
      { scope: 'platform' },
      'SELECT turn, conversation_id::text, standalone_query_redacted, prompt_tokens FROM rag_search_logs WHERE project_id = $1 ORDER BY id',
      [A],
    )

  it('a follow-up is understood through its conversation; on its own the same question has no answer', async () => {
    const first = await search(aSecret, 'How heavy is the XJ-9000 widget?')
    expect(first.body.conversation).toMatchObject({ turn: 1, token: expect.stringMatching(/^cv1\./) })
    const alone = await search(aSecret, 'What warranty does it have?')
    expect(alone.body.insufficientContext).toBe(true)

    prompts.length = 0
    const follow = await search(aSecret, { query: 'What warranty does it have?', conversation: first.body.conversation!.token })
    expect(follow.status).toBe(200)
    expect(follow.body.insufficientContext).toBe(false)
    expect(follow.body.answer).toMatch(/5 year warranty/)
    expect(follow.body.sources!.map((s) => s.url)).toEqual(['https://acme.example/widget'])
    expect(follow.body.conversation).toMatchObject({ id: first.body.conversation!.id, turn: 2 })

    // One routing call (which also rewrites the follow-up), then the answer with the earlier turn as history (never
    // as a source).
    expect(prompts).toHaveLength(2)
    expect(prompts[0]!.system).toContain('standalone search query')
    expect(prompts[0]!.user).toContain('Visitor: How heavy is the XJ-9000 widget?')
    expect(prompts[1]!.system).toMatch(/\d+\. The <history> block/)
    const history = /<history>\n([\s\S]*?)\n<\/history>/.exec(prompts[1]!.user)![1]!
    expect(history.split('\n')).toEqual(['Visitor: How heavy is the XJ-9000 widget?', expect.stringMatching(/^Assistant: .*2 kilograms/)])
    expect(history).not.toMatch(/\[c\d\]/)
    // The rewrite's tokens count with the answer's: in the response, the usage records and the logs.
    expect(follow.body.usage).toEqual({ inputTokens: 140, outputTokens: 30, estimated: false })
    // A routing call for each of the three searches.
    const rewrites = await rawAs<{ via: string; input_tokens: number }>({ scope: 'platform' }, `SELECT via, input_tokens FROM rag_usage_events WHERE project_id = $1 AND kind = 'rewrite_query' ORDER BY id`, [A])
    expect(rewrites).toEqual([1, 2, 3].map(() => ({ via: 'secret', input_tokens: 40 })))

    const rows = await logs()
    expect(rows.map((r) => [r.turn, r.standalone_query_redacted])).toEqual([
      [1, null],
      [1, null],
      [2, 'What warranty does the XJ-9000 widget have?'],
    ])
    expect(rows[2]!.conversation_id).toBe(first.body.conversation!.id)
    expect(rows[1]!.conversation_id).not.toBe(first.body.conversation!.id)
    expect(rows[2]!.prompt_tokens).toBe(140)
  })

  it('a token works only on its own website; expired or foreign ones are refused before any work, junk is invalid', async () => {
    const first = await search(aSecret, 'How heavy is the XJ-9000 widget?')
    const onB = await search(bSecret, { query: 'What warranty does it have?', conversation: first.body.conversation!.token })
    expect([onB.status, onB.body.error?.code]).toEqual([409, 'conversation_expired'])
    const old = sealConversation(A, withTurn(newConversation(1_000), { q: 'Old question', a: 'Old answer' }), 1_000)
    const expired = await search(aSecret, { query: 'What warranty does it have?', conversation: old })
    expect([expired.status, expired.body.error?.code]).toEqual([409, 'conversation_expired'])
    const junk = await search(aSecret, { query: 'What warranty does it have?', conversation: 'not a token' })
    expect([junk.status, junk.body.error?.code]).toEqual([400, 'invalid_request'])
    expect(await logs()).toHaveLength(1)
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_search_logs WHERE project_id = $1', [B])).toEqual([])
  })

  it('if the rewrite fails, the earlier and new questions are searched together, and its billed tokens still count', async () => {
    const first = await search(aSecret, 'How heavy is the XJ-9000 widget?')
    const flaky: ChatProvider = {
      provider: 'bedrock',
      model: 'fake-chat',
      async generate(req) {
        if ('question' in ((req.jsonSchema as { properties?: object }).properties ?? {})) {
          throw Object.assign(new ChatError('generation provider refused', false), { usage: { promptTokens: 30, completionTokens: 0 } })
        }
        return faithfulModel.generate(req)
      },
    }
    registerChatProvider('bedrock', () => flaky)
    const follow = await search(aSecret, { query: 'What warranty does it have?', conversation: first.body.conversation!.token })
    expect(follow.body.insufficientContext).toBe(false)
    expect(follow.body.sources!.map((s) => s.url)).toEqual(['https://acme.example/widget'])
    expect(follow.body.usage).toEqual({ inputTokens: 130, outputTokens: 20, estimated: false })
    expect((await logs()).at(-1)).toMatchObject({ turn: 2, standalone_query_redacted: null })
    // The first search's routing call, then the failed one's billed tokens.
    const rewrites = await rawAs<{ input_tokens: number }>({ scope: 'platform' }, `SELECT input_tokens FROM rag_usage_events WHERE project_id = $1 AND kind = 'rewrite_query' ORDER BY id`, [A])
    expect(rewrites).toEqual([{ input_tokens: 40 }, { input_tokens: 30 }])
  })

  it('only the last three turns travel; the conversation keeps its ID and counts turns', async () => {
    let token: string | undefined
    let id: string | undefined
    for (const q of ['How long does standard shipping take?', 'How much is express shipping?', 'How heavy is the XJ-9000 widget?', 'What warranty does it have?', 'How heavy is it?']) {
      const r = await search(aSecret, token ? { query: q, conversation: token } : q)
      expect(r.status).toBe(200)
      id ??= r.body.conversation!.id
      expect(r.body.conversation!.id).toBe(id)
      token = r.body.conversation!.token
    }
    expect((await logs()).map((r) => r.turn)).toEqual([1, 2, 3, 4, 5])
    const lastAnswerPrompt = prompts.at(-1)!.user
    expect(lastAnswerPrompt).not.toContain('Visitor: How long does standard shipping take?')
    expect(lastAnswerPrompt).toContain('Visitor: How much is express shipping?')
  })
})

describe('latest news and the source of an answer', () => {
  const dated = async (url: string, title: string, body: string, metadata: Record<string, unknown>) => {
    await addDoc(A, url, title, body)
    await rawAs({ scope: 'platform' }, `UPDATE rag_documents SET metadata = $3 WHERE project_id = $1 AND normalized_url = $2`, [A, url, JSON.stringify(metadata)])
  }

  it('"latest" starts from the news listing and the newest dated articles, never from undated ones', async () => {
    await dated('https://acme.example/media/news', 'News', 'Plant opens, 18 December 2026. Results are out, 10 August 2026.', { pageType: 'blog' })
    await dated('https://acme.example/media/news/results', 'Results', 'Results are out for the year.', { pageType: 'blog', publishedAt: '2026-08-10' })
    await dated('https://acme.example/media/news/plant', 'Plant opens', 'The new plant opens its doors.', { pageType: 'blog', publishedAt: '2026-12-18' })
    await dated('https://acme.example/blog/bearing-basics', 'Bearing basics', 'What a bearing is and does.', { pageType: 'blog' })
    await drain(queue, { queue } as never)
    const pages = await withProjectTx(projectCtx(A), (db) => pagesForPeriod(db, 'latest'))
    expect(pages.map((p) => p.sourceUrl)).toEqual(['https://acme.example/media/news', 'https://acme.example/media/news/plant', 'https://acme.example/media/news/results'])
    expect((await withProjectTx(projectCtx(A), (db) => pagesForPeriod(db, '2026-12'))).map((p) => p.title)).toEqual(['Plant opens'])
  })

  it('"share the source" gives the pages the last answer cited, without another answer call', async () => {
    registerChatProvider('bedrock', () => ({
      ...faithfulModel,
      async generate(req) {
        const routing = 'asks_source' in ((req.jsonSchema as { properties?: object }).properties ?? {})
        if (routing && req.user.includes('share the source')) return { text: JSON.stringify({ question: 'Source of the answer', asks_source: true }), promptTokens: 40, completionTokens: 10 }
        return faithfulModel.generate(req)
      },
    }))
    const first = await search(aSecret, 'How heavy is the XJ-9000 widget?')
    prompts.length = 0
    const r = await search(aSecret, { query: 'Can you share the source?', conversation: first.body.conversation!.token })
    expect(r.body).toMatchObject({ insufficientContext: false, answerType: 'answer' })
    expect(r.body.answer).toMatch(/^That answer came from this page:\n- .+ \[c1\]$/)
    expect(r.body.sources!.map((s) => s.url)).toEqual(first.body.sources!.map((s) => s.url))
    expect(answerPrompts()).toHaveLength(0)
    // Asked with nothing before it, it is an ordinary question.
    expect((await search(aSecret, 'Can you share the source?')).body.insufficientContext).toBe(true)
  })

  it('a second search that finds the same passages is not asked again', async () => {
    let answers = 0
    registerChatProvider('bedrock', () => ({
      provider: 'bedrock',
      model: 'fake-chat',
      async generate(req) {
        if ('question' in ((req.jsonSchema as { properties?: object }).properties ?? {})) return { text: JSON.stringify({ question: 'Acme parking', broader_query: 'Acme parking' + ' places' }), promptTokens: 40, completionTokens: 10 }
        answers++
        return { text: JSON.stringify({ answerable: false, answer: '', cited_ids: [] }), promptTokens: 100, completionTokens: 20 }
      },
    }))
    expect((await search(aSecret, 'Is there parking at Acme?')).body.answerType).toBe('not_found')
    expect(answers).toBe(1)
  })
})
