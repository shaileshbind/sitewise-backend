import config from '@payload-config'
import { REST_POST } from '@payloadcms/next/routes'

import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit, peekRateLimit } from '@/rag/http/rateLimit'
import { route } from '@/rag/http/route'

/**
 * Payload's sign-in behind a per-IP limit on failed attempts (Payload itself only locks an account after 5).
 * Successful sign-ins don't count, so a team behind one office IP isn't locked out. This static route takes
 * precedence over Payload's catch-all for exactly this path. The dashboard forwards the visitor's IP in
 * X-Forwarded-For; in production this path should be reachable only from the dashboard.
 */
const payloadPost = REST_POST(config)

const FAILURES = { limit: 10, windowSeconds: 900 }

export const POST = route({ name: 'users.login' }, async ({ req, ip }) => {
  const key = `ip:${ip ?? 'unknown'}:users.login.failed`
  const seen = await peekRateLimit(key, FAILURES.windowSeconds)
  if (seen.count >= FAILURES.limit) throw new ApiError('rate_limited', 'Too many failed sign-in attempts', undefined, { 'retry-after': String(seen.retryAfterSeconds) })
  const res = await payloadPost(req, { params: Promise.resolve({ slug: ['users', 'login'] }) })
  if (res.status === 401) await consumeRateLimit(key, FAILURES.limit, FAILURES.windowSeconds)
  return res
})
