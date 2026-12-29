import AnthropicBedrock from '@anthropic-ai/bedrock-sdk'
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'

import type { Message, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages'

import { log } from '../logging/logger'
import type { ChatProvider, ChatRequest, ChatResult } from './chat'
import { ChatError } from './chat'
import { checkVector, EmbeddingError, type EmbeddingInput, type EmbeddingProvider } from './embeddings'

/**
 * AWS Bedrock (ADR-055): Cohere Embed v4 for embeddings and Claude for answers, both on the bedrock-runtime endpoint
 * (InvokeModel; not Mantle). The models are reached through global cross-region inference profiles (`global.*`), so
 * a request from ap-south-1 may be processed in another AWS region (docs/rag/PRIVACY.md).
 *
 * Credentials come from the AWS default provider chain: the instance's IAM role on servers, AWS_ACCESS_KEY_ID /
 * AWS_SECRET_ACCESS_KEY from a git-ignored .env.local on a developer machine. No key is read, stored or logged here.
 * The IAM policy needs only bedrock:InvokeModel (and InvokeModelWithResponseStream) on the configured models.
 */

/**
 * Time limits for one embedding call. Without one, a stalled call held a visitor's search for 25 seconds. A question
 * normally takes about 0.8 s and at most 1.8 s (70 calls measured), so the first try is given up after 2 s; each next
 * try waits longer, in case the provider is slow rather than stuck. Someone is waiting, so there are only three.
 * Indexing runs in the background and keeps its long, patient retries.
 */
const QUERY_TIMEOUTS_MS = [2_000, 3_000, 5_000]
const QUERY_BASE_DELAY_MS = 300
const DOCUMENT_TIMEOUT_MS = 60_000

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new EmbeddingError('aborted', false))
    })
  })

/** HTTP status of an AWS SDK or Anthropic SDK error, when it has one. */
function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; $metadata?: { httpStatusCode?: number } }
  return e.status ?? e.$metadata?.httpStatusCode
}

// Throttling and transient AWS errors that carry no useful status.
const RETRYABLE_AWS = new Set(['ThrottlingException', 'ServiceUnavailableException', 'InternalServerException', 'ModelNotReadyException', 'ModelTimeoutException'])

// --- Cohere Embed v4 ------------------------------------------------------------------------------------------------

export type CohereInputType = 'search_document' | 'search_query'

export type BedrockEmbedderOptions = {
  region: string
  model: string
  dimensions: number
  maxRetries?: number
  baseDelayMs?: number
  /** Time limit of each try for a visitor's question; as many tries as limits. */
  queryTimeoutsMs?: number[]
  /** Test hook: replaces the SDK call; may also return the input tokens Bedrock reported. */
  embed?: (args: { texts: string[]; inputType: CohereInputType; signal?: AbortSignal }) => Promise<unknown[] | { embeddings: unknown[]; inputTokens: number | null }>
}

/** Bedrock reports the input tokens it billed in this response header (Cohere's body doesn't). */
export const INPUT_TOKENS_HEADER = 'x-amzn-bedrock-input-token-count'

/** Bedrock's count of the input tokens it billed for a call, from the response header; null when absent or odd. */
export function reportedInputTokens(headers: Record<string, string | undefined> | undefined): number | null {
  const v = headers?.[INPUT_TOKENS_HEADER]
  return v && /^\d{1,9}$/.test(v) ? Number(v) : null
}

/** Cohere returns `{ embeddings: { float: [...] } }` when embedding types are requested, `{ embeddings: [...] }` otherwise. */
export function parseCohereEmbeddings(body: unknown): unknown[] {
  const e = (body as { embeddings?: unknown } | null)?.embeddings
  if (Array.isArray(e)) return e
  const float = (e as { float?: unknown } | undefined)?.float
  if (Array.isArray(float)) return float
  throw new EmbeddingError('embedding response has no embeddings', false)
}

