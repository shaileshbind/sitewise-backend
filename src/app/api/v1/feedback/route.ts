import { z } from 'zod'

import { recentSearchExists, upsertFeedback } from '@/rag/db/repositories/search'
import { withProjectTx } from '@/rag/db/tx'
import { authenticate, withCors } from '@/rag/http/clientApi'
import { preflight } from '@/rag/http/cors'
import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit } from '@/rag/http/rateLimit'
import { readJson, route } from '@/rag/http/route'
import { redactQuery } from '@/rag/retrieval/redact'

/**
 * POST /api/v1/feedback: rate an answer (PLAN_V2 §11). The search must belong to this website and be at most
 * 7 days old; one rating per search, the last one wins; the comment is redacted like queries. 204 No Content.
 */

const body = z
  .object({
    requestId: z.string().regex(/^req_[0-9a-f]{20}$/),
    rating: z.enum(['up', 'down']),
    comment: z.string().max(500).optional(),
  })
  .strict()

const FEEDBACK_WINDOW_DAYS = 7
const FEEDBACK_PER_MINUTE = 60

export const OPTIONS = route({ name: 'feedback.preflight', ipLimit: { limit: 120, windowSeconds: 60 } }, async ({ req }) => preflight(req))

export const POST = route({ name: 'feedback', ipLimit: { limit: 60, windowSeconds: 60 }, browser: true }, async ({ req, requestId, ip }) => {
  const caller = await authenticate(req, { requestId, ip }, ['secret', 'publishable', 'token'])
  return withCors(caller, async () => {
    const rl = await consumeRateLimit(`cred:${caller.credentialId}:feedback`, FEEDBACK_PER_MINUTE, 60)
    if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
    const input = await readJson(req, body, 4 * 1024)
    const comment = input.comment?.trim() ? redactQuery(input.comment.trim()).slice(0, 500) : null
    await withProjectTx(caller.ctx, async (db) => {
      if (!(await recentSearchExists(db, input.requestId, FEEDBACK_WINDOW_DAYS))) throw new ApiError('not_found', 'No search with this request ID in the last 7 days')
      await upsertFeedback(db, input.requestId, input.rating === 'up' ? 1 : -1, comment)
    })
    return new Response(null, { status: 204, headers: { 'x-request-id': requestId, ...caller.cors } })
  })
})
