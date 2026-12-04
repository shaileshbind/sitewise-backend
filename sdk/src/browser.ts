import { readEvents } from './sse'
import { AISearchError, errorFrom, originOf, type Conversation, type PublicConfig, type SearchOptions, type SearchResult, type SearchStage, type Source, type StreamHandlers } from './types'

export { AISearchError } from './types'
export type { Conversation, PublicConfig, SearchOptions, SearchResult, Source, StreamHandlers, Usage, WidgetSettings } from './types'

/**
 * Browser SDK (PLAN_V2 §12). Uses either a publishable site key (rag_pk_…, only from the website's allowed origins)
 * or short-lived access tokens from the site's own backend. A secret key (rag_sk_…) is refused: it must never be in
 * a page. Tokens are kept in memory only; requests never send cookies.
 */

export type TokenResponse = { accessToken: string; expiresAt?: string }

export type AISearchOptions = {
  /** The platform's address, e.g. https://ai.example.com. */
  baseUrl: string
  siteKey?: string
  /** Returns a fresh access token (from your backend's token route). Called again 60 s before expiry. */
  getToken?: () => Promise<TokenResponse | string>
  fetch?: typeof fetch
}

const searchBody = (query: string, opts: SearchOptions, stream = false) =>
  JSON.stringify({ query, ...(stream ? { stream: true } : {}), ...(opts.conversation ? { conversation: opts.conversation } : {}) })

/** A token is renewed this long before it expires. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000

export class AISearch {
  readonly #base: string
  readonly #fetch: typeof fetch
  readonly #siteKey: string | null
  readonly #getToken: AISearchOptions['getToken'] | null
  #token: { value: string; expiresAt: number | null } | null = null
  #renewing: Promise<string> | null = null

  constructor(o: AISearchOptions) {
    if (o.siteKey?.startsWith('rag_sk_')) {
      throw new Error('Never put a secret key (rag_sk_…) in a browser: use a publishable site key (rag_pk_…) or access tokens from your backend.')
    }
    if (!!o.siteKey === !!o.getToken) throw new Error('Pass either siteKey or getToken.')
    if (o.siteKey && !/^rag_pk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/.test(o.siteKey)) throw new Error('siteKey must be a publishable key (rag_pk_…).')
    this.#base = originOf(o.baseUrl)
    this.#fetch = o.fetch ?? globalThis.fetch.bind(globalThis)
    this.#siteKey = o.siteKey ?? null
    this.#getToken = o.getToken ?? null
  }

  async #credential(renew = false): Promise<string> {
    if (this.#siteKey) return this.#siteKey
    const t = this.#token
    if (!renew && t && (t.expiresAt === null || t.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now())) return t.value
    // One renewal at a time, shared by concurrent requests.
    this.#renewing ??= (async () => {
      try {
        const r = await this.#getToken!()
        const value = typeof r === 'string' ? r : r.accessToken
        if (!value?.startsWith('rag_at_')) throw new AISearchError('token_error', 'The token route did not return an access token', 0)
        const expiresAt = typeof r === 'string' || !r.expiresAt ? null : Date.parse(r.expiresAt)
        this.#token = { value, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null }
        return value
      } finally {
        this.#renewing = null
      }
    })()
    return this.#renewing
  }

  async #send(path: string, init: RequestInit, retried = false): Promise<Response> {
    const credential = await this.#credential()
    const res = await this.#fetch(`${this.#base}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${credential}` },
      credentials: 'omit',
    })
    // An expired or revoked token: renew once and retry.
    if (res.status === 401 && this.#getToken && !retried) {
      await this.#credential(true)
      return this.#send(path, init, true)
    }
    if (!res.ok) throw await errorFrom(res)
    return res
  }

  /** The website's public widget settings. */
  async config(): Promise<PublicConfig> {
    return (await this.#send('/api/v1/config', { method: 'GET' })).json() as Promise<PublicConfig>
  }

  /** One answer with its sources. Pass the previous answer's `conversation.token` as `conversation` for a follow-up. */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchResult> {
    const res = await this.#send('/api/v1/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: searchBody(query, opts), signal: opts.signal })
    return res.json() as Promise<SearchResult>
  }

  /**
   * The same answer, streamed: progress, then the checked answer in pieces, then sources. Resolves with the full
   * result; rejects with AISearchError (also for an error that arrives after the stream opened).
   */
  async searchStream(query: string, handlers: StreamHandlers = {}, opts: SearchOptions = {}): Promise<SearchResult> {
    const res = await this.#send('/api/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: searchBody(query, opts, true),
      signal: opts.signal,
    })
    if (!res.headers.get('content-type')?.startsWith('text/event-stream') || !res.body) {
      const r = (await res.json()) as SearchResult
      handlers.onDelta?.(r.answer, r.answer)
      handlers.onSources?.(r.sources)
      return r
    }
    let answer = ''
    let sources: Source[] = []
    for await (const { event, data } of readEvents(res.body)) {
      const d = data as Record<string, unknown>
      if (event === 'status') handlers.onStatus?.(d.stage as SearchStage)
      else if (event === 'answer' && typeof d.delta === 'string') {
        answer += d.delta
        handlers.onDelta?.(d.delta, answer)
      } else if (event === 'sources') {
        sources = d.sources as Source[]
        handlers.onSources?.(sources)
      } else if (event === 'error') {
        const e = d.error as { code: string; message: string; requestId?: string }
        throw new AISearchError(e.code, e.message, 200, e.requestId ?? null)
      } else if (event === 'done') {
        return {
          requestId: d.requestId as string,
          answer,
          insufficientContext: d.insufficientContext as boolean,
          sources,
          usage: d.usage as SearchResult['usage'],
          conversation: d.conversation as Conversation,
        }
      }
    }
    throw new AISearchError('stream_closed', 'The answer stream ended early', 200, res.headers.get('x-request-id'))
  }

  /** Rates an answer (one rating per answer; the last one counts). */
  async feedback(requestId: string, rating: 'up' | 'down', comment?: string): Promise<void> {
    await this.#send('/api/v1/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, rating, ...(comment ? { comment } : {}) }) })
  }
}
