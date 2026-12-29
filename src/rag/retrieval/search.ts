import { reserveQueryEmbedBudget } from '../ai/budget'
import { ChatError, chatProviderFor, reserveChatBudget, type ChatProvider, type ChatResult } from '../ai/chat'
import { embedQueryWithUsage, EmbeddingError } from '../ai/embeddings'
import { embeddingProviderFor, ProviderUnavailableError } from '../ai/registry'
import { estimateTokens } from '../chunking/chunker'
import { newConversation, sealConversation, withTurn, type Conversation, type ConversationRef, type Turn } from '../conversation/state'
import { appendAudit } from '../db/repositories/audit'
import { getSpace, recordUsage, type UsageVia } from '../db/repositories/chunks'
import { addClientUsage, getClientUsage, getOwnClient, markClientSoftAlert, type Client } from '../db/repositories/clients'
import { canServe, getOwnWebsite, isBeingDeleted, type Website } from '../db/repositories/websites'
import { addUsage, currentPeriod, getUsageCounter, insertSearchLog, markSoftAlert } from '../db/repositories/search'
import { ensureClientScope, withProjectTx } from '../db/tx'
import { chatModelAllowed } from '../domain/limits'
import { siteAnalysisFor } from '../domain/siteAnalysis'
import { publicUrlOf, siteProfile, type SiteProfile } from '../domain/siteProfile'
import { ApiError } from '../http/errors'
import { consumeRateLimit } from '../http/rateLimit'
import { log } from '../logging/logger'
import type { ProjectContext } from '../tenancy/context'
import { answerTypeOf, finaliseAnswer, noAnswerText, sourcesReply, type AnswerType, type Citation, type FinalAnswer } from './answer'
import { expandToSections, fuseRankings, pagesForPeriod, pagesMatchingAll, passagesOfPages, projectTextConfigs, selectChunks, type RetrievedChunk } from './hybrid'
import { CLASSIFY_JSON_SCHEMA, classifierSystemPrompt, classifierUserPrompt, defaultClassification, languageName, parseClassification, type Classification, type Intent } from './intent'
import { searchProvider } from './provider'
import { ANSWER_JSON_SCHEMA, answerLanguage, buildContext, DEFAULT_CONTEXT_TOKENS, growWithinBudget, LIST_CONTEXT_TOKENS, systemPrompt, userPrompt, type LabelledSource } from './prompt'
import { redactQuery } from './redact'
import { greetingBack, readSmallTalk, smallTalkAnswer, type SmallTalk } from './smallTalk'

/**
 * One search, end to end (section 10). The project comes only from the context (built from a verified credential
 * or, for the playground, from an admin session); nothing in the query can change it.
 */

export const MAX_QUERY_CHARS = 500

export type SearchStage = 'retrieving' | 'generating'

export type SearchOptions = {
  channel: 'api' | 'playground'
  requestId: string
  credentialId?: string | null
  includeDebug?: boolean
  /** Progress for streaming callers; called only after every check (key, status, quota) has passed. */
  onStage?: (stage: SearchStage) => void
  /** Aborts the answer call when a streaming caller has gone away or run out of time. */
  signal?: AbortSignal
  /** The kind of credential behind an API search (usage records); defaults to secret for the API, playground otherwise. */
  via?: Exclude<UsageVia, 'indexing'>
  /** An opened conversation this question follows up (ADR-065); without one, a new conversation starts. */
  conversation?: Conversation
}

/** Who a search's AI usage is recorded against. */
export type UsageAttribution = { via: Exclude<UsageVia, 'indexing'>; credentialId: string | null }

/**
 * Tokens of the answer model as the provider reported them, including a follow-up's question rewrite; the query
 * embedding (a few tokens) isn't included.
 */
export type SearchUsage = { inputTokens: number; outputTokens: number; estimated: boolean }

export type RetrievedForDebug = { id: string; chunkId: string; documentId: string; title: string | null; url: string; similarity: number | null; keywordRank: number | null; rrf: number; snippet: string }

/** Milliseconds per stage of one search (debug): routing and the first search run side by side. */
export type SearchTimings = { classifyMs?: number; firstSearchMs?: number; searchMs?: number; generateMs?: number; retryMs?: number; totalMs?: number }

