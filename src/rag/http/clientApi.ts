import { getOwnClient, type Client } from '../db/repositories/clients'
import { withProjectTx } from '../db/tx'
import type { ProjectContext, RequestMeta } from '../tenancy/context'
import { resolveCredential } from '../tenancy/resolveCredential'
import { corsHeaders } from './cors'
import { ApiError } from './errors'
import { consumeRateLimit } from './rateLimit'

/**
 * Shared by the client-facing API (Surface B, PLAN_V2 §11). The website comes only from the credential. CORS headers
 * go to browsers only, i.e. to publishable keys and access tokens used from an allowed origin; a secret key never
 * gets them. Errors carry the same CORS headers, so a widget can read them.
 */

export type CallerKind = 'secret' | 'publishable' | 'token'

export type Caller = {
  ctx: ProjectContext
  kind: CallerKind
  /** The key itself, or a token's parent secret key. */
  credentialId: string
  jti: string | null
  sub: string | null
  cors: Record<string, string>
}

const REFUSED: Record<CallerKind, string> = {
  secret: 'A valid secret API key is required.',
  publishable: 'A valid API key is required.',
  token: 'A valid API key or access token is required.',
}

export async function authenticate(req: Request, meta: RequestMeta, allowed: readonly CallerKind[]): Promise<Caller> {
  const origin = req.headers.get('origin')
  const auth = await resolveCredential({ authorization: req.headers.get('authorization'), origin, requiredScope: 'search:read', meta })
  if (!auth.ok) {
    if (auth.reason === 'origin_not_allowed') throw new ApiError('origin_not_allowed', 'This origin is not allowed to use this key.')
    throw new ApiError('unauthorized', REFUSED[allowed[allowed.length - 1]!])
  }
  const actor = auth.ctx.actor
  if (actor.type !== 'credential') throw new ApiError('unauthorized', REFUSED.publishable)
  const cors = actor.kind !== 'secret' && origin ? corsHeaders(origin) : {}
  if (!allowed.includes(actor.kind)) {
    const message = actor.kind === 'secret' ? 'Use a publishable key or an access token here.' : 'This endpoint needs a secret key (server to server).'
    throw new ApiError('forbidden', message, undefined, cors)
  }
  return { ctx: auth.ctx, kind: actor.kind, credentialId: actor.credentialId, jti: actor.jti ?? null, sub: actor.sub ?? null, cors }
}

/** Runs a handler for an authenticated caller; any ApiError it throws keeps the caller's CORS headers. */
export async function withCors<T>(caller: Pick<Caller, 'cors'>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof ApiError) throw new ApiError(err.code, err.message, err.details, { ...err.headers, ...caller.cors })
    throw err
  }
}

const limited = (retryAfterSeconds: number, message = 'Too many requests') => new ApiError('rate_limited', message, undefined, { 'retry-after': String(retryAfterSeconds) })

// A browser credential is public, so it also gets a daily ceiling well below what its per-minute limit would allow.
const DAILY_SEARCHES = { secret: 20_000, browser: 2_000 } as const
/** Searches per minute for one visitor of a token minted with a subject. */
export const SEARCHES_PER_SUBJECT_MINUTE = 10

/**
 * Search limits from the client's plan: secret keys use the server bucket; publishable keys use their own browser
 * bucket; access tokens share their parent key's browser bucket, plus 10 a minute per visitor (`sub`).
 */
export async function consumeSearchLimits(caller: Caller, owner: Client): Promise<void> {
  const browser = caller.kind !== 'secret'
  const bucket = caller.kind === 'token' ? `cred:${caller.credentialId}:tokens:search` : `cred:${caller.credentialId}:search`
  const perMinute = await consumeRateLimit(bucket, browser ? owner.limits.keyRpmBrowser : owner.limits.keyRpmSecret, 60)
  if (!perMinute.allowed) throw limited(perMinute.retryAfterSeconds)
  const daily = await consumeRateLimit(`${bucket}:day`, browser ? DAILY_SEARCHES.browser : DAILY_SEARCHES.secret, 86_400)
  if (!daily.allowed) throw limited(daily.retryAfterSeconds, 'Daily limit for this key reached')
  if (caller.sub) {
    const visitor = await consumeRateLimit(`cred:${caller.credentialId}:sub:${caller.sub}:search`, SEARCHES_PER_SUBJECT_MINUTE, 60)
    if (!visitor.allowed) throw limited(visitor.retryAfterSeconds)
  }
}

export async function ownerOf(caller: Caller): Promise<Client> {
  const owner = await withProjectTx(caller.ctx, getOwnClient)
  if (!owner) throw new ApiError('unauthorized', REFUSED.publishable)
  return owner
}
