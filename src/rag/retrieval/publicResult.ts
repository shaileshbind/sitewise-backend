import type { SearchResult, SearchUsage } from './search'

/**
 * The client-facing search response (PLAN_V2 §11). Sources are the server-built citations: only pages that were
 * given to the model and actually cited, with their stored title and URL. `insufficientContext: true` comes with the
 * fixed "not enough information" answer and no sources.
 */

export type PublicSource = { id: string; pageId: string; title: string | null; url: string; snippet: string; similarity: number | null }

export type PublicSearchResult = {
  requestId: string
  answer: string
  insufficientContext: boolean
  sources: PublicSource[]
  usage: SearchUsage
}

export function publicResult(requestId: string, r: SearchResult): PublicSearchResult {
  return {
    requestId,
    answer: r.answer,
    insufficientContext: !r.grounded,
    sources: r.citations.map((c) => ({ id: c.id, pageId: c.pageId, title: c.title, url: c.url, snippet: c.snippet, similarity: c.similarity })),
    usage: r.usage,
  }
}