export type SearchResult = {
  answer: string
  grounded: boolean
  /** Small talk or a question about the assistant, answered with fixed text without a search (./smallTalk). */
  smallTalk?: boolean
  /** What kind of reply this is (./answer AnswerType): callers show "no answer found" only for `not_found`. */
  answerType: AnswerType
  /** What the router read the message as (./intent), or null when it wasn't asked. */
  intent: Intent | null
  citations: Citation[]
  /** Up to three questions the visitor might ask next, answerable from the same pages. */
  relatedQuestions: string[]
  usage: SearchUsage
  /** Send `conversation.token` with the next question to ask a follow-up. */
  conversation: ConversationRef
  debug?: {
    retrieved: RetrievedForDebug[]
    model: string | null
    promptTokens: number
    completionTokens: number
    threshold: number | null
    topSimilarity: number | null
    /** The question as rewritten for the search, or null. */
    standaloneQuery: string | null
    intent?: Intent | null
    classification?: Classification
    /** Every query searched. */
    queries?: string[]
    timings?: SearchTimings
  }
}

/** Unicode normalisation, control and invisible characters removed, whitespace collapsed. */
export function normaliseQueryText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Query validation (step 2): type, Unicode normalisation, control characters, length. */
export function cleanQuery(raw: string): string {
  const q = normaliseQueryText(raw)
  if (!q) throw new ApiError('invalid_request', 'query must not be empty')
  if (q.length > MAX_QUERY_CHARS) throw new ApiError('invalid_request', `query must be at most ${MAX_QUERY_CHARS} characters`)
  return q
}

function unavailable(retryAfterSeconds?: number): ApiError {
  return new ApiError(
    'provider_unavailable',
    'Search is temporarily unavailable. Try again shortly.',
    undefined,
    retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : undefined,
  )
}

const QUOTA_MESSAGE = 'The monthly search quota for this site has been reached.'

/**
 * Monthly quotas: the website's own (v1) and its client's, summed over all the client's websites (PLAN_V2 §13).
 * Over the client's quota, the plan either refuses (`reject`) or keeps serving a few searches a minute (`throttle`).
 */
async function checkQuota(ctx: ProjectContext, website: Website, owner: Client): Promise<void> {
  const { siteUsage, clientUsage } = await withProjectTx(ctx, async (db) => {
    await ensureClientScope(db)
    return { siteUsage: await getUsageCounter(db), clientUsage: await getClientUsage(db, owner.clientId, currentPeriod()) }
  })
  if (
    (website.quotaMonthlyRequests !== null && siteUsage.requests >= website.quotaMonthlyRequests) ||
    (website.quotaMonthlyTokens !== null && siteUsage.tokens >= website.quotaMonthlyTokens)
  ) {
    throw new ApiError('quota_exceeded', QUOTA_MESSAGE)
  }
  const { limits } = owner
  const over = (limits.monthlySearches !== null && clientUsage.searches >= limits.monthlySearches) || (limits.monthlyTokens !== null && clientUsage.tokens >= limits.monthlyTokens)
  if (!over) return
  if (limits.overQuota === 'throttle') {
    const rl = await consumeRateLimit(`client:${owner.clientId}:throttle`, limits.throttlePerMinute, 60)
    if (rl.allowed) return
    throw new ApiError('quota_exceeded', QUOTA_MESSAGE, undefined, { 'retry-after': String(rl.retryAfterSeconds) })
  }
  throw new ApiError('quota_exceeded', QUOTA_MESSAGE)
}

/**
 * Counts usage for the website and its client, and alerts administrators (audit log + warning) the first time in a
 * month that either crosses its soft limit.
 */
async function meter(ctx: ProjectContext, website: Website, owner: Client, tokens: number, countRequest: boolean): Promise<void> {
  await withProjectTx(ctx, async (db) => {
    const after = await addUsage(db, countRequest ? 1 : 0, tokens)
    const share = Math.max(
      website.quotaMonthlyRequests ? after.requests / website.quotaMonthlyRequests : 0,
      website.quotaMonthlyTokens ? after.tokens / website.quotaMonthlyTokens : 0,
    )
    if (share * 100 >= website.quotaSoftPct && !after.softAlertedAt && (await markSoftAlert(db))) {
      await appendAudit(db, { actorType: 'system', actorId: 'quota' }, ctx.meta, {
        action: 'quota.soft_limit',
        targetType: 'website',
        targetId: website.projectId,
        projectId: website.projectId,
        details: { requests: after.requests, tokens: after.tokens, softPct: website.quotaSoftPct },
      })
      log.warn('website passed its soft quota', { projectId: website.projectId, requests: after.requests, tokens: after.tokens })
    }

    await ensureClientScope(db)
    const period = currentPeriod()
    const mine = await addClientUsage(db, owner.clientId, period, countRequest ? 1 : 0, tokens)
    const { limits } = owner
    const clientShare = Math.max(limits.monthlySearches ? mine.searches / limits.monthlySearches : 0, limits.monthlyTokens ? mine.tokens / limits.monthlyTokens : 0)
    if (clientShare * 100 >= limits.softAlertPct && !mine.softAlertedAt && (await markClientSoftAlert(db, owner.clientId, period))) {
      await appendAudit(db, { actorType: 'system', actorId: 'quota' }, ctx.meta, {
        action: 'quota.client_soft_limit',
        targetType: 'client',
        targetId: owner.clientId,
        projectId: website.projectId,
        details: { searches: mine.searches, tokens: mine.tokens, softPct: limits.softAlertPct },
      })
      log.warn('client passed its soft quota', { clientId: owner.clientId, searches: mine.searches, tokens: mine.tokens })
    }
  })
}

