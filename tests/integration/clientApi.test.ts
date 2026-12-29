import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { POST as mint } from '@/app/api/v1/auth/token/route'
import { GET as config, OPTIONS as configPreflight } from '@/app/api/v1/config/route'
import { POST as feedback } from '@/app/api/v1/feedback/route'
import { POST as search } from '@/app/api/v1/search/route'
import { GET as usage } from '@/app/api/v1/usage/route'
import { ChatError, clearChatProviders, registerChatProvider, type ChatProvider } from '@/rag/ai/chat'
import { createFakeEmbedder } from '@/rag/ai/fake'
import { clearEmbeddingProviders, registerEmbeddingProvider } from '@/rag/ai/registry'
import { changeClientStatus } from '@/rag/clients/service'
import { mintAccessToken } from '@/rag/credentials/accessToken'
import { issueCredential, revoke } from '@/rag/credentials/service'
import { getPool } from '@/rag/db/pool'
import { ensureWebsiteSource } from '@/rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '@/rag/db/repositories/documents'
import { withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { changeWebsiteStatus, createWebsite, setAllowedOrigins, updateWebsiteDetails } from '@/rag/websites/service'
import { setWidget } from '@/rag/websites/widget'

import { drain, MemoryQueue } from './crawlHarness'
import { adminCtx, projectCtx, publicResolver, rawAs, resetSchema, seedClient } from './helpers'

/** The client-facing API v1 through its real route handlers (PLAN_V2 §6.1, §11): tokens, config, SSE, feedback, usage. */

const SHOP = 'https://shop.acme.example'
let chatFails = false

const model: ChatProvider = {
  provider: 'bedrock',
  model: 'fake-chat',
  async generate(req) {
    if (chatFails) throw new ChatError('generation provider returned HTTP 503', true, 503)
    // The search's routing call (retrieval/intent.ts): keeps the question as it is.
    if ('question' in ((req.jsonSchema as { properties?: object }).properties ?? {})) {
      return { text: JSON.stringify({ question: /<question>\n([\s\S]*?)\n<\/question>/.exec(req.user)![1] }), promptTokens: 40, completionTokens: 10 }
    }
    const m = /<source id="(c\d+)">\n[\s\S]*?\n---\n([\s\S]*?)\n<\/source>/.exec(req.user)
    const sentence = m?.[2]!.split(/(?<=\.)\s/)[0] ?? ''
    return { text: JSON.stringify({ answerable: !!m, answer: m ? `${sentence} [${m[1]}]` : '', cited_ids: m ? [m[1]] : [] }), promptTokens: 100, completionTokens: 20 }
  },
}

let queue: MemoryQueue
let A: string
let B: string
let aClient: string
let aSecret: string
let aSecretId: string
let aPublishable: string
let bSecret: string

const post = (handler: typeof search, url: string, key: string | null, body: unknown, headers: Record<string, string> = {}) =>
  handler(
    new NextRequest(`http://localhost${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  )
const get = (handler: typeof config, url: string, key: string | null, headers: Record<string, string> = {}) =>
  handler(new NextRequest(`http://localhost${url}`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } }), { params: Promise.resolve({}) })

async function token(key: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await post(mint, '/api/v1/auth/token', key, body)
  expect(res.status).toBe(201)
  return ((await res.json()) as { accessToken: string }).accessToken
}
const ask = (key: string, query = 'How long does standard shipping take?', headers: Record<string, string> = {}) => post(search, '/api/v1/search', key, { query }, headers)

/** Parses a server-sent event stream into [event, data] pairs (comments are kept as ['comment', text]). */
function events(text: string): [string, unknown][] {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      if (block.startsWith(':')) return ['comment', block.slice(1).trim()]
      const event = /^event: (.+)$/m.exec(block)![1]!
      return [event, JSON.parse(/^data: (.+)$/m.exec(block)![1]!)]
    })
}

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
      crawlJobId: null,
    })
  })
}

