import { z } from 'zod'

import { DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS, MIN_TTL_SECONDS, mintAccessToken } from '@/rag/credentials/accessToken'
import { getOwnWebsite } from '@/rag/db/repositories/websites'
import { withProjectTx } from '@/rag/db/tx'
import { normalizeOrigin } from '@/rag/domain/websiteConfig'
import { authenticate } from '@/rag/http/clientApi'
import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit } from '@/rag/http/rateLimit'
import { jsonResponse, readJson, route } from '@/rag/http/route'
import { log } from '@/rag/logging/logger'

/**
 * POST /api/v1/auth/token (PLAN_V2 §6.1): a client's backend trades its secret key for a short-lived access token
 * that its pages give the widget. Server to server only: no CORS. The token is never stored or logged; its jti is.
 */

const body = z
  .object({
    ttlSeconds: z.number().int().min(MIN_TTL_SECONDS).max(MAX_TTL_SECONDS).optional(),
    /** Binds the token to one page origin, which must be on the website's allow-list. */
    origin: z.string().max(300).optional(),
    /** The caller's end-user ID (any string); stored only as an HMAC, for per-visitor limits. */
    subject: z.string().min(1).max(200).optional(),
  })
  .strict()

const MINTS_PER_MINUTE = 120

export const POST = route({ name: 'auth.token', ipLimit: { limit: 600, windowSeconds: 60 } }, async ({ req, requestId, ip }) => {
  const caller = await authenticate(req, { requestId, ip }, ['secret'])
  const rl = await consumeRateLimit(`cred:${caller.credentialId}:mint`, MINTS_PER_MINUTE, 60)
  if (!rl.allowed) throw new ApiError('rate_limited', 'Too many tokens requested', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
  const input = await readJson(req, body, 4 * 1024)

  const website = await withProjectTx(caller.ctx, getOwnWebsite)
  if (!website) throw new ApiError('unauthorized', 'A valid secret API key is required.')
  let origin: string | undefined
  if (input.origin !== undefined) {
    origin = normalizeOrigin(input.origin) ?? undefined
    if (!origin || !website.allowedOrigins.includes(origin)) {
      throw new ApiError('invalid_request', "origin must be one of the website's allowed origins", [{ path: 'origin', message: 'not an allowed origin' }])
    }
  }
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_TTL_SECONDS
  const { token, payload } = mintAccessToken({ websiteId: website.projectId, clientId: website.clientId, credentialId: caller.credentialId, ttlSeconds, origin, subject: input.subject })
  log.info('access token issued', { requestId, projectId: website.projectId, credentialId: caller.credentialId, jti: payload.jti, ttlSeconds, bound: !!origin })
  return jsonResponse({ accessToken: token, tokenType: 'Bearer', expiresAt: new Date(payload.exp * 1000).toISOString() }, { status: 201, requestId })
})