export type Retrieval = {
  retrieved: RetrievedChunk[]
  selected: RetrievedChunk[]
  threshold: number | null
  topSimilarity: number | null
  meetsThreshold: boolean
  queryTokens: number
}

/**
 * Steps 3–5 on their own (also used by threshold calibration): embed the query with the project's active model
 * within the provider budget, run hybrid retrieval in one project-filtered statement, then dedupe, cap per document
 * and apply the client's similarity threshold (none until calibrated).
 */
export async function retrieveForQuery(ctx: ProjectContext, client: Website, query: string, by: UsageAttribution = { via: 'playground', credentialId: null }): Promise<Retrieval> {
  const { retrieved, queryTokens } = await embedAndSearch(ctx, client, query, by)
  const selected = selectChunks(retrieved, { perDocument: client.retrievalConfig.perDocumentLimit ?? 2, topK: client.retrievalConfig.topK ?? 8 })
  return { retrieved, selected, ...thresholdOf(client, selected), queryTokens }
}

/** The client's similarity threshold (none until calibrated) against the best similarity among the chosen passages. */
function thresholdOf(client: Website, selected: RetrievedChunk[]): Pick<Retrieval, 'threshold' | 'topSimilarity' | 'meetsThreshold'> {
  const threshold = client.retrievalConfig.similarityThreshold ?? null
  const topSimilarity = selected.reduce<number | null>((m, c) => (c.similarity !== null && (m === null || c.similarity > m) ? c.similarity : m), null)
  return { threshold, topSimilarity, meetsThreshold: threshold === null || (topSimilarity !== null && topSimilarity >= threshold) }
}

/** Steps 3–4 for one query: its embedding (within budget, usage recorded) and the hybrid search, ranked. */
async function embedAndSearch(ctx: ProjectContext, client: Website, query: string, by: UsageAttribution): Promise<{ retrieved: RetrievedChunk[]; queryTokens: number }> {
  const space = await withProjectTx(ctx, (db) => getSpace(db, client.activeEmbeddingSpace))
  if (!space) throw unavailable()
  const embedder = embeddingProviderFor(space)
  const estimate = estimateTokens(query)
  const embedBudget = await reserveQueryEmbedBudget(client.clientId, estimate)
  if (!embedBudget.ok) throw unavailable(embedBudget.retryAfterSeconds)
  const { vector: queryVector, inputTokens: reported } = await embedQueryWithUsage(embedder, query)
  await withProjectTx(ctx, (db) =>
    recordUsage(db, {
      kind: 'embed_query',
      provider: embedder.provider,
      model: embedder.model,
      requests: 1,
      inputTokens: reported,
      estimatedInputTokens: reported === null ? estimate : null,
      ...by,
    }),
  )
  // Quotas count the reported tokens, else the estimate.
  const queryTokens = reported ?? estimate

  const retrieved = await withProjectTx(ctx, async (db) => {
    const configs = await projectTextConfigs(db)
    return searchProvider().search(db, space, queryVector, query, { candidates: 40, limit: 24, textSearchConfigs: configs })
  })
  return { retrieved, queryTokens }
}

type Spent = { promptTokens: number; completionTokens: number }
const NOTHING_SPENT: Spent = { promptTokens: 0, completionTokens: 0 }
const addSpent = (a: Spent, b: Spent): Spent => ({ promptTokens: a.promptTokens + b.promptTokens, completionTokens: a.completionTokens + b.completionTokens })

