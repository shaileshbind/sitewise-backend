import { createHmac, randomUUID } from 'node:crypto'

import { errorFrom, originOf, type SearchResult } from './types'

export { AISearchError } from './types'
export type { Conversation, SearchResult, Source, Usage } from './types'

/**
 * Server SDK for Node ≥ 18 (PLAN_V2 §12): mint access tokens for your pages, search from your backend, read this
 * month's usage, and tell the platform about changed pages (signed site webhooks). Keep the secret key and the
 * webhook secret in server-side configuration only.
 */

export type AISearchServerOptions = {
  /** The platform's address, e.g. https://ai.example.com. */
  baseUrl: string
  secretKey: string
  /** For notifyPageChanged: the website's webhook source ID and secret (dashboard → Crawler → Page-update webhook). */
  webhook?: { sourceId: string; secret: string }
  fetch?: typeof fetch
}

export type AccessToken = { accessToken: string; tokenType: 'Bearer'; expiresAt: string }

export type UsageReport = {
  period: string
  website: { searches: number; tokens: number; quota: { searches: number | null; tokens: number | null } }
  client: { searches: number; tokens: number; quota: { searches: number | null; tokens: number | null }; overQuota: 'reject' | 'throttle' }
  remaining: { searches: number | null; tokens: number | null }
}

export type PageEvent = { event: 'page.created' | 'page.updated' | 'page.deleted'; url: string }

export type PageEventResult = { url: string; outcome: 'queued' | 'ignored'; reason?: string }

/** At most this many events go in one webhook request (the API's limit). */
export const MAX_EVENTS_PER_REQUEST = 50

/** `v1=<hex HMAC-SHA-256(secret, "<timestamp>.<body>")>`, as the platform verifies it. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`
}

export class AISearchServer {
  readonly #base: string
  readonly #key: string
  readonly #webhook: AISearchServerOptions['webhook'] | null
  readonly #fetch: typeof fetch

  constructor(o: AISearchServerOptions) {
    if (!/^rag_sk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/.test(o.secretKey)) throw new Error('secretKey must be a secret key (rag_sk_…).')
    this.#base = originOf(o.baseUrl)
    this.#key = o.secretKey
    this.#webhook = o.webhook ?? null
    this.#fetch = o.fetch ?? globalThis.fetch.bind(globalThis)
  }

  async #call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await this.#fetch(`${this.#base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) throw await errorFrom(res)
    return res.json() as Promise<T>
  }

  /**
   * A short-lived token for one page view. `origin` binds it to your site's origin (it must be on the website's
   * allowed origins); `subject` (e.g. your user ID) enables per-visitor limits and is stored only as an HMAC.
   */
  createAccessToken(o: { ttlSeconds?: number; origin?: string; subject?: string } = {}): Promise<AccessToken> {
    return this.#call('POST', '/api/v1/auth/token', o)
  }

  /** One answer; pass the previous answer's `conversation.token` for a follow-up. */
  search(query: string, opts: { conversation?: string } = {}): Promise<SearchResult> {
    return this.#call('POST', '/api/v1/search', { query, ...(opts.conversation ? { conversation: opts.conversation } : {}) })
  }

  usage(): Promise<UsageReport> {
    return this.#call('GET', '/api/v1/usage')
  }

  /**
   * Reports created, updated or deleted pages, signed with the webhook secret. The platform fetches each page
   * itself; deleted pages are checked, not trusted. Sent in batches of 50; returns one result per URL.
   */
  async notifyPageChanged(events: PageEvent | PageEvent[]): Promise<PageEventResult[]> {
    if (!this.#webhook) throw new Error('Pass webhook: { sourceId, secret } to the constructor to send page events.')
    const list = Array.isArray(events) ? events : [events]
    const results: PageEventResult[] = []
    for (let i = 0; i < list.length; i += MAX_EVENTS_PER_REQUEST) {
      const body = JSON.stringify({ events: list.slice(i, i + MAX_EVENTS_PER_REQUEST), nonce: randomUUID() })
      const ts = Math.floor(Date.now() / 1000)
      const res = await this.#fetch(`${this.#base}/api/v1/webhooks/sites/${encodeURIComponent(this.#webhook.sourceId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rag-timestamp': String(ts), 'x-rag-signature': signWebhook(this.#webhook.secret, ts, body) },
        body,
      })
      if (!res.ok) throw await errorFrom(res)
      results.push(...((await res.json()) as { results: PageEventResult[] }).results)
    }
    return results
  }
}