export function createBedrockEmbedder(o: BedrockEmbedderOptions): EmbeddingProvider {
  // The SDK's own retries are off: this loop retries with jitter and keeps the platform budget in charge.
  const client = o.embed ? null : new BedrockRuntimeClient({ region: o.region, maxAttempts: 1 })
  const maxRetries = o.maxRetries ?? 6
  const baseDelay = o.baseDelayMs ?? 1000

  const callApi = async (texts: string[], inputType: CohereInputType, signal?: AbortSignal): Promise<{ embeddings: unknown[]; inputTokens: number | null }> => {
    if (o.embed) {
      const r = await o.embed({ texts, inputType, signal })
      return Array.isArray(r) ? { embeddings: r, inputTokens: null } : r
    }
    const command = new InvokeModelCommand({
      modelId: o.model,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({ input_type: inputType, texts, embedding_types: ['float'], output_dimension: o.dimensions }),
    })
    // Read this call's token header (per command, so concurrent calls can't mix their counts).
    let inputTokens: number | null = null
    command.middlewareStack.add(
      (next) => async (args) => {
        const out = await next(args)
        inputTokens = reportedInputTokens((out.response as { headers?: Record<string, string | undefined> }).headers)
        return out
      },
      { step: 'deserialize', name: 'ragInputTokenCount' },
    )
    const res = await client!.send(command, { abortSignal: signal })
    return { embeddings: parseCohereEmbeddings(JSON.parse(new TextDecoder().decode(res.body))), inputTokens }
  }

  async function embed(texts: string[], inputType: CohereInputType, signal?: AbortSignal): Promise<{ vectors: number[][]; inputTokens: number | null }> {
    const query = inputType === 'search_query'
    const queryTimeouts = o.queryTimeoutsMs ?? QUERY_TIMEOUTS_MS
    const retries = query ? Math.min(queryTimeouts.length - 1, maxRetries) : maxRetries
    const delay = query ? Math.min(QUERY_BASE_DELAY_MS, baseDelay) : baseDelay
    for (let attempt = 0; ; attempt++) {
      const timeoutMs = query ? queryTimeouts[Math.min(attempt, queryTimeouts.length - 1)]! : DOCUMENT_TIMEOUT_MS
      const deadline = AbortSignal.timeout(timeoutMs)
      try {
        const { embeddings: values, inputTokens } = await callApi(texts, inputType, signal ? AbortSignal.any([signal, deadline]) : deadline)
        if (values.length !== texts.length) throw new EmbeddingError(`expected ${texts.length} embeddings, got ${values.length}`, false)
        return { vectors: values.map((v) => checkVector(v, o.dimensions)), inputTokens }
      } catch (err) {
        if (signal?.aborted) throw new EmbeddingError('aborted', false)
        const status = statusOf(err)
        const timedOut = deadline.aborted
        const retryable =
          timedOut || (err instanceof EmbeddingError ? err.retryable : RETRYABLE_AWS.has((err as { name?: string }).name ?? '') || status === 429 || status === undefined || status >= 500)
        // AWS messages can name the account, role or model ARN; keep only the status and error name.
        const name = timedOut ? 'timed out' : (err as { name?: string }).name
        // A slow search is explained by these lines: which kind of call, what went wrong, and which try it was.
        log.warn('embedding call failed', { inputType, attempt: attempt + 1, status: status ?? null, reason: name ?? null, willRetry: retryable && attempt < retries })
        if (!retryable || attempt >= retries) {
          if (timedOut) throw new EmbeddingError(`embedding provider did not answer in ${timeoutMs} ms`, true)
          if (err instanceof EmbeddingError) throw err
          throw new EmbeddingError(status ? `embedding provider returned HTTP ${status}${name ? ` (${name})` : ''}` : 'embedding provider request failed', retryable, status)
        }
        await sleep(Math.random() * Math.min(60_000, delay * 2 ** attempt), signal)
      }
    }
  }

  return {
    provider: 'bedrock',
    model: o.model,
    dimensions: o.dimensions,
    modelVersion: `${o.model}@${o.dimensions}`,
    // Cohere accepts up to 96 texts per call; the platform budget (AI_EMBED_TPM) keeps the total under the account's
    // 300k tokens/min, so a re-embed of a few thousand chunks spreads over a few minutes.
    maxBatch: 96,
    maxBatchTokens: 40_000,
    embedDocuments: async (inputs: EmbeddingInput[], signal?: AbortSignal) => (await embed(inputs.map((i) => i.text), 'search_document', signal)).vectors,
    embedQuery: async (text: string, signal?: AbortSignal) => (await embed([text], 'search_query', signal)).vectors[0]!,
    embedDocumentsReported: (inputs: EmbeddingInput[], signal?: AbortSignal) => embed(inputs.map((i) => i.text), 'search_document', signal),
    embedQueryReported: async (text: string, signal?: AbortSignal) => {
      const r = await embed([text], 'search_query', signal)
      return { vector: r.vectors[0]!, inputTokens: r.inputTokens }
    },
  }
}

// --- Claude (Anthropic Messages API on bedrock-runtime) -------------------------------------------------------------

export type BedrockChatOptions = {
  region: string
  model: string
  maxRetries?: number
  /** Test hook: replaces the SDK's messages.create. */
  create?: (params: MessageCreateParamsNonStreaming) => Promise<Pick<Message, 'content' | 'stop_reason' | 'usage'>>
}

/** Structured outputs need a closed object schema. */
function strictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return schema.type === 'object' && !('additionalProperties' in schema) ? { ...schema, additionalProperties: false } : schema
}

export function createBedrockChat(o: BedrockChatOptions): ChatProvider {
  // The SDK retries 408/409/429/5xx and connection errors with backoff.
  const client = o.create ? null : new AnthropicBedrock({ awsRegion: o.region, maxRetries: o.maxRetries ?? 3, timeout: 60_000 })

  const callApi = async (req: ChatRequest): Promise<ChatResult> => {
    // Claude Haiku 5.5 rejects non-default sampling values, so req.temperature is not sent. Low effort keeps answers
    // quick: the task is to restate the given sources, not to reason at length.
    const params: MessageCreateParamsNonStreaming = {
      model: o.model,
      max_tokens: req.maxOutputTokens,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: strictSchema(req.jsonSchema) } },
    }
    const res = o.create ? await o.create(params) : await client!.messages.create(params, { signal: req.signal, ...(req.timeoutMs ? { timeout: req.timeoutMs } : {}) })
    const spent = { promptTokens: res.usage.input_tokens, completionTokens: res.usage.output_tokens }
    // Both are billed, so the tokens travel with the error and are still recorded and metered.
    if (res.stop_reason === 'refusal') throw Object.assign(new ChatError('generation provider declined the request', false), { usage: spent })
    if (res.stop_reason === 'max_tokens') throw Object.assign(new ChatError('generation provider ran out of output tokens', false), { usage: spent })
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    return { text, ...spent }
  }

  return {
    provider: 'bedrock',
    model: o.model,
    async generate(req) {
      try {
        return await callApi(req)
      } catch (err) {
        if (err instanceof ChatError) throw err
        const status = statusOf(err)
        const retryable = status === 429 || status === undefined || status >= 500
        // The SDK has used up its retries by now. A caller that went away isn't a failure.
        if (!req.signal?.aborted) log.warn('answer model call failed', { status: status ?? null, reason: (err as { name?: string }).name ?? null })
        throw new ChatError(status ? `generation provider returned HTTP ${status}` : 'generation provider request failed', retryable, status)
      }
    },
  }
}
