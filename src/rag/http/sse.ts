import { ApiError } from './errors'

/**
 * Server-sent events for streamed answers (PLAN_V2 §11, ADR-049). Only checked text is ever sent: the answer is
 * produced and validated exactly as for a JSON response, then sent in pieces. What streams early is progress
 * (`status` events), not unchecked model output.
 *
 * The stream opens only once the work emits its first event, so authentication, rate-limit, quota and validation
 * errors that happen before it come back as ordinary JSON errors. A heartbeat comment goes out every 15 s and the
 * stream closes after 60 s.
 */

export const HEARTBEAT_MS = 15_000
export const MAX_STREAM_MS = 60_000

export function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** The checked answer in pieces of a few words, whitespace kept, so the pieces join back to the exact text. */
export function answerPieces(text: string, wordsPerPiece = 4): string[] {
  const words = text.match(/\S+\s*/g) ?? []
  const pieces: string[] = []
  for (let i = 0; i < words.length; i += wordsPerPiece) pieces.push(words.slice(i, i + wordsPerPiece).join(''))
  const lead = text.match(/^\s+/)?.[0]
  if (lead && pieces.length) pieces[0] = lead + pieces[0]
  return pieces
}

export type Emit = (event: string, data: unknown) => void

/**
 * Runs `work`, streaming what it emits. `finish` turns the work's result into the closing events. If the work
 * fails before its first event, the error is thrown (the caller answers with JSON); after that it becomes an
 * `error` event. `signal` aborts when the client goes away or the time limit hits, so the work (an AI call) stops
 * instead of running, and costing, for nobody.
 */
export async function streamEvents<T>(
  work: (emit: Emit, signal: AbortSignal) => Promise<T>,
  finish: (result: T, emit: Emit) => void,
  o: { requestId: string; headers: Record<string, string>; heartbeatMs?: number; maxMs?: number },
): Promise<Response> {
  const encoder = new TextEncoder()
  const abort = new AbortController()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let closed = false
  const timers: ReturnType<typeof setTimeout>[] = []
  const stop = () => {
    closed = true
    for (const t of timers) clearTimeout(t)
  }
  const send = (chunk: string) => {
    if (closed) return
    try {
      controller.enqueue(encoder.encode(chunk))
    } catch {
      stop()
    }
  }
  const close = () => {
    if (closed) return
    stop()
    try {
      controller.close()
    } catch {
      // Already closed by the client.
    }
  }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      stop()
      abort.abort()
    },
  })

  let opened = false
  let markOpen!: () => void
  const open = new Promise<void>((resolve) => (markOpen = resolve))
  const emit: Emit = (event, data) => {
    if (!opened) {
      opened = true
      markOpen()
    }
    send(sseEvent(event, data))
  }

  const running = work(emit, abort.signal)
  // A failure before the first event propagates (normal JSON error); anything else lets the stream open.
  await Promise.race([open, running.then(() => undefined)])

  const errorEvent = (err: unknown) => {
    const e = err instanceof ApiError ? err : new ApiError('internal_error', 'Something went wrong. Quote the request ID when reporting it.')
    return { error: { code: e.code, message: e.message, requestId: o.requestId } }
  }
  timers.push(setInterval(() => send(': ping\n\n'), o.heartbeatMs ?? HEARTBEAT_MS))
  timers.push(
    setTimeout(() => {
      send(sseEvent('error', errorEvent(new ApiError('provider_unavailable', 'The answer took too long. Try again.'))))
      close()
      abort.abort()
    }, o.maxMs ?? MAX_STREAM_MS),
  )
  running.then(
    (result) => {
      if (closed) return
      finish(result, emit)
      close()
    },
    (err: unknown) => {
      send(sseEvent('error', errorEvent(err)))
      close()
    },
  )

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-request-id': o.requestId,
      ...o.headers,
    },
  })
}