beforeEach(async () => {
  await resetSchema()
  chatFails = false
  queue = new MemoryQueue()
  registerEmbeddingProvider('bedrock', (space) => createFakeEmbedder({ dimensions: space.dimensions, model: space.model }))
  registerChatProvider('bedrock', () => model)
  aClient = await seedClient('Acme Ltd')
  const a = await createWebsite(adminCtx(), aClient, { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
  const b = await createWebsite(adminCtx(), await seedClient('Beta Ltd'), { name: 'Beta', websiteUrl: 'https://beta.example' }, publicResolver)
  A = a.website.projectId
  B = b.website.projectId
  aSecret = a.credential.token
  aSecretId = a.credential.credential.id
  bSecret = b.credential.token
  aPublishable = (await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: A, kind: 'publishable' }))).token
  await setAllowedOrigins(adminCtx(), A, [SHOP])
  await addDoc(A, 'https://acme.example/shipping', 'Acme shipping', '## Shipping\n\nAcme standard shipping takes 3 business days. Express shipping costs 15 dollars.')
  await addDoc(B, 'https://beta.example/shipping', 'Beta shipping', '## Shipping\n\nBeta standard shipping takes 9 business days.')
  await drain(queue, { queue } as never)
})

afterEach(() => {
  clearChatProviders()
  clearEmbeddingProviders()
})

