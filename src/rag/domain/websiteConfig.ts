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
