import { ApiError as GenAiApiError, GoogleGenAI } from '@google/genai'

import { checkVector, EmbeddingError, type EmbeddingInput, type EmbeddingProvider } from './embeddings'

/**
 * Gemini embeddings (gemini-embedding-001). Documents and queries use the model's retrieval task types with the same
 * model and output size. Truncated (Matryoshka) outputs such as 768 dimensions are not normalised by the API, so
 * every vector is checked and L2-normalised here.
 *
 * Retries: 429 and 5xx with exponential backoff and full jitter (honouring Retry-After when present); 4xx other than
 * 429 are not retried. The key is used only on the server and never logged.
 */

export type GeminiEmbedderOptions = {
  apiKey: string
  model: string
  dimensions: number
  maxRetries?: number
  baseDelayMs?: number
  /** Test hook: replaces the SDK call. */
  embed?: (args: { texts: string[]; taskType: string; signal?: AbortSignal }) => Promise<(number[] | undefined)[]>
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new EmbeddingError('aborted', false))
    })
  })

export function createGeminiEmbedder(o: GeminiEmbedderOptions): EmbeddingProvider {
  const client = o.embed ? null : new GoogleGenAI({ apiKey: o.apiKey })
  const maxRetries = o.maxRetries ?? 6
  const baseDelay = o.baseDelayMs ?? 1000

  const callApi = async (texts: string[], taskType: string, signal?: AbortSignal): Promise<(number[] | undefined)[]> => {
    if (o.embed) return o.embed({ texts, taskType, signal })
    const res = await client!.models.embedContent({
      model: o.model,
      contents: texts,
      config: { taskType, outputDimensionality: o.dimensions, abortSignal: signal },
    })
    return (res.embeddings ?? []).map((e) => e.values)
  }

  async function embed(texts: string[], taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY', signal?: AbortSignal): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      try {
        const values = await callApi(texts, taskType, signal)
        if (values.length !== texts.length) throw new EmbeddingError(`expected ${texts.length} embeddings, got ${values.length}`, false)
        return values.map((v) => checkVector(v, o.dimensions))
      } catch (err) {
        const status = err instanceof GenAiApiError ? err.status : (err as { status?: number }).status
        const retryable = err instanceof EmbeddingError ? err.retryable : status === 429 || status === undefined || status >= 500
        if (!retryable || attempt >= maxRetries) {
          if (err instanceof EmbeddingError) throw err
          // The provider's message can echo request details; keep only the status.
          throw new EmbeddingError(status ? `embedding provider returned HTTP ${status}` : 'embedding provider request failed', retryable, status)
        }
        const retryAfter = Number((err as { headers?: Record<string, string> }).headers?.['retry-after'])
        const cap = Math.min(60_000, baseDelay * 2 ** attempt)
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.random() * cap, signal)
      }
    }
  }

  return {
    provider: 'gemini',
    model: o.model,
    dimensions: o.dimensions,
    modelVersion: `${o.model}@${o.dimensions}`,
    // The free tier allows ~30k tokens/min; keep single requests well under that.
    maxBatch: 50,
    maxBatchTokens: 12_000,
    embedDocuments: (inputs: EmbeddingInput[], signal?: AbortSignal) => embed(inputs.map((i) => i.text), 'RETRIEVAL_DOCUMENT', signal),
    embedQuery: async (text: string, signal?: AbortSignal) => (await embed([text], 'RETRIEVAL_QUERY', signal))[0]!,
  }
}