describe('access tokens', () => {
  it('a secret key mints one; it searches as a browser credential (CORS only for an allowed origin)', async () => {
    const res = await post(mint, '/api/v1/auth/token', aSecret, {})
    expect(res.status).toBe(201)
    const body = (await res.json()) as { accessToken: string; tokenType: string; expiresAt: string }
    expect(body).toMatchObject({ accessToken: expect.stringMatching(/^rag_at_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/), tokenType: 'Bearer' })
    expect(Math.abs(new Date(body.expiresAt).getTime() - (Date.now() + 600_000))).toBeLessThan(5_000)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()

    const fromShop = await ask(body.accessToken, undefined, { origin: SHOP })
    expect(fromShop.status).toBe(200)
    expect(fromShop.headers.get('access-control-allow-origin')).toBe(SHOP)
    expect(((await fromShop.json()) as { answer: string }).answer).toContain('3 business days')
    expect((await ask(body.accessToken)).status).toBe(200) // from a server: no Origin, no CORS

    // Only a secret key can mint, and a token can't mint another.
    expect((await post(mint, '/api/v1/auth/token', aPublishable, {}, { origin: SHOP })).status).toBe(403)
    expect((await post(mint, '/api/v1/auth/token', body.accessToken, {})).status).toBe(403)
  })

  it('refuses tampered, expired, future and over-long tokens, without saying why', async () => {
    const good = await token(aSecret)
    const [head, sig] = good.split('.')
    const flipped = `${head}.${sig!.slice(0, -1)}${sig!.endsWith('A') ? 'B' : 'A'}`
    const payload = JSON.parse(Buffer.from(head!.slice('rag_at_'.length), 'base64url').toString()) as Record<string, unknown>
    const forged = `rag_at_${Buffer.from(JSON.stringify({ ...payload, wid: B })).toString('base64url')}.${sig}`
    const now = Math.floor(Date.now() / 1000)
    const ids = { websiteId: A, clientId: aClient, credentialId: aSecretId }
    const expired = mintAccessToken({ ...ids, ttlSeconds: 60 }, now - 200).token // ended 140 s ago
    const withinSkew = mintAccessToken({ ...ids, ttlSeconds: 60 }, now - 90).token // ended 30 s ago: allowed
    const future = mintAccessToken({ ...ids, ttlSeconds: 600 }, now + 600).token
    for (const bad of [flipped, forged, expired, future, 'rag_at_x.y', `${good}x`]) {
      const r = await ask(bad)
      expect([bad.slice(0, 12), r.status, ((await r.json()) as { error: { code: string } }).error.code]).toEqual([bad.slice(0, 12), 401, 'unauthorized'])
    }
    expect((await ask(withinSkew)).status).toBe(200)
  })

  it('a bound token works only from its origin; a browser origin must always be allowed', async () => {
    const bound = await token(aSecret, { origin: SHOP })
    expect((await ask(bound, undefined, { origin: SHOP })).status).toBe(200)
    expect((await ask(bound, undefined, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await ask(bound)).status).toBe(403) // no Origin at all
    expect((await ask(await token(aSecret), undefined, { origin: 'https://evil.example' })).status).toBe(403)
    const notAllowed = await post(mint, '/api/v1/auth/token', aSecret, { origin: 'https://evil.example' })
    expect([notAllowed.status, ((await notAllowed.json()) as { error: { code: string } }).error.code]).toEqual([400, 'invalid_request'])
  })

  it('revoking the parent key, or deactivating the website or its client, stops tokens at the next request', async () => {
    const t = await token(aSecret)
    await changeWebsiteStatus(adminCtx(), A, 'inactive')
    expect((await ask(t)).status).toBe(401)
    await changeWebsiteStatus(adminCtx(), A, 'active')
    expect((await ask(t)).status).toBe(200)
    await changeClientStatus(adminCtx(), aClient, 'suspended', 'Invoice overdue')
    expect((await ask(t)).status).toBe(401)
    await changeClientStatus(adminCtx(), aClient, 'active')
    await withPlatformTx(adminCtx(), (db) => revoke(db, aSecretId))
    expect((await ask(t)).status).toBe(401)
    // The widget can read the refusal from an allowed origin (to renew its token); an unknown origin still can't.
    const fromShop = await ask(t, undefined, { origin: SHOP })
    expect([fromShop.status, fromShop.headers.get('access-control-allow-origin')]).toEqual([401, SHOP])
    const fromElsewhere = await ask(t, undefined, { origin: 'https://evil.example' })
    expect([fromElsewhere.status, fromElsewhere.headers.get('access-control-allow-origin')]).toEqual([401, null])
  })

  it('10 searches a minute per visitor; the subject is never stored, only its HMAC', async () => {
    const t = await token(aSecret, { subject: 'user-42@acme.example' })
    for (let i = 0; i < 10; i++) expect((await ask(t)).status).toBe(200)
    const eleventh = await ask(t)
    expect(eleventh.status).toBe(429)
    expect(eleventh.headers.get('retry-after')).toMatch(/^\d+$/)
    expect((await ask(await token(aSecret, { subject: 'someone-else' }))).status).toBe(200)
    const payload = JSON.parse(Buffer.from(t.split('.')[0]!.slice('rag_at_'.length), 'base64url').toString()) as { sub: string }
    expect(payload.sub).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const leaked = await rawAs<{ n: number }>({ scope: 'platform' }, `SELECT count(*)::int AS n FROM rag_search_logs WHERE query_redacted LIKE '%user-42%' OR answer LIKE '%user-42%'`)
    expect(leaked[0]!.n).toBe(0)
  })

  it('minting is limited per key', async () => {
    await getPool().query(
      `INSERT INTO rag_rate_limits (bucket_key, window_start, count) VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 60) * 60), 120)`,
      [`cred:${aSecretId}:mint`],
    )
    expect((await post(mint, '/api/v1/auth/token', aSecret, {})).status).toBe(429)
  })
})

describe('widget config', () => {
  it("browsers read the website's widget settings; defaults until an admin changes them", async () => {
    const res = await get(config, '/api/v1/config', aPublishable, { origin: SHOP })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe(SHOP)
    expect(res.headers.get('access-control-expose-headers')).toBe('x-request-id, retry-after')
    // Until an admin sets them, the brand, topics and starter questions come from the site's own pages.
    expect(await res.json()).toEqual({
      website: { name: 'Acme' },
      widget: expect.objectContaining({ assistantName: 'Site assistant', theme: 'auto', position: 'bottom-right', suggestedQuestions: expect.any(Array), logoUrl: null }),
      assistant: expect.objectContaining({ brandName: expect.any(String), assistantName: expect.stringMatching(/AI assistant$/), helpTopics: expect.any(Array) }),
      limits: { maxQueryChars: 500 },
      streaming: true,
    })
    await setWidget(adminCtx(), A, { assistantName: 'Acme helper', suggestedQuestions: ['Shipping times?'], primaryColor: '#123456' })
    const after = (await (await get(config, '/api/v1/config', await token(aSecret))).json()) as { widget: Record<string, unknown> }
    expect(after.widget).toMatchObject({ assistantName: 'Acme helper', suggestedQuestions: ['Shipping times?'], primaryColor: '#123456', welcomeMessage: 'Ask a question about this website.' })
    expect((await get(config, '/api/v1/config', null)).status).toBe(401)
    const pre = await configPreflight(new NextRequest('http://localhost/api/v1/config', { method: 'OPTIONS', headers: { origin: SHOP } }), { params: Promise.resolve({}) })
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS')
  })
})

describe('streamed answers (SSE)', () => {
  it('progress, then the checked answer in pieces, its sources and done', async () => {
    const res = await post(search, '/api/v1/search', aPublishable, { query: 'How long does standard shipping take?', stream: true }, { origin: SHOP })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('access-control-allow-origin')).toBe(SHOP)
    const ev = events(await res.text())
    expect(ev.map(([e]) => e).filter((e) => e !== 'answer')).toEqual(['status', 'status', 'sources', 'done'])
    expect(ev.filter(([e]) => e === 'status').map(([, d]) => d)).toEqual([{ stage: 'retrieving' }, { stage: 'generating' }])
    const answer = ev.filter(([e]) => e === 'answer').map(([, d]) => (d as { delta: string }).delta)
    expect(answer.length).toBeGreaterThan(1)
    expect(answer.join('')).toBe('Acme standard shipping takes 3 business days. [c1]')
    expect(ev.find(([e]) => e === 'sources')![1]).toEqual({ sources: [expect.objectContaining({ id: 'c1', url: 'https://acme.example/shipping' })] })
    expect(ev.at(-1)![1]).toEqual({
      requestId: res.headers.get('x-request-id'),
      insufficientContext: false,
      answerType: 'answer',
      relatedQuestions: [],
      // The answer's tokens and the routing call's.
      usage: { inputTokens: 140, outputTokens: 30, estimated: false },
      conversation: { id: expect.any(String), turn: 1, token: expect.stringMatching(/^cv1\./) },
    })
    // A follow-up streams the same way; an expired conversation is refused before the stream opens.
    const token = (ev.at(-1)![1] as { conversation: { token: string } }).conversation.token
    const follow = await post(search, '/api/v1/search', aPublishable, { query: 'And express shipping?', stream: true, conversation: token }, { origin: SHOP })
    expect(events(await follow.text()).at(-1)![1]).toMatchObject({ conversation: { turn: 2 } })
    const altered = `${token.slice(0, -6)}${token.endsWith('AAAAAA') ? 'BBBBBB' : 'AAAAAA'}`
    const expired = await post(search, '/api/v1/search', aPublishable, { query: 'And express?', stream: true, conversation: altered }, { origin: SHOP })
    expect([expired.status, expired.headers.get('content-type'), expired.headers.get('access-control-allow-origin')]).toEqual([409, 'application/json; charset=utf-8', SHOP])
  })

  it('errors before the stream opens are ordinary JSON; after it opens, an error event', async () => {
    const unauthorized = await post(search, '/api/v1/search', 'nonsense', { query: 'x', stream: true })
    expect([unauthorized.status, unauthorized.headers.get('content-type')]).toEqual([401, 'application/json; charset=utf-8'])
    const empty = await post(search, '/api/v1/search', aSecret, { query: '   ', stream: true })
    expect(empty.status).toBe(400)
    await updateWebsiteDetails(adminCtx(), A, { quotaMonthlyRequests: 0 }, publicResolver)
    const quota = await post(search, '/api/v1/search', aPublishable, { query: 'shipping time', stream: true }, { origin: SHOP })
    expect([quota.status, ((await quota.json()) as { error: { code: string } }).error.code]).toEqual([429, 'quota_exceeded'])
    expect(quota.headers.get('access-control-allow-origin')).toBe(SHOP)
    await updateWebsiteDetails(adminCtx(), A, { quotaMonthlyRequests: null }, publicResolver)

    chatFails = true
    const failed = await post(search, '/api/v1/search', aSecret, { query: 'How long does standard shipping take?', stream: true })
    expect(failed.status).toBe(200)
    const ev = events(await failed.text())
    expect(ev.map(([e]) => e)).toEqual(['status', 'status', 'error'])
    expect(ev[2]![1]).toEqual({ error: { code: 'provider_unavailable', message: expect.any(String), requestId: failed.headers.get('x-request-id') } })
  })
})

