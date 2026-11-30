import { z } from 'zod'

/**
 * Per-client configuration stored as JSON on rag_websites. Administrators set these; clients cannot. Every read from
 * the database goes through the same schemas, so a malformed row is caught instead of trusted.
 */

export const aiConfigSchema = z
  .object({
    provider: z.enum(['bedrock', 'gemini', 'openai', 'groq', 'mistral']).optional(),
    chatModel: z.string().min(1).max(100).optional(),
    temperature: z.number().min(0).max(1).optional(),
    maxAnswerTokens: z.number().int().min(64).max(4096).optional(),
    /** Appended to the platform system prompt; never replaces it. */
    extraInstructions: z.string().max(2000).optional(),
  })
  .strict()

export const indexingConfigSchema = z
  .object({
    maxPages: z.number().int().min(1).max(100_000).optional(),
    maxDepth: z.number().int().min(0).max(50).optional(),
    /** Consecutive misses (404/410/gone) before a tombstoned page's chunks are removed. */
    missThreshold: z.number().int().min(1).max(10).optional(),
    /** Scheduled incremental recrawl every N hours (default 168 = weekly); 0 turns it off. */
    recrawlIntervalHours: z.number().int().min(0).max(8760).optional(),
    textSearchConfig: z.enum(['simple', 'english', 'french', 'german', 'spanish', 'italian', 'portuguese', 'dutch']).optional(),
    /** Pages never crawled or indexed: exact URLs or path prefixes (normalised by setExclusions). */
    excludePatterns: z.array(z.string().max(2048)).max(100).optional(),
    /** Markdown versions kept per page (the live and current ones always stay). Default 10. */
    markdownVersionsKept: z.number().int().min(1).max(50).optional(),
    /** Extra sitemaps to read at the start of each crawl, inside the website's scope (set by setCrawlRules). */
    sitemapUrls: z.array(z.string().max(2048)).max(10).optional(),
    /** Exact subdomains crawled with the site, each covered by a verification (set by setCrawlRules). */
    allowedSubdomains: z.array(z.string().max(253)).max(20).optional(),
    /** JavaScript rendering of crawled pages (ADR-064): static (default), auto (pages with almost no text), always. */
    rendering: z.enum(['static', 'auto', 'always']).optional(),
  })
  .strict()

/**
 * indexing_config keys with their own endpoint, which validates them and has side effects (removing pages, adding
 * verification records). A general settings update keeps them as they are.
 */
export const RULE_KEYS = ['excludePatterns', 'sitemapUrls', 'allowedSubdomains'] as const

export const retrievalConfigSchema = z
  .object({
    similarityThreshold: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(1).max(20).optional(),
    perDocumentLimit: z.number().int().min(1).max(5).optional(),
  })
  .strict()

/** Plain one-line text: no control characters or angle brackets (the widget renders text only anyway). */
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((v) => !/[\u0000-\u001F\u007F<>]/.test(v), 'must be plain text without control characters or < >')

/**
 * The widget's public settings (PLAN_V2 §11), served to browsers by GET /api/v1/config. Strict and fully
 * defaulted, so a stored `{}` reads as the default widget. Every text is rendered as text by the widget.
 */
export const widgetConfigSchema = z
  .object({
    assistantName: plainText(60).min(1).default('Site assistant'),
    welcomeMessage: plainText(300).default('Ask a question about this website.'),
    placeholder: plainText(100).default('Ask a question…'),
    suggestedQuestions: z.array(plainText(150).min(1)).max(6).default([]),
    /** BCP 47 tag for the widget's own labels and the answer language hint, e.g. "en" or "fr-CA". */
    language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/, 'a language tag such as en or fr-CA').default('en'),
    theme: z.enum(['light', 'dark', 'auto']).default('auto'),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour such as #2f5bea').default('#2f5bea'),
    logoUrl: z
      .string()
      .max(2048)
      .url()
      .refine((u) => u.startsWith('https://'), 'must be an https URL')
      .nullable()
      .default(null),
    position: z.enum(['bottom-right', 'bottom-left', 'inline']).default('bottom-right'),
    showSources: z.boolean().default(true),
    feedback: z.boolean().default(true),
    poweredBy: z.boolean().default(true),
  })
  .strict()

export type WidgetConfig = z.infer<typeof widgetConfigSchema>

export type AiConfig = z.infer<typeof aiConfigSchema>
export type IndexingConfig = z.infer<typeof indexingConfigSchema>
export type RetrievalConfig = z.infer<typeof retrievalConfigSchema>

/**
 * Browser origins allowed to use this client's publishable keys: exact `scheme://host[:port]`, no paths, no wildcards.
 * Returns the canonical origin or null.
 */
export function normalizeOrigin(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || url.hostname.includes('*')) return null
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null
  return url.origin
}

export const allowedOriginsSchema = z
  .array(z.string().max(300))
  .max(50)
  .transform((list, ctx) => {
    const out = new Set<string>()
    for (const raw of list) {
      const origin = normalizeOrigin(raw)
      if (!origin) {
        ctx.addIssue({ code: 'custom', message: `not an origin (scheme://host[:port]): ${raw.slice(0, 100)}` })
        return z.NEVER
      }
      out.add(origin)
    }
    return [...out]
  })
