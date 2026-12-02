/** One error shape for every API surface. Messages are written for callers and never carry internals. */

export const ERROR_STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  origin_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  /** A follow-up sent with a conversation token that has expired or belongs elsewhere: start a new conversation. */
  conversation_expired: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  quota_exceeded: 429,
  client_inactive: 403,
  internal_error: 500,
  provider_unavailable: 503,
  not_ready: 503,
} as const

export type ErrorCode = keyof typeof ERROR_STATUS

export type ErrorBody = { error: { code: ErrorCode; message: string; requestId: string; details?: unknown } }

export class ApiError extends Error {
  override name = 'ApiError'
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
    readonly headers?: Record<string, string>,
  ) {
    super(message)
  }
  get status(): number {
    return ERROR_STATUS[this.code]
  }
}