describe('feedback', () => {
  const requestIdOf = async (key: string, headers: Record<string, string> = {}) => ((await (await ask(key, undefined, headers)).json()) as { requestId: string }).requestId
  const rate = (key: string, body: unknown, headers: Record<string, string> = {}) => post(feedback, '/api/v1/feedback', key, body, headers)
  const stored = () => rawAs<{ rating: number; comment_redacted: string | null }>({ scope: 'platform' }, 'SELECT rating, comment_redacted FROM rag_search_feedback')

  it("rates this website's search; the last rating wins and the comment is redacted", async () => {
    const id = await requestIdOf(aPublishable, { origin: SHOP })
    const up = await rate(aPublishable, { requestId: id, rating: 'up', comment: 'Great, mail me at jane.doe@example.com' }, { origin: SHOP })
    expect(up.status).toBe(204)
    expect(up.headers.get('access-control-allow-origin')).toBe(SHOP)
    expect(await stored()).toEqual([{ rating: 1, comment_redacted: 'Great, mail me at [email]' }])
    expect((await rate(aSecret, { requestId: id, rating: 'down' })).status).toBe(204)
    expect(await stored()).toEqual([{ rating: -1, comment_redacted: null }])
  })

  it("refuses another website's search, an unknown or old one, and a malformed body", async () => {
    const id = await requestIdOf(aSecret)
    expect((await rate(bSecret, { requestId: id, rating: 'up' })).status).toBe(404)
    expect((await rate(aSecret, { requestId: 'req_0123456789abcdef0123', rating: 'up' })).status).toBe(404)
    await rawAs({ scope: 'platform' }, `UPDATE rag_search_logs SET created_at = now() - interval '8 days' WHERE request_id = $1`, [id])
    expect((await rate(aSecret, { requestId: id, rating: 'up' })).status).toBe(404)
    expect((await rate(aSecret, { requestId: id, rating: 'great' })).status).toBe(400)
    expect(await stored()).toEqual([])
  })
})

describe('usage', () => {
  it("a secret key reads its website's month and its client's, with what is left", async () => {
    await updateWebsiteDetails(adminCtx(), A, { quotaMonthlyRequests: 50 }, publicResolver)
    await ask(aSecret)
    const res = await get(usage, '/api/v1/usage', aSecret)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { website: { tokens: number } }
    expect(body).toMatchObject({
      period: expect.stringMatching(/^\d{4}-\d{2}-01$/),
      website: { searches: 1, quota: { searches: 50, tokens: null } },
      client: { searches: 1, tokens: body.website.tokens, quota: { searches: null, tokens: null }, overQuota: 'reject' },
      remaining: { searches: 49, tokens: null },
    })
    // The answer model's 120 tokens plus the query embedding's estimate.
    expect(body.website.tokens).toBeGreaterThan(120)
    expect((await get(usage, '/api/v1/usage', aPublishable, { origin: SHOP })).status).toBe(403)
  })
})
