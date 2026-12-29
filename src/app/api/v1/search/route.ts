import { z } from 'zod'

import { MAX_CONVERSATION_TOKEN_CHARS, openConversation } from '@/rag/conversation/state'
import { authenticate, consumeSearchLimits, ownerOf, withCors } from '@/rag/http/clientApi'
import { preflight } from '@/rag/http/cors'
import { jsonResponse, readJson, route } from '@/rag/http/route'
import { answerPieces, streamEvents } from '@/rag/http/sse'
import { publicResult } from '@/rag/retrieval/publicResult'
import { MAX_QUERY_CHARS, runSearch, type SearchOptions } from '@/rag/retrieval/search'

/**
 * Surface B: POST /api/v1/search with `Authorization: Bearer rag_sk_… | rag_pk_… | rag_at_…` (PLAN_V2 §11).
 *
 * The website is resolved only from the credential. Browser credentials (publishable keys, access tokens) must come
 * from one of the website's allowed origins and get CORS headers for exactly that origin; secret keys never do.
 * `"stream": true` answers with server-sent events: progress, then the checked answer in pieces, sources and done.
 * Per-IP limits, per-key limits from the client's plan, monthly quotas, a 16 KB body, uniform errors with a request ID.
 * A follow-up sends the `conversation` token of the previous answer (ADR-065); an expired one is refused before the
 * stream opens, so the caller can start a new conversation.
 */

const body = z
  .object({ query: z.string().max(MAX_QUERY_CHARS * 4), stream: z.boolean().optional(), conversation: z.string().max(MAX_CONVERSATION_TOKEN_CHARS).optional() })
  .strict()

export const OPTIONS = route({ name: 'search.preflight', ipLimit: { limit: 120, windowSeconds: 60 } }, async ({ req }) => preflight(req))

export const POST = route({ name: 'search', ipLimit: { limit: 60, windowSeconds: 60 }, browser: true }, async ({ req, requestId, ip }) => {
  const caller = await authenticate(req, { requestId, ip }, ['secret', 'publishable', 'token'])
  return withCors(caller, async () => {
    await consumeSearchLimits(caller, await ownerOf(caller))
    const { query, stream, conversation } = await readJson(req, body, 16 * 1024)
    const options: SearchOptions = {
      channel: 'api',
      requestId,
      credentialId: caller.credentialId,
      via: caller.kind,
      conversation: conversation === undefined ? undefined : openConversation(caller.ctx.projectId, conversation),
    }
    if (!stream) return jsonResponse(publicResult(requestId, await runSearch(caller.ctx, query, options)), { requestId, headers: caller.cors })

    return streamEvents(
      (emit, signal) => runSearch(caller.ctx, query, { ...options, signal, onStage: (stage) => emit('status', { stage }) }),
      (result, emit) => {
        const r = publicResult(requestId, result)
        for (const delta of answerPieces(r.answer)) emit('answer', { delta })
        emit('sources', { sources: r.sources })
        emit('done', { requestId, insufficientContext: r.insufficientContext, answerType: r.answerType, relatedQuestions: r.relatedQuestions, usage: r.usage, conversation: r.conversation })
      },
      { requestId, headers: caller.cors },
    )
  })
})
