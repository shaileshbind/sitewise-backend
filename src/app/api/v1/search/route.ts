import { z } from 'zod'

import { corsHeaders, originAllowedByAnyClient } from '@/rag/http/cors'
import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit } from '@/rag/http/rateLimit'
import { jsonResponse, readJson, route } from '@/rag/http/route'
import { MAX_QUERY_CHARS, runSearch } from '@/rag/retrieval/search'
import { resolveCredential } from '@/rag/tenancy/resolveCredential'

/**
 * Surface B: POST /api/v1/search with `Authorization: Bearer rag_sk_… | rag_pk_…`.
 *
 * The project is resolved only from the key. Publishable keys must come from one of the client's allowed origins
 * and get CORS headers for exactly that origin; secret keys are for servers and never get CORS headers.
 * Per-IP and per-key rate limits, monthly quotas, 16 KB body limit, uniform errors with a request ID.
 */

const body = z.object({ query: z.string().max(MAX_QUERY_CHARS * 4) }).strict()

const KEY_LIMITS = { secret: { limit: 60, windowSeconds: 60 }, publishable: { limit: 20, windowSeconds: 60 } } as const
// A publishable key is public, so it also gets a daily ceiling well below what its per-minute limit would allow.
const KEY_DAILY_LIMITS = { secret: 20_000, publishable: 2_000 } as const

export const OPTIONS = route({ name: 'search.preflight', ipLimit: { limit: 120, windowSeconds: 60 } }, async ({ req }) => {
  const origin = req.headers.get('origin')
  const headers = origin && (await originAllowedByAnyClient(origin)) ? corsHeaders(origin) : {}
  return new Response(null, { status: 204, headers })
})

export const POST = route({ name: 'search', ipLimit: { limit: 60, windowSeconds: 60 } }, async ({ req, requestId, ip }) => {
  const origin = req.headers.get('origin')
  const auth = await resolveCredential({ authorization: req.headers.get('authorization'), origin, requiredScope: 'search:read', meta: { requestId, ip } })
  if (!auth.ok) {
    if (auth.reason === 'origin_not_allowed') throw new ApiError('origin_not_allowed', 'This origin is not allowed to use this key.')
    throw new ApiError('unauthorized', 'A valid API key is required.')
  }
  const actor = auth.ctx.actor
  if (actor.type !== 'credential') throw new ApiError('unauthorized', 'A valid API key is required.')
  const cors = actor.kind === 'publishable' && origin ? corsHeaders(origin) : {}

  try {
    const limit = KEY_LIMITS[actor.kind]
    const rl = await consumeRateLimit(`cred:${actor.credentialId}:search`, limit.limit, limit.windowSeconds)
    if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
    const daily = await consumeRateLimit(`cred:${actor.credentialId}:search:day`, KEY_DAILY_LIMITS[actor.kind], 86_400)
    if (!daily.allowed) throw new ApiError('rate_limited', 'Daily limit for this key reached', undefined, { 'retry-after': String(daily.retryAfterSeconds) })
    const { query } = await readJson(req, body, 16 * 1024)
    const result = await runSearch(auth.ctx, query, { channel: 'api', requestId, credentialId: actor.credentialId })
    return jsonResponse({ requestId, answer: result.answer, grounded: result.grounded, citations: result.citations }, { requestId, headers: cors })
  } catch (err) {
    // Errors carry the same CORS headers, so a browser widget can read them.
    if (err instanceof ApiError) throw new ApiError(err.code, err.message, err.details, { ...err.headers, ...cors })
    throw err
  }
})
