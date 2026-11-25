import { z } from 'zod'

/**
 * Platform-wide environment, validated once per process. Fails fast with variable NAMES only, never values.
 *
 * Core variables are needed by every process. AI variables are validated separately (getAiEnv) the first time an AI
 * feature runs, so the platform can boot, migrate and manage clients before a provider key is configured.
 */

const base64Key = (minBytes: number) =>
  z
    .string()
    .min(1)
    .refine((v) => Buffer.from(v, 'base64').length >= minBytes, { message: `must be base64 of at least ${minBytes} bytes` })

/** `v<n>:<base64>`; a bare base64 value is version 1. */
const versionedKey = z
  .string()
  .min(1)
  .transform((raw, ctx) => {
    const m = /^v(\d{1,3}):(.+)$/.exec(raw)
    const version = m ? Number(m[1]) : 1
    const key = Buffer.from(m ? m[2]! : raw, 'base64')
    if (key.length !== 32) {
      ctx.addIssue({ code: 'custom', message: 'must be 32 bytes, base64 encoded (optionally prefixed with v<n>:)' })
      return z.NEVER
    }
    return { version, key }
  })

const intFromEnv = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def)

const coreSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url().refine((v) => /^postgres(ql)?:\/\//.test(v), { message: 'must be a postgres:// URL' }),
  PAYLOAD_SECRET: z.string().min(32),
  RAG_MASTER_SECRET: base64Key(32),
  RAG_ENCRYPTION_KEY: versionedKey,
  RAG_ENCRYPTION_KEY_PREVIOUS: versionedKey.optional(),
  /** How many reverse proxies sit in front of the app; used to read the client IP from X-Forwarded-For. */
  RAG_TRUST_PROXY_HOPS: intFromEnv(1, 0, 5),
  /** The backend's public origin (e.g. https://rag-api.example.com). When set, Payload accepts its admin cookie only from it. */
  PUBLIC_SERVER_URL: z.string().url().transform((v) => v.replace(/\/+$/, '')).optional(),
  CRAWLER_USER_AGENT: z.string().min(1).default('RagAiSearchBot/0.1'),
  CRAWLER_MAX_PAGES: intFromEnv(500, 1, 100_000),
  CRAWLER_MAX_DEPTH: intFromEnv(5, 0, 50),
})

const aiSchema = z
  .object({
    AI_PROVIDER: z.enum(['gemini', 'openai', 'groq', 'mistral']).default('gemini'),
    GEMINI_API_KEY: z.string().min(1).optional(),
    GEMINI_CHAT_MODEL: z.string().min(1).default('gemini-3.5-flash'),
    GEMINI_EMBEDDING_MODEL: z.string().min(1).default('gemini-embedding-001'),
    GEMINI_EMBEDDING_DIMENSIONS: intFromEnv(768, 128, 3072),
    OPENAI_API_KEY: z.string().min(1).optional(),
    GROQ_API_KEY: z.string().min(1).optional(),
    MISTRAL_API_KEY: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    const required = { gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', groq: 'GROQ_API_KEY', mistral: 'MISTRAL_API_KEY' } as const
    const name = required[env.AI_PROVIDER]
    if (!env[name]) ctx.addIssue({ code: 'custom', path: [name], message: `is required when AI_PROVIDER=${env.AI_PROVIDER}` })
  })

export type CoreEnv = z.infer<typeof coreSchema>
export type AiEnv = z.infer<typeof aiSchema>

export type EnvSource = Record<string, string | undefined>

export class EnvError extends Error {
  override name = 'EnvError'
}

function parse<T extends z.ZodType>(schema: T, source: EnvSource): z.infer<T> {
  // Empty strings in .env files mean "not set".
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''))
  const result = schema.safeParse(cleaned)
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')
    throw new EnvError(`Invalid environment configuration:\n${problems}`)
  }
  return result.data
}

let core: CoreEnv | undefined
let ai: AiEnv | undefined

export function getCoreEnv(source: EnvSource = process.env): CoreEnv {
  if (source !== process.env) return parse(coreSchema, source)
  return (core ??= parse(coreSchema, source))
}

export function getAiEnv(source: EnvSource = process.env): AiEnv {
  if (source !== process.env) return parse(aiSchema, source)
  return (ai ??= parse(aiSchema, source))
}
