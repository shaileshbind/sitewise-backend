import { randomBytes } from 'node:crypto'
import ipaddr from 'ipaddr.js'
import type { NextRequest } from 'next/server'
import type { z } from 'zod'

import { getCoreEnv } from '../config/env'
import { log } from '../logging/logger'
import { corsHeaders, originAllowedByAnyClient } from './cors'
import { ApiError, type ErrorBody } from './errors'
import { consumeRateLimit } from './rateLimit'

/**
 * Wrapper for every route handler: request ID, client IP, per-IP rate limit, uniform errors, no internals leaked.
 * Handlers return plain data (sent as JSON 200) or a Response.
 */

export type RouteArgs<P> = { req: NextRequest; params: P; requestId: string; ip: string | null }
export type RouteOptions = {
  name: string
  ipLimit?: { limit: number; windowSeconds: number }
  /**
   * A route browsers call (the widget). Refusals that happen before a credential is resolved (no or bad key, origin
   * not allowed, per-IP limit) then carry CORS headers for an origin some active website allows, the rule preflight
   * already uses, so the SDK can read a 401 and renew its token, or read Retry-After.
   */
  browser?: boolean
}

const BROWSER_READABLE = new Set(['unauthorized', 'origin_not_allowed', 'rate_limited'])

const newRequestId = () => `req_${randomBytes(10).toString('hex')}`

/** Client IP from X-Forwarded-For, trusting only the configured number of proxy hops. Null when it can't be trusted. */
export function clientIp(headers: Headers, trustedHops: number): string | null {
  if (trustedHops <= 0) return null
  const chain = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  // Fewer entries than trusted proxies means the request skipped a proxy (or the hop count is wrong): every entry
  // could then come from the caller, so none is trusted.
  const candidate = chain[chain.length - trustedHops]
  if (!candidate || !ipaddr.isValid(candidate)) return null
  return ipaddr.process(candidate).toString()
}

export function jsonResponse(data: unknown, init: { status?: number; requestId: string; headers?: Record<string, string> }): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': init.requestId, ...init.headers },
  })
}

function errorResponse(err: ApiError, requestId: string): Response {
  const body: ErrorBody = { error: { code: err.code, message: err.message, requestId, ...(err.details ? { details: err.details } : {}) } }
  return jsonResponse(body, { status: err.status, requestId, headers: err.headers })
}

export function route<P = Record<string, never>>(opts: RouteOptions, handler: (args: RouteArgs<P>) => Promise<unknown>) {
  return async (req: NextRequest, context: { params: Promise<P> }): Promise<Response> => {
    const requestId = newRequestId()
    const started = Date.now()
    const ip = clientIp(req.headers, getCoreEnv().RAG_TRUST_PROXY_HOPS)
    try {
      if (opts.ipLimit) {
        const rl = await consumeRateLimit(`ip:${ip ?? 'unknown'}:${opts.name}`, opts.ipLimit.limit, opts.ipLimit.windowSeconds)
        if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
      }
      const params = (await context.params) ?? ({} as P)
      const result = await handler({ req, params, requestId, ip })
      const res = result instanceof Response ? result : jsonResponse(result, { requestId })
      res.headers.set('x-request-id', requestId)
      log.info('request', { requestId, route: opts.name, method: req.method, status: res.status, ms: Date.now() - started })
      return res
    } catch (err) {
      if (err instanceof ApiError) {
        log.info('request', { requestId, route: opts.name, method: req.method, status: err.status, code: err.code, ms: Date.now() - started })
        const origin = req.headers.get('origin')
        if (opts.browser && origin && BROWSER_READABLE.has(err.code) && !err.headers?.['access-control-allow-origin'] && (await originAllowedByAnyClient(origin))) {
          return errorResponse(new ApiError(err.code, err.message, err.details, { ...err.headers, ...corsHeaders(origin) }), requestId)
        }
        return errorResponse(err, requestId)
      }
      log.error('unhandled error', { requestId, route: opts.name, method: req.method, err })
      return errorResponse(new ApiError('internal_error', 'Something went wrong. Quote the request ID when reporting it.'), requestId)
    }
  }
}

/** Reads and validates a JSON body with a hard size cap (checked on the bytes actually received, not just the header). */
export async function readJson<S extends z.ZodType>(req: Request, schema: S, maxBytes: number): Promise<z.infer<S>> {
  const raw = await readRawBody(req, maxBytes)
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new ApiError('invalid_request', 'Body is not valid JSON')
  }
  return parseOr400(schema, data)
}

/** The exact request body as text (needed to verify signatures), JSON content type only, size-capped. */
export async function readRawBody(req: Request, maxBytes: number): Promise<string> {
  const type = req.headers.get('content-type') ?? ''
  if (!/^application\/json\b/i.test(type)) throw new ApiError('unsupported_media_type', 'Content-Type must be application/json')
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (declared > maxBytes) throw new ApiError('payload_too_large', `Body must be at most ${maxBytes} bytes`)

  const reader = req.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ApiError('payload_too_large', `Body must be at most ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function parseOr400<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data)
  if (!result.success) {
    throw new ApiError(
      'invalid_request',
      'Request validation failed',
      result.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

export function searchParamsObject(req: NextRequest): Record<string, string> {
  return Object.fromEntries(req.nextUrl.searchParams.entries())
}
