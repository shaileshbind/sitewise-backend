import { z } from 'zod'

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
import { ApiError } from '../http/errors'
import { consumeRateLimit } from '../http/rateLimit'
import { log } from '../logging/logger'
import type { ProjectContext } from '../tenancy/context'
import { finaliseAnswer, NO_ANSWER, type Citation } from './answer'
import { projectTextConfigs, selectChunks, type RetrievedChunk } from './hybrid'
import { searchProvider } from './provider'
import { ANSWER_JSON_SCHEMA, buildContext, REWRITE_JSON_SCHEMA, REWRITE_SYSTEM_PROMPT, rewritePrompt, systemPrompt, userPrompt } from './prompt'
import { redactQuery } from './redact'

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

export type SearchResult = {
  answer: string
  grounded: boolean
  citations: Citation[]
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
    /** A follow-up's question as rewritten for the search, or null. */
    standaloneQuery: string | null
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
  const selected = selectChunks(retrieved, { perDocument: client.retrievalConfig.perDocumentLimit ?? 2, topK: client.retrievalConfig.topK ?? 8 })
  const threshold = client.retrievalConfig.similarityThreshold ?? null
  const topSimilarity = selected.reduce<number | null>((m, c) => (c.similarity !== null && (m === null || c.similarity > m) ? c.similarity : m), null)
  const meetsThreshold = threshold === null || (topSimilarity !== null && topSimilarity >= threshold)
  return { retrieved, selected, threshold, topSimilarity, meetsThreshold, queryTokens }
}

type Spent = { promptTokens: number; completionTokens: number }
type Rewrite = Spent & { query: string; rewritten: boolean }

const rewriteOutput = z.object({ question: z.string().max(5_000) })

/** The earlier question and this one, searched together (the rewrite's fallback); the start is cut to fit. */
const joinQuestions = (earlier: string, question: string) => normaliseQueryText(`${earlier} ${question}`).slice(-MAX_QUERY_CHARS).trim()

/**
 * A follow-up's standalone search question (ADR-065): one short call to the answer model resolves "it", "that one"
 * and so on from the earlier turns. The result is only used to search. If the call can't be made (budget, provider)
 * or gives nothing usable, the earlier question and this one are searched together: a follow-up never fails because
 * of its rewrite. Tokens are recorded and metered like an answer's.
 */
async function rewriteFollowUp(
  ctx: ProjectContext,
  chatFor: () => ChatProvider,
  clientId: string,
  question: string,
  history: readonly Turn[],
  attribution: UsageAttribution,
  signal?: AbortSignal,
): Promise<Rewrite> {
  const last = history[history.length - 1]!
  const fallback = (spent: Spent = { promptTokens: 0, completionTokens: 0 }): Rewrite => ({ query: joinQuestions(last.s ?? last.q, question), ...spent, rewritten: false })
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
  if (!(await reserveChatBudget(clientId)).ok) return fallback()
  let res: ChatResult
  try {
    res = await chat.generate({ system: REWRITE_SYSTEM_PROMPT, user: rewritePrompt(question, history), temperature: 0, maxOutputTokens: 256, jsonSchema: REWRITE_JSON_SCHEMA, signal })
  } catch (err) {
    const spent = err instanceof ChatError && err.usage ? err.usage : undefined
    if (spent) await record(spent)
    if (!(err instanceof EmbeddingError) && !(err instanceof ProviderUnavailableError) && !signal?.aborted) log.error('question rewrite failed', { projectId: ctx.projectId, err })
    return fallback(spent)
  }
  const spent = { promptTokens: res.promptTokens, completionTokens: res.completionTokens }
  await record(spent)
  try {
    const rewritten = normaliseQueryText(rewriteOutput.parse(JSON.parse(res.text)).question).slice(0, MAX_QUERY_CHARS).trim()
    return rewritten ? { query: rewritten, ...spent, rewritten: true } : fallback(spent)
  } catch {
    return fallback(spent)
  }
}

