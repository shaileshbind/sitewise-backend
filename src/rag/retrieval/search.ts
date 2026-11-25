import { reserveQueryEmbedBudget } from '../ai/budget'
import { chatProviderFor, reserveChatBudget, type ChatResult } from '../ai/chat'
import { EmbeddingError } from '../ai/embeddings'
import { embeddingProviderFor, ProviderUnavailableError } from '../ai/registry'
import { estimateTokens } from '../chunking/chunker'
import { appendAudit } from '../db/repositories/audit'
import { getSpace, recordUsage } from '../db/repositories/chunks'
import { getOwnClient, type Client } from '../db/repositories/clients'
import { addUsage, getUsageCounter, insertSearchLog, markSoftAlert } from '../db/repositories/search'
import { withProjectTx } from '../db/tx'
import { ApiError } from '../http/errors'
import { log } from '../logging/logger'
import type { ProjectContext } from '../tenancy/context'
import { finaliseAnswer, NO_ANSWER, type Citation } from './answer'
import { hybridSearch, projectTextConfigs, selectChunks, type RetrievedChunk } from './hybrid'
import { ANSWER_JSON_SCHEMA, buildContext, systemPrompt, userPrompt } from './prompt'
import { redactQuery } from './redact'

/**
 * One search, end to end (section 10). The project comes only from the context (built from a verified credential
 * or, for the playground, from an admin session); nothing in the query can change it.
 */

export const MAX_QUERY_CHARS = 500

export type SearchOptions = { channel: 'api' | 'playground'; requestId: string; credentialId?: string | null; includeDebug?: boolean }

export type RetrievedForDebug = { id: string; chunkId: string; documentId: string; title: string | null; url: string; similarity: number | null; keywordRank: number | null; rrf: number; snippet: string }

export type SearchResult = {
  answer: string
  grounded: boolean
  citations: Citation[]
  debug?: { retrieved: RetrievedForDebug[]; model: string | null; promptTokens: number; completionTokens: number; threshold: number | null; topSimilarity: number | null }
}