/** The earlier question and this one, searched together (a follow-up's fallback); the start is cut to fit. */
const joinQuestions = (earlier: string, question: string) => normaliseQueryText(`${earlier} ${question}`).slice(-MAX_QUERY_CHARS).trim()

/** Classification waits at most this long; the search for the question as asked goes on without it. */
const CLASSIFY_TIMEOUT_MS = 4_000
/** One try of the answer call: the longest answers take under ten seconds, so a stalled one is retried, not waited for. */
const ANSWER_TIMEOUT_MS = 20_000

/**
 * Intent routing (./intent): one short call to the answer model, side by side with the search for the question as
 * asked. It also resolves a follow-up into a standalone question (ADR-065). If the call can't be made (budget,
 * provider, timeout) or gives nothing usable, the question is an ordinary site question, and a follow-up is searched
 * together with the earlier question: a search never fails because of its routing. Tokens are recorded and metered
 * like an answer's.
 */
async function classifyQuestion(
  ctx: ProjectContext,
  chatFor: () => ChatProvider,
  clientId: string,
  question: string,
  history: readonly Turn[],
  profile: SiteProfile,
  attribution: UsageAttribution,
  signal?: AbortSignal,
): Promise<{ cls: Classification; spent: Spent }> {
  const last = history[history.length - 1]
  const fallback = (spent: Spent = NOTHING_SPENT) => ({ cls: defaultClassification(last ? joinQuestions(last.s ?? last.q, question) : question), spent })
  let chat: ChatProvider
  try {
    chat = chatFor()
  } catch {
    return fallback()
  }
  const record = (spent: Spent) =>
    withProjectTx(ctx, (db) =>
      recordUsage(db, { kind: 'rewrite_query', provider: chat.provider, model: chat.model, requests: 1, inputTokens: spent.promptTokens, outputTokens: spent.completionTokens, ...attribution }),
    )
  // A small call: the provider rate counts it, the client's daily answers and the daily cost guard don't.
  if (!(await reserveChatBudget(clientId, undefined, undefined, { clientShare: false, daily: false })).ok) return fallback()
  const deadline = AbortSignal.timeout(CLASSIFY_TIMEOUT_MS)
  let res: ChatResult
  try {
    res = await chat.generate({
      system: classifierSystemPrompt({ brandName: profile.brandName, mainLanguage: languageName(profile.language) }),
      user: classifierUserPrompt(question, history),
      temperature: 0,
      maxOutputTokens: 400,
      jsonSchema: CLASSIFY_JSON_SCHEMA,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
  } catch (err) {
    const spent = err instanceof ChatError && err.usage ? err.usage : undefined
    if (spent) await record(spent)
    if (deadline.aborted) log.warn('question classification timed out', { projectId: ctx.projectId })
    else if (!(err instanceof EmbeddingError) && !(err instanceof ProviderUnavailableError) && !signal?.aborted) log.error('question classification failed', { projectId: ctx.projectId, err })
    return fallback(spent)
  }
  const spent = { promptTokens: res.promptTokens, completionTokens: res.completionTokens }
  await record(spent)
  const cls = parseClassification(res.text, question)
  if (!cls) return fallback(spent)
  return { cls: { ...cls, standaloneQuery: normaliseQueryText(cls.standaloneQuery).slice(0, MAX_QUERY_CHARS) || question }, spent }
}

/** How many passages a kind of question gets, how many from one page, the context budget, and parent expansion. */
type SelectionMode = { topK: number; perDocument: number; budgetTokens: number; expand: boolean; maxChars?: number }

function selectionMode(client: Website, intent: Intent): SelectionMode {
  if (intent === 'list_or_compare') return { topK: 20, perDocument: 1, budgetTokens: LIST_CONTEXT_TOKENS, expand: false, maxChars: 1_000 }
  if (intent === 'buyer_need') return { topK: 10, perDocument: 1, budgetTokens: DEFAULT_CONTEXT_TOKENS, expand: true }
  return { topK: client.retrievalConfig.topK ?? 8, perDocument: client.retrievalConfig.perDocumentLimit ?? 2, budgetTokens: DEFAULT_CONTEXT_TOKENS, expand: true }
}

/** Shared words of two queries over all their words (Jaccard), ignoring case and punctuation. */
function wordOverlap(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  const x = words(a)
  const y = words(b)
  const shared = [...x].filter((w) => y.has(w)).length
  return x.size + y.size === 0 ? 1 : shared / (x.size + y.size - shared)
}

/** The passage a query ranks first, and the one with its rarest words ("Austin"), when that is another. */
export function bestPassages(ranked: RetrievedChunk[]): RetrievedChunk[] {
  const byWords = ranked.reduce<RetrievedChunk | null>((best, c) => (c.keywordRank !== null && c.keywordRank > (best?.keywordRank ?? 0) ? c : best), null)
  return [ranked[0], byWords].filter((c): c is RetrievedChunk => !!c)
}

/** Distinct queries worth a search of their own: not the one already searched, at most three. */
function extraQueries(candidates: string[], searched: string): string[] {
  const fold = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const seen = new Set([fold(searched)])
  return candidates.filter((q) => q && !seen.has(fold(q)) && seen.add(fold(q))).slice(0, 3)
}

export async function runSearch(ctx: ProjectContext, rawQuery: string, o: SearchOptions): Promise<SearchResult> {
  const started = Date.now()
  const query = cleanQuery(rawQuery)
  const { client, owner, found } = await withProjectTx(ctx, async (db) => {
    const website = await getOwnWebsite(db)
    // What the website says about itself (brand, contact, public address, topics): read from its own pages.
    return { client: website, owner: await getOwnClient(db), found: website ? await siteAnalysisFor(db, [new URL(website.websiteUrl).origin]) : undefined }
  })
  // Public searches need both the website and its client active; the admin playground works on any website that
  // isn't being deleted, so a pending client's index can be tried before launch.
  if (!client || !owner || (o.channel === 'api' ? !canServe(client) : isBeingDeleted(client))) throw new ApiError('client_inactive', 'This site is not active.')
  const profile = siteProfile(client, found)
  // Small talk costs nothing, so it is answered even over the quota and isn't counted against it. A greeting with a
  // question after it ("hi, where are you?") is a question: searched without the greeting, and greeted back.
  const reading = readSmallTalk(query)
  const talk = reading && !reading.question ? reading : null
  if (o.channel === 'api' && !talk) await checkQuota(ctx, client, owner)
  const question = reading?.question ?? query
  const greetBack = reading?.question ? greetingBack(reading.greeting) : null

  // A follow-up continues its conversation; any other question starts one (ADR-065).
  const convo = o.conversation ?? newConversation()
  const history = convo.history
  /** The question as the router rewrote it for the search (a follow-up resolved, a typo fixed): logged and kept in the history. */
  let standalone: string | null = null
  let rewrite: Spent = NOTHING_SPENT
  let intent: Intent | null = null

  let selected: RetrievedChunk[] = []
  // Assigned inside answerFrom (a closure), so not narrowed to null here.
  let answerSpent = null as Spent | null
  let model: string | null = null
  let tokens = 0
  const timings: SearchTimings = {}
  // A model the client's plan no longer includes falls back to the platform default. Created when first needed.
  const aiConfig = chatModelAllowed(owner.limits, client.aiConfig.chatModel) ? client.aiConfig : { ...client.aiConfig, chatModel: undefined }
  let chatProvider: ChatProvider | null = null
  const chatFor = () => (chatProvider ??= chatProviderFor(aiConfig))

  const finish = async (result: Omit<SearchResult, 'conversation'>, status: 'answered' | 'no_answer' | 'error', errorCode?: string): Promise<SearchResult> => {
    const spentAny = answerSpent !== null || rewrite.promptTokens + rewrite.completionTokens > 0
    const latencyMs = Date.now() - started
    timings.totalMs = latencyMs
    await withProjectTx(ctx, (db) =>
      insertSearchLog(db, {
        requestId: o.requestId,
        credentialId: o.credentialId ?? null,
        channel: o.channel,
        status,
        errorCode,
        queryRedacted: redactQuery(query),
        answer: client.storeAnswers ? result.answer : null,
        retrieved: selected.map((c) => ({ chunkId: c.chunkId, similarity: c.similarity, rrf: c.rrf })),
        grounded: status === 'error' || result.smallTalk ? null : result.grounded,
        model,
        promptTokens: spentAny ? (answerSpent?.promptTokens ?? 0) + rewrite.promptTokens : null,
        completionTokens: spentAny ? (answerSpent?.completionTokens ?? 0) + rewrite.completionTokens : null,
        latencyMs,
        conversationId: convo.id,
        turn: convo.turn + 1,
        standaloneQueryRedacted: standalone ? redactQuery(standalone) : null,
        intent: result.intent ?? null,
        answerType: status === 'error' ? null : result.answerType,
      }),
    ).catch((err: unknown) => log.error('search log failed', { requestId: o.requestId, err }))
    // Failed searches don't count against the client's request quota; tokens already spent are still metered.
    const countRequest = o.channel === 'api' && status !== 'error' && !result.smallTalk
    if (countRequest || tokens > 0) await meter(ctx, client, owner, tokens, countRequest)
    // The conversation after this turn, sealed for the caller to send with its next question. Small talk isn't a
    // turn: the next real question isn't read as a follow-up of "hi" (and needs no rewrite).
    const next =
      status === 'error' || result.smallTalk
        ? convo
        : withTurn(convo, { q: question, a: result.answer, s: standalone ?? undefined, p: [...new Set(result.citations.map((c) => c.pageId))] })
    if (result.debug) result.debug.timings = { ...timings }
    return { ...result, conversation: { id: next.id, turn: next.turn, token: sealConversation(ctx.projectId, next) } }
  }

  /** Answer-model tokens of this search: the answers' and the routing call's. */
  const usageWith = (answer: Spent | null): SearchUsage => ({
    inputTokens: (answer?.promptTokens ?? 0) + rewrite.promptTokens,
    outputTokens: (answer?.completionTokens ?? 0) + rewrite.completionTokens,
    estimated: false,
  })
  const attribution: UsageAttribution = { via: o.via ?? (o.channel === 'playground' ? 'playground' : 'secret'), credentialId: o.credentialId ?? null }
  const chatReply = (kinds: SmallTalk[], replyIntent: Intent): Omit<SearchResult, 'conversation'> => ({
    answer: smallTalkAnswer({ kinds, greeting: reading?.greeting ?? null }, profile, client.widgetConfig.welcomeMessage),
    grounded: false,
    smallTalk: true,
    answerType: 'chat',
    intent: replyIntent,
    citations: [],
    relatedQuestions: [],
    usage: usageWith(answerSpent),
  })
  if (talk) return finish(chatReply(talk.kinds, talk.kinds.includes('identity') ? 'identity' : 'smalltalk'), 'answered')
  try {
    // 3–5. Route the question while searching for it as asked; then search the router's standalone question and
    // the parts it found, add every page a list or time question needs, fuse, dedupe and cap.
    o.onStage?.('retrieving')
    const routing = Date.now()
    const [classified, asked] = await Promise.all([
      classifyQuestion(ctx, chatFor, client.clientId, question, history, profile, attribution, o.signal).finally(() => (timings.classifyMs = Date.now() - routing)),
      embedAndSearch(ctx, client, question, attribution).finally(() => (timings.firstSearchMs = Date.now() - routing)),
    ])
    rewrite = classified.spent
    tokens += rewrite.promptTokens + rewrite.completionTokens + asked.queryTokens
    if (rewrite.promptTokens + rewrite.completionTokens > 0) model = chatFor().model
    const cls = classified.cls
    intent = cls.intent
    if (cls.classified && cls.standaloneQuery.toLowerCase() !== question.toLowerCase()) standalone = cls.standaloneQuery
    // Small talk the quick check missed ("kaise ho?"), or a question about the assistant itself: the same fixed reply.
    if (cls.classified && (cls.intent === 'smalltalk' || cls.intent === 'identity')) return await finish(chatReply([cls.intent === 'identity' ? 'identity' : 'greeting'], cls.intent), 'answered')

    const urlOf = (chunk: RetrievedChunk) => publicUrlOf(chunk.sourceUrl, chunk.canonicalUrl, profile.publicBaseUrl)
    const previousPages = history[history.length - 1]?.p ?? []
    // "Can you share the source?" is about the answer just given, not something to search the website for.
    if (cls.asksSource && previousPages.length) {
      const pages = await withProjectTx(ctx, (db) => passagesOfPages(db, previousPages, cls.standaloneQuery, 1))
      if (pages.length) {
        selected = pages
        const { answer, citations } = sourcesReply(pages, { urlOf, english: answerLanguage(cls.language) === null })
        return await finish({ answer, grounded: true, answerType: 'answer', intent, citations, relatedQuestions: [], usage: usageWith(null) }, 'answered')
      }
    }

    const searching = Date.now()
    // The rewrite gets a search of its own when it says something else: a follow-up resolved, typos fixed, a translation.
    const rewritten = history.length > 0 || wordOverlap(cls.standaloneQuery, question) < 0.6
    const queries = extraQueries([...(rewritten ? [cls.standaloneQuery] : []), ...cls.subQueries], question)
    const more = await Promise.all(queries.map((q) => embedAndSearch(ctx, client, q, attribution)))
    for (const m of more) tokens += m.queryTokens
    const lists = [...more.map((m) => m.retrieved), asked.retrieved]
    // Pages the answer must see: for a follow-up, the pages the previous answer cited ("the results of that?");
    // for a list question, every page with the filter terms; for a time, the pages of that time.
    const { earlier, matching, ofPeriod } = await withProjectTx(ctx, async (db) => ({
      earlier: previousPages.length ? await passagesOfPages(db, previousPages, cls.standaloneQuery) : [],
      matching: cls.filterTerms.length ? await pagesMatchingAll(db, cls.filterTerms) : [],
      ofPeriod: cls.period ? await pagesForPeriod(db, cls.period) : [],
    }))
    // And the best passages of each query: of a question in two parts, pages about one part can fill the whole
    // context, although a single page answers the other ("…, and what did they open in Austin?").
    const bestOfEach = lists.length > 1 ? lists.flatMap(bestPassages) : []
    const mustSee = [...earlier, ...matching, ...ofPeriod, ...bestOfEach]
    let fused = fuseRankings(lists, mustSee)
    const baseMode = selectionMode(client, cls.intent)
    // A list question with pages that carry its terms gets those pages and only a few others: every other passage is
    // a chance to list something the site doesn't tie to what was asked.
    const mode = matching.length >= 3 ? { ...baseMode, topK: Math.min(baseMode.topK, matching.length + 3) } : baseMode
    timings.searchMs = Date.now() - searching

    /** Selection, parent expansion and context for one pass. */
    const prepare = async (candidates: RetrievedChunk[], m: SelectionMode) => {
      const chosen = selectChunks(candidates, { perDocument: m.perDocument, topK: m.topK })
      const expanded = await withProjectTx(ctx, (db) => expandToSections(db, chosen))
      // A list question sees many pages, each cut short. A list on one page (every plant, every leader) must not be
      // cut, so the room that is left goes to the best pages in full.
      const given = m.expand ? expanded : growWithinBudget(chosen.map((c) => ({ ...c, content: c.content.slice(0, m.maxChars) })), expanded, m.budgetTokens)
      return { chosen, context: buildContext(given, m.budgetTokens) }
    }
    const first = await prepare(fused, mode)
    let context = first.context
    selected = first.chosen
    const { threshold, topSimilarity, meetsThreshold } = thresholdOf(client, selected)
    const greeted = (text: string) => (greetBack ? `${greetBack} ${text}` : text)
    const debugBase = { threshold, topSimilarity, standaloneQuery: standalone, intent, classification: cls, queries: [question, ...queries] }
    const debugRetrieved = (): RetrievedForDebug[] =>
      context.sources.map((s) => ({
        id: s.label,
        chunkId: s.chunk.chunkId,
        documentId: s.chunk.documentId,
        title: s.chunk.title,
        url: urlOf(s.chunk),
        similarity: s.chunk.similarity,
        keywordRank: s.chunk.keywordRank,
        rrf: s.chunk.rrf,
        snippet: s.chunk.content.slice(0, 300),
      }))

    // Nothing relevant: answer "no answer" without spending a generation call.
    if (context.sources.length === 0 || !meetsThreshold) {
      const result: Omit<SearchResult, 'conversation'> = {
        answer: greeted(noAnswerText(profile.brandName, false, profile.contactEmail)),
        grounded: false,
        answerType: 'not_found',
        intent,
        citations: [],
        relatedQuestions: [],
        usage: usageWith(null),
      }
      if (o.includeDebug) result.debug = { retrieved: debugRetrieved(), model: null, promptTokens: 0, completionTokens: 0, ...debugBase }
      return await finish(result, 'no_answer')
    }

    // 7. Generate, then validate citations and sanitise. Once more with a broader search when nothing was found.
    const chat = chatFor()
    model = chat.model
    const maxAnswerTokens = client.aiConfig.maxAnswerTokens ?? 512
    const askedBefore = [question, ...history.map((t) => t.q)]
    const answerFrom = async (sources: { sources: LabelledSource[]; text: string }, again = false): Promise<FinalAnswer> => {
      // A second answer after a broader search is still the same search for the client's daily share.
      const chatBudget = await reserveChatBudget(client.clientId, undefined, undefined, { clientShare: !again })
      if (!chatBudget.ok) throw unavailable(chatBudget.retryAfterSeconds)
      let res: ChatResult
      try {
        res = await chat.generate({
          system: systemPrompt({
            siteName: profile.brandName,
            profile,
            maxAnswerWords: Math.round(maxAnswerTokens * 0.75),
            extraInstructions: client.aiConfig.extraInstructions,
            followUp: history.length > 0,
            language: answerLanguage(cls.language),
          }),
          user: userPrompt(sources.text, question, history),
          temperature: client.aiConfig.temperature ?? 0, // 0: the same question gets the same answer
          maxOutputTokens: Math.max(1024, maxAnswerTokens * 4),
          jsonSchema: ANSWER_JSON_SCHEMA,
          signal: o.signal,
          timeoutMs: ANSWER_TIMEOUT_MS,
        })
      } catch (err) {
        // A refused or truncated answer is still billed: record and meter it, so it can't be used to spend for free.
        if (err instanceof ChatError && err.usage) {
          const spent = err.usage
          answerSpent = addSpent(answerSpent ?? NOTHING_SPENT, spent)
          tokens += spent.promptTokens + spent.completionTokens
          await withProjectTx(ctx, (db) =>
            recordUsage(db, { kind: 'generate', provider: chat.provider, model: chat.model, requests: 1, inputTokens: spent.promptTokens, outputTokens: spent.completionTokens, ...attribution }),
          )
        }
        throw err
      }
      answerSpent = addSpent(answerSpent ?? NOTHING_SPENT, { promptTokens: res.promptTokens, completionTokens: res.completionTokens })
      tokens += res.promptTokens + res.completionTokens
      await withProjectTx(ctx, (db) =>
        recordUsage(db, { kind: 'generate', provider: chat.provider, model: chat.model, requests: 1, inputTokens: res.promptTokens, outputTokens: res.completionTokens, ...attribution }),
      )
      return finaliseAnswer(res.text, sources.sources, {
        maxChars: maxAnswerTokens * 6,
        meetsThreshold,
        siteName: profile.brandName,
        urlOf,
        asked: askedBefore,
        contactEmail: profile.contactEmail,
        helpTopics: profile.helpTopics,
      })
    }
    o.onStage?.('generating')
    const generating = Date.now()
    let final = await answerFrom(context)
    timings.generateMs = Date.now() - generating
    // Not found on the first pass: one broader search before saying so (never for off-topic or injection attempts).
    if (!final.grounded && !final.offTopic && cls.broaderQuery && intent !== 'unsafe' && intent !== 'off_topic') {
      const retrying = Date.now()
      const broader = await embedAndSearch(ctx, client, cls.broaderQuery, attribution)
      tokens += broader.queryTokens
      fused = fuseRankings([broader.retrieved, ...lists], mustSee)
      const again = await prepare(fused, { ...mode, topK: Math.max(mode.topK, 12), perDocument: Math.max(mode.perDocument, 3) })
      // Asking again about the same passages would only cost time.
      const seen = new Set(context.sources.map((s) => s.chunk.chunkId))
      if (again.context.sources.some((s) => !seen.has(s.chunk.chunkId))) {
        const second = await answerFrom(again.context, true)
        if (second.grounded) {
          final = second
          selected = again.chosen
          context = again.context
        }
      }
      timings.retryMs = Date.now() - retrying
    }
    const result: Omit<SearchResult, 'conversation'> = {
      answer: greeted(final.answer),
      grounded: final.grounded,
      answerType: answerTypeOf(final),
      intent,
      citations: final.citations,
      relatedQuestions: final.relatedQuestions ?? [],
      usage: usageWith(answerSpent),
    }
    if (o.includeDebug) result.debug = { retrieved: debugRetrieved(), model, promptTokens: answerSpent?.promptTokens ?? 0, completionTokens: answerSpent?.completionTokens ?? 0, ...debugBase }
    return await finish(result, final.grounded ? 'answered' : 'no_answer')
  } catch (err) {
    const apiErr =
      err instanceof ApiError
        ? err
        : err instanceof ProviderUnavailableError || err instanceof EmbeddingError
          ? unavailable()
          : new ApiError('internal_error', 'Something went wrong. Quote the request ID when reporting it.')
    if (!(err instanceof ApiError) && !(err instanceof ProviderUnavailableError) && !(err instanceof EmbeddingError)) {
      log.error('search failed', { requestId: o.requestId, projectId: ctx.projectId, err })
    }
    await finish({ answer: '', grounded: false, answerType: 'not_found', intent, citations: [], relatedQuestions: [], usage: usageWith(answerSpent) }, 'error', apiErr.code)
    throw apiErr
  }
}
