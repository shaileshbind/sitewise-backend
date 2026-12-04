/** Shapes of the client API v1 (PLAN_V2 §11), shared by the browser SDK, the server SDK and the widget. */

export type Source = { id: string; pageId: string; title: string | null; url: string; snippet: string; similarity: number | null }

/** Tokens of the answer model as the provider reported them (for a follow-up, with its question rewrite). */
export type Usage = { inputTokens: number; outputTokens: number; estimated: boolean }

/**
 * The conversation an answer belongs to. Send `token` as the `conversation` option of the next question to ask a
 * follow-up ("and how much is it?"). It is sealed by the platform, works only on this website and expires 30 minutes
 * after the last answer; then the platform answers `conversation_expired` and a new conversation starts.
 */
export type Conversation = { id: string; turn: number; token: string }

export type SearchOptions = {
  signal?: AbortSignal
  /** The previous answer's `conversation.token`, to ask a follow-up. */
  conversation?: string
}

export type SearchResult = {
  requestId: string
  /** Plain text with [cN] markers pointing at `sources`. */
  answer: string
  /** True with the fixed "not enough information" answer and no sources. */
  insufficientContext: boolean
  sources: Source[]
  usage: Usage
  conversation: Conversation
}

export type WidgetSettings = {
  assistantName: string
  welcomeMessage: string
  placeholder: string
  suggestedQuestions: string[]
  language: string
  theme: 'light' | 'dark' | 'auto'
  primaryColor: string
  logoUrl: string | null
  position: 'bottom-right' | 'bottom-left' | 'inline'
  showSources: boolean
  feedback: boolean
  poweredBy: boolean
}

export type PublicConfig = { website: { name: string }; widget: WidgetSettings; limits: { maxQueryChars: number }; streaming: boolean }

export type SearchStage = 'retrieving' | 'generating'

export type StreamHandlers = {
  onStatus?: (stage: SearchStage) => void
  /** A piece of the checked answer, and the answer so far. */
  onDelta?: (delta: string, answerSoFar: string) => void
  onSources?: (sources: Source[]) => void
}

/** Every refused request: the API's error code and message, the HTTP status, and the request ID to quote. */
export class AISearchError extends Error {
  override name = 'AISearchError'
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly requestId: string | null = null,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message)
  }
}

/** Turns a non-2xx response into an AISearchError (the body may not be JSON, e.g. from a proxy). */
export async function errorFrom(res: Response): Promise<AISearchError> {
  let code = 'http_error'
  let message = `HTTP ${res.status}`
  let requestId = res.headers.get('x-request-id')
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; requestId?: string } }
    if (body.error?.code) code = body.error.code
    if (body.error?.message) message = body.error.message
    requestId = body.error?.requestId ?? requestId
  } catch {
    // Not JSON: keep the status.
  }
  const retry = Number(res.headers.get('retry-after'))
  return new AISearchError(code, message, res.status, requestId, Number.isFinite(retry) && retry > 0 ? retry : null)
}

/** The platform's origin from a URL; refuses anything but http(s). */
export function originOf(baseUrl: string): string {
  const u = new URL(baseUrl)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('baseUrl must be an http(s) URL')
  return u.origin
}