/** Query validation (step 2): type, Unicode normalisation, control characters, length. */
export function cleanQuery(raw: string): string {
  const q = raw
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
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

async function checkQuota(ctx: ProjectContext, client: Client): Promise<void> {
  if (client.quotaMonthlyRequests === null && client.quotaMonthlyTokens === null) return
  const usage = await withProjectTx(ctx, (db) => getUsageCounter(db))
  if ((client.quotaMonthlyRequests !== null && usage.requests >= client.quotaMonthlyRequests) || (client.quotaMonthlyTokens !== null && usage.tokens >= client.quotaMonthlyTokens)) {
    throw new ApiError('quota_exceeded', 'The monthly search quota for this site has been reached.')
  }
}

/** Counts usage, and alerts administrators (audit log + warning) the first time a client crosses its soft limit. */
async function meter(ctx: ProjectContext, client: Client, tokens: number, countRequest: boolean): Promise<void> {
  await withProjectTx(ctx, async (db) => {
    const after = await addUsage(db, countRequest ? 1 : 0, tokens)
    const share = Math.max(
      client.quotaMonthlyRequests ? after.requests / client.quotaMonthlyRequests : 0,
      client.quotaMonthlyTokens ? after.tokens / client.quotaMonthlyTokens : 0,
    )
    if (share * 100 >= client.quotaSoftPct && !after.softAlertedAt && (await markSoftAlert(db))) {
      await appendAudit(db, { actorType: 'system', actorId: 'quota' }, ctx.meta, {
        action: 'quota.soft_limit',
        targetType: 'client',
        targetId: client.projectId,
        projectId: client.projectId,
        details: { requests: after.requests, tokens: after.tokens, softPct: client.quotaSoftPct },
      })
      log.warn('client passed its soft quota', { projectId: client.projectId, requests: after.requests, tokens: after.tokens })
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
export async function retrieveForQuery(ctx: ProjectContext, client: Client, query: string): Promise<Retrieval> {
  const space = await withProjectTx(ctx, (db) => getSpace(db, client.activeEmbeddingSpace))
  if (!space) throw unavailable()
  const embedder = embeddingProviderFor(space)
  const queryTokens = estimateTokens(query)
  const embedBudget = await reserveQueryEmbedBudget(ctx.projectId, queryTokens)
  if (!embedBudget.ok) throw unavailable(embedBudget.retryAfterSeconds)
  const queryVector = await embedder.embedQuery(query)
  await withProjectTx(ctx, (db) => recordUsage(db, { kind: 'embed_query', provider: embedder.provider, model: embedder.model, requests: 1, inputTokens: queryTokens }))

  const retrieved = await withProjectTx(ctx, async (db) => {
    const configs = await projectTextConfigs(db)
    return hybridSearch(db, space, queryVector, query, { candidates: 40, limit: 24, textSearchConfigs: configs })
  })
  const selected = selectChunks(retrieved, { perDocument: client.retrievalConfig.perDocumentLimit ?? 2, topK: client.retrievalConfig.topK ?? 8 })
  const threshold = client.retrievalConfig.similarityThreshold ?? null
  const topSimilarity = selected.reduce<number | null>((m, c) => (c.similarity !== null && (m === null || c.similarity > m) ? c.similarity : m), null)
  const meetsThreshold = threshold === null || (topSimilarity !== null && topSimilarity >= threshold)
  return { retrieved, selected, threshold, topSimilarity, meetsThreshold, queryTokens }
}

export async function runSearch(ctx: ProjectContext, rawQuery: string, o: SearchOptions): Promise<SearchResult> {
  const started = Date.now()
  const query = cleanQuery(rawQuery)
  const client = await withProjectTx(ctx, (db) => getOwnClient(db))
  if (!client || client.status !== 'active') throw new ApiError('client_inactive', 'This site is not active.')
  if (o.channel === 'api') await checkQuota(ctx, client)

  let selected: RetrievedChunk[] = []
  let chat: ChatResult | null = null
  let model: string | null = null
  let tokens = 0
  const finish = async (result: SearchResult, status: 'answered' | 'no_answer' | 'error', errorCode?: string) => {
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
        promptTokens: chat?.promptTokens ?? null,
        completionTokens: chat?.completionTokens ?? null,
        latencyMs: Date.now() - started,
      }),
    ).catch((err: unknown) => log.error('search log failed', { requestId: o.requestId, err }))
    // Failed searches don't count against the client's request quota; tokens already spent are still metered.
    const countRequest = o.channel === 'api' && status !== 'error'
    if (countRequest || tokens > 0) await meter(ctx, client, tokens, countRequest)
    return result
  }

  try {
    // 3–5. Embed the query, hybrid retrieval, dedupe, per-document cap, threshold.
    const r = await retrieveForQuery(ctx, client, query)
    selected = r.selected
    tokens += r.queryTokens
    const { threshold, topSimilarity, meetsThreshold } = r
    const debugBase = { threshold, topSimilarity }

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
      const result: SearchResult = { answer: NO_ANSWER, grounded: false, citations: [] }
      if (o.includeDebug) result.debug = { retrieved: debugRetrieved(), model: null, promptTokens: 0, completionTokens: 0, ...debugBase }
      return await finish(result, 'no_answer')
    }

    // 7. Generate, then validate citations and sanitise.
    const chatProvider = chatProviderFor(client.aiConfig)
    model = chatProvider.model
    const chatBudget = await reserveChatBudget(ctx.projectId)
    if (!chatBudget.ok) throw unavailable(chatBudget.retryAfterSeconds)
    const maxAnswerTokens = client.aiConfig.maxAnswerTokens ?? 512
    chat = await chatProvider.generate({
      system: systemPrompt({ siteName: client.name, maxAnswerWords: Math.round(maxAnswerTokens * 0.75), extraInstructions: client.aiConfig.extraInstructions }),
      user: userPrompt(context.text, query),
      temperature: client.aiConfig.temperature ?? 0.2,
      maxOutputTokens: Math.max(1024, maxAnswerTokens * 4),
      jsonSchema: ANSWER_JSON_SCHEMA,
    })
    tokens += chat.promptTokens + chat.completionTokens
    await withProjectTx(ctx, (db) =>
      recordUsage(db, { kind: 'generate', provider: chatProvider.provider, model: chatProvider.model, requests: 1, inputTokens: chat!.promptTokens, outputTokens: chat!.completionTokens }),
    )
    const final = finaliseAnswer(chat.text, context.sources, { maxChars: maxAnswerTokens * 6, meetsThreshold })
    const result: SearchResult = { ...final }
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
    await finish({ answer: '', grounded: false, citations: [] }, 'error', apiErr.code)
    throw apiErr
  }
}
