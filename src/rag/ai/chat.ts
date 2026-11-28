import { ApiError as GenAiApiError, GoogleGenAI } from '@google/genai'
import { z } from 'zod'

import { answerProvider, getAiEnv, getCoreEnv } from '../config/env'
import { consumeRateLimit } from '../http/rateLimit'
import { createBedrockChat } from './bedrock'
import { projectDailyCap } from './budget'
import { EmbeddingError } from './embeddings'
import { ProviderUnavailableError } from './registry'

/**
 * Answer generation (section 10). The model is a text function: system rules + a user turn holding the delimited
 * sources and the question; no tools, no network, no ability to act. Output is JSON against a fixed schema and is
 * parsed and validated by the server before anything reaches a caller.
 */

export type ChatRequest = {
  system: string
  user: string
  temperature: number
  maxOutputTokens: number
  jsonSchema: Record<string, unknown>
  signal?: AbortSignal
}

export type ChatResult = { text: string; promptTokens: number; completionTokens: number }

export interface ChatProvider {
  readonly provider: string
  readonly model: string
  generate(req: ChatRequest): Promise<ChatResult>
}

export class ChatError extends EmbeddingError {
  override name = 'ChatError'
}

// --- Gemini --------------------------------------------------------------------------------------------------------

export type GeminiChatOptions = {
  apiKey: string
  model: string
  maxRetries?: number
  baseDelayMs?: number
  /** Test hook: replaces the SDK call. */
  call?: (req: ChatRequest & { model: string }) => Promise<ChatResult>
}

export function createGeminiChat(o: GeminiChatOptions): ChatProvider {
  const client = o.call ? null : new GoogleGenAI({ apiKey: o.apiKey })
  const maxRetries = o.maxRetries ?? 3
  const baseDelay = o.baseDelayMs ?? 1000

  const callApi = async (req: ChatRequest): Promise<ChatResult> => {
    if (o.call) return o.call({ ...req, model: o.model })
    const res = await client!.models.generateContent({
      model: o.model,
      contents: [{ role: 'user', parts: [{ text: req.user }] }],
      config: {
        systemInstruction: req.system,
        temperature: req.temperature,
        maxOutputTokens: req.maxOutputTokens,
        responseMimeType: 'application/json',
        responseJsonSchema: req.jsonSchema,
        abortSignal: req.signal,
      },
    })
    return {
      text: res.text ?? '',
      promptTokens: res.usageMetadata?.promptTokenCount ?? 0,
      completionTokens: (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0),
    }
  }

  return {
    provider: 'gemini',
    model: o.model,
    async generate(req) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await callApi(req)
        } catch (err) {
          const status = err instanceof GenAiApiError ? err.status : (err as { status?: number }).status
          const retryable = status === 429 || status === undefined || status >= 500
          if (!retryable || attempt >= maxRetries) {
            throw new ChatError(status ? `generation provider returned HTTP ${status}` : 'generation provider request failed', retryable, status)
          }
          await new Promise((r) => setTimeout(r, Math.random() * Math.min(20_000, baseDelay * 2 ** attempt)))
        }
      }
    },
  }
}

// --- provider selection --------------------------------------------------------------------------------------------

type Factory = (model: string) => ChatProvider
const overrides = new Map<string, Factory>()

/** Tests register a provider; production never calls this. */
export function registerChatProvider(provider: string, factory: Factory): void {
  if (getCoreEnv().NODE_ENV === 'production') throw new Error('provider overrides are for tests only')
  overrides.set(provider, factory)
}
export function clearChatProviders(): void {
  overrides.clear()
}

const bedrockChats = new Map<string, ChatProvider>()

/** Bedrock model IDs name their vendor (`global.anthropic.…`, `anthropic.…`); Gemini model IDs start with `gemini`. */
export function modelMatchesProvider(provider: string, model: string): boolean {
  if (provider === 'bedrock') return /^([a-z]{2,6}\.)?anthropic\./.test(model)
  if (provider === 'gemini') return model.startsWith('gemini')
  return true
}

/** The chat provider for a client: its admin-set provider/model, else the platform default. */
export function chatProviderFor(aiConfig: { provider?: string; chatModel?: string }): ChatProvider {
  let env
  try {
    env = getAiEnv()
  } catch {
    env = null
  }
  const provider = aiConfig.provider ?? (env ? answerProvider(env) : 'bedrock')
  const defaultModel = provider === 'bedrock' ? (env?.BEDROCK_CHAT_MODEL ?? 'global.anthropic.claude-haiku-5-5') : (env?.GEMINI_CHAT_MODEL ?? 'gemini-3.5-flash')
  // A model saved for another provider (e.g. a Gemini model on a website that now answers with Bedrock) is ignored.
  const model = aiConfig.chatModel && modelMatchesProvider(provider, aiConfig.chatModel) ? aiConfig.chatModel : defaultModel
  const override = overrides.get(provider)
  if (override) return override(model)
  if (provider === 'bedrock') {
    if (getCoreEnv().NODE_ENV === 'test') throw new ProviderUnavailableError('real AI providers are not used in tests')
    if (!env) throw new ProviderUnavailableError('the AI configuration is invalid')
    const key = `${env.AWS_REGION}|${model}`
    let chat = bedrockChats.get(key)
    if (!chat) bedrockChats.set(key, (chat = createBedrockChat({ region: env.AWS_REGION, model })))
    return chat
  }
  if (provider === 'gemini') {
    if (!env?.GEMINI_API_KEY) throw new ProviderUnavailableError('GEMINI_API_KEY is not configured')
    return createGeminiChat({ apiKey: env.GEMINI_API_KEY, model })
  }
  throw new ProviderUnavailableError(`no generation provider "${provider}" is configured`)
}

// --- platform-wide generation budget -------------------------------------------------------------------------------

const chatBudgetEnv = z.object({
  // Bedrock allows Claude Haiku 5.5 10M tokens/min (~2,500 answers); these defaults are a cost guard, not the quota:
  // 3,000 answers/day of ~4k tokens stays near the account's $50/month budget alert. Raise them deliberately.
  AI_CHAT_RPM: z.coerce.number().int().min(1).max(1_000_000).default(120),
  AI_CHAT_RPD: z.coerce.number().int().min(1).max(100_000_000).default(3000),
})

export function chatBudgetFromEnv(env: Record<string, string | undefined> = process.env) {
  const e = chatBudgetEnv.parse(Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('AI_CHAT_') && v)))
  return { requestsPerMinute: e.AI_CHAT_RPM, requestsPerDay: e.AI_CHAT_RPD }
}

/**
 * One client may use at most AI_CHAT_PROJECT_RPD answers a day (default half the platform's daily budget), so a
 * single client, or someone replaying its public publishable key, can't use up every other client's answers.
 */
export async function reserveChatBudget(
  projectId: string,
  budget = chatBudgetFromEnv(),
  env: Record<string, string | undefined> = process.env,
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  const mine = await consumeRateLimit(`project:${projectId}:chat:day`, projectDailyCap(env.AI_CHAT_PROJECT_RPD, Math.ceil(budget.requestsPerDay / 2)), 86_400)
  if (!mine.allowed) return { ok: false, retryAfterSeconds: mine.retryAfterSeconds }
  const minute = await consumeRateLimit('global:chat:requests', budget.requestsPerMinute, 60)
  if (!minute.allowed) return { ok: false, retryAfterSeconds: minute.retryAfterSeconds }
  const day = await consumeRateLimit('global:chat:requests:day', budget.requestsPerDay, 86_400)
  if (!day.allowed) return { ok: false, retryAfterSeconds: day.retryAfterSeconds }
  return { ok: true }
}
