/**
 * Provider-independent embedding interface (section 8). Gemini first; OpenAI, Groq and Mistral can be added as
 * further implementations without touching chunking, storage or retrieval.
 */

export type EmbeddingInput = { text: string }

export interface EmbeddingProvider {
  readonly provider: string
  readonly model: string
  readonly dimensions: number
  /** Stored on every vector row; changes when the model or its output size changes. */
  readonly modelVersion: string
  /** Most texts accepted per request. */
  readonly maxBatch: number
  /** Most estimated tokens per request. */
  readonly maxBatchTokens: number
  embedDocuments(inputs: EmbeddingInput[], signal?: AbortSignal): Promise<number[][]>
  embedQuery(text: string, signal?: AbortSignal): Promise<number[]>
  /** Optional: the same calls with the input tokens the provider reported (null when it didn't). */
  embedDocumentsReported?(inputs: EmbeddingInput[], signal?: AbortSignal): Promise<{ vectors: number[][]; inputTokens: number | null }>
  embedQueryReported?(text: string, signal?: AbortSignal): Promise<{ vector: number[]; inputTokens: number | null }>
}

/** Embeds documents and returns the provider-reported input tokens, or null when the provider doesn't report them. */
export async function embedDocumentsWithUsage(p: EmbeddingProvider, inputs: EmbeddingInput[], signal?: AbortSignal): Promise<{ vectors: number[][]; inputTokens: number | null }> {
  return p.embedDocumentsReported ? p.embedDocumentsReported(inputs, signal) : { vectors: await p.embedDocuments(inputs, signal), inputTokens: null }
}

export async function embedQueryWithUsage(p: EmbeddingProvider, text: string, signal?: AbortSignal): Promise<{ vector: number[]; inputTokens: number | null }> {
  return p.embedQueryReported ? p.embedQueryReported(text, signal) : { vector: await p.embedQuery(text, signal), inputTokens: null }
}

export class EmbeddingError extends Error {
  override name = 'EmbeddingError'
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message)
  }
}

/** Every vector is checked before it is stored: right length, finite numbers, not all zero. Returns it L2-normalised. */
export function checkVector(values: unknown, dimensions: number): number[] {
  if (!Array.isArray(values) || values.length !== dimensions) {
    throw new EmbeddingError(`embedding has ${Array.isArray(values) ? values.length : 'no'} dimensions, expected ${dimensions}`, false)
  }
  let norm = 0
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new EmbeddingError('embedding contains a non-finite value', false)
    norm += v * v
  }
  norm = Math.sqrt(norm)
  if (norm === 0) throw new EmbeddingError('embedding is all zeros', false)
  return (values as number[]).map((v) => v / norm)
}

/** pgvector text literal. */
export const toVectorLiteral = (v: number[]) => `[${v.join(',')}]`