export async function runSearch(ctx: ProjectContext, rawQuery: string, o: SearchOptions): Promise<SearchResult> {
  const started = Date.now()
  const query = cleanQuery(rawQuery)
  const { client, owner } = await withProjectTx(ctx, async (db) => ({ client: await getOwnWebsite(db), owner: await getOwnClient(db) }))
  // Public searches need both the website and its client active; the admin playground works on any website that
  // isn't being deleted, so a pending client's index can be tried before launch.
  if (!client || !owner || (o.channel === 'api' ? !canServe(client) : isBeingDeleted(client))) throw new ApiError('client_inactive', 'This site is not active.')
  if (o.channel === 'api') await checkQuota(ctx, client, owner)

  // A follow-up continues its conversation; any other question starts one (ADR-065).
  const convo = o.conversation ?? newConversation()
  const history = convo.history
  /** A follow-up's question as the model rewrote it for the search: logged and kept in the history. */
  let standalone: string | null = null
  let rewrite: Spent = { promptTokens: 0, completionTokens: 0 }

  let selected: RetrievedChunk[] = []
  let chat: ChatResult | null = null
  let model: string | null = null
  let tokens = 0
  // A model the client's plan no longer includes falls back to the platform default. Created when first needed.
  const aiConfig = chatModelAllowed(owner.limits, client.aiConfig.chatModel) ? client.aiConfig : { ...client.aiConfig, chatModel: undefined }
  let chatProvider: ChatProvider | null = null
  const chatFor = () => (chatProvider ??= chatProviderFor(aiConfig))

  const finish = async (result: Omit<SearchResult, 'conversation'>, status: 'answered' | 'no_answer' | 'error', errorCode?: string): Promise<SearchResult> => {
    const spentAny = chat !== null || rewrite.promptTokens + rewrite.completionTokens > 0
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
        grounded: status === 'error' ? null : result.grounded,
        model,
        promptTokens: spentAny ? (chat?.promptTokens ?? 0) + rewrite.promptTokens : null,
        completionTokens: spentAny ? (chat?.completionTokens ?? 0) + rewrite.completionTokens : null,
        latencyMs: Date.now() - started,
        conversationId: convo.id,
        turn: convo.turn + 1,
        standaloneQueryRedacted: standalone ? redactQuery(standalone) : null,
      }),
    ).catch((err: unknown) => log.error('search log failed', { requestId: o.requestId, err }))
    // Failed searches don't count against the client's request quota; tokens already spent are still metered.
    const countRequest = o.channel === 'api' && status !== 'error'
    if (countRequest || tokens > 0) await meter(ctx, client, owner, tokens, countRequest)
    // The conversation after this turn, sealed for the caller to send with its next question.
    const next = status === 'error' ? convo : withTurn(convo, { q: query, a: result.answer, s: standalone ?? undefined })
    return { ...result, conversation: { id: next.id, turn: next.turn, token: sealConversation(ctx.projectId, next) } }
  }

  /** Answer-model tokens of this search: the answer's and a follow-up's rewrite. */
  const usageWith = (answer: Spent | null): SearchUsage => ({
    inputTokens: (answer?.promptTokens ?? 0) + rewrite.promptTokens,
    outputTokens: (answer?.completionTokens ?? 0) + rewrite.completionTokens,
    estimated: false,
  })
  const attribution: UsageAttribution = { via: o.via ?? (o.channel === 'playground' ? 'playground' : 'secret'), credentialId: o.credentialId ?? null }
  try {
    // 3–5. Embed the query (for a follow-up, its standalone version), hybrid retrieval, dedupe, per-document cap, threshold.
    o.onStage?.('retrieving')
    let searchQuery = query
    if (history.length) {
      const rw = await rewriteFollowUp(ctx, chatFor, client.clientId, query, history, attribution, o.signal)
      rewrite = { promptTokens: rw.promptTokens, completionTokens: rw.completionTokens }
      tokens += rw.promptTokens + rw.completionTokens
      if (rw.promptTokens + rw.completionTokens > 0) model = chatFor().model
      searchQuery = rw.query
      if (rw.rewritten) standalone = rw.query
    }
    const r = await retrieveForQuery(ctx, client, searchQuery, attribution)
    selected = r.selected
    tokens += r.queryTokens
    const { threshold, topSimilarity, meetsThreshold } = r
    const debugBase = { threshold, topSimilarity, standaloneQuery: history.length ? searchQuery : null }

    // 6. Build the context (labelled c1…cN within the token budget).
    const context = buildContext(selected)
    const debugRetrieved = (): RetrievedForDebug[] =>
      context.sources.map((s) => ({
        id: s.label,
        chunkId: s.chunk.chunkId,
        documentId: s.chunk.documentId,
        title: s.chunk.title,
        url: s.chunk.sourceUrl,
        similarity: s.chunk.similarity,
        keywordRank: s.chunk.keywordRank,
        rrf: s.chunk.rrf,
        snippet: s.chunk.content.slice(0, 300),
      }))

    // Nothing relevant: answer "not enough information" without spending a generation call.
    if (context.sources.length === 0 || !meetsThreshold) {
      const result: Omit<SearchResult, 'conversation'> = { answer: NO_ANSWER, grounded: false, citations: [], usage: usageWith(null) }
      if (o.includeDebug) result.debug = { retrieved: debugRetrieved(), model: null, promptTokens: 0, completionTokens: 0, ...debugBase }
      return await finish(result, 'no_answer')
    }

    // 7. Generate, then validate citations and sanitise.
    const chatProvider = chatFor()
    model = chatProvider.model
    const chatBudget = await reserveChatBudget(client.clientId)
    if (!chatBudget.ok) throw unavailable(chatBudget.retryAfterSeconds)
    const maxAnswerTokens = client.aiConfig.maxAnswerTokens ?? 512
    o.onStage?.('generating')
    try {
      chat = await chatProvider.generate({
        system: systemPrompt({ siteName: client.name, maxAnswerWords: Math.round(maxAnswerTokens * 0.75), extraInstructions: client.aiConfig.extraInstructions, followUp: history.length > 0 }),
        user: userPrompt(context.text, query, history),
        temperature: client.aiConfig.temperature ?? 0.2,
        maxOutputTokens: Math.max(1024, maxAnswerTokens * 4),
        jsonSchema: ANSWER_JSON_SCHEMA,
        signal: o.signal,
      })
    } catch (err) {
      // A refused or truncated answer is still billed: record and meter it, so it can't be used to spend for free.
      if (err instanceof ChatError && err.usage) {
        const spent = err.usage
        tokens += spent.promptTokens + spent.completionTokens
        await withProjectTx(ctx, (db) =>
          recordUsage(db, { kind: 'generate', provider: chatProvider.provider, model: chatProvider.model, requests: 1, inputTokens: spent.promptTokens, outputTokens: spent.completionTokens, ...attribution }),
        )
      }
      throw err
    }
    tokens += chat.promptTokens + chat.completionTokens
    await withProjectTx(ctx, (db) =>
      recordUsage(db, {
        kind: 'generate',
        provider: chatProvider.provider,
        model: chatProvider.model,
        requests: 1,
        inputTokens: chat!.promptTokens,
        outputTokens: chat!.completionTokens,
        ...attribution,
      }),
    )
    const final = finaliseAnswer(chat.text, context.sources, { maxChars: maxAnswerTokens * 6, meetsThreshold })
    const result: Omit<SearchResult, 'conversation'> = { ...final, usage: usageWith(chat) }
    if (o.includeDebug) result.debug = { retrieved: debugRetrieved(), model, promptTokens: chat.promptTokens, completionTokens: chat.completionTokens, ...debugBase }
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
    await finish({ answer: '', grounded: false, citations: [], usage: usageWith(chat) }, 'error', apiErr.code)
    throw apiErr
  }
}
