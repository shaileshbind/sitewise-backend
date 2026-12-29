import type { ConversationRef } from '../conversation/state'
import type { AnswerType } from './answer'
import type { SearchResult, SearchUsage } from './search'

/**
 * The client-facing search response (PLAN_V2 §11). Sources are the server-built citations: only pages that were
 * given to the model and actually cited, with their stored title and URL, numbered c1… in order of first appearance,
 * one per page. `insufficientContext: true` comes with the fixed "no answer" reply and, when some pages share the
 * question's distinctive words, up to three of them as sources to try ("These pages may help."). Small talk ("hi",
 * "thanks") gets a fixed friendly reply with no sources and `insufficientContext: false`. `conversation.token` is sent
 * with a follow-up question.
 */

export type PublicSource = { id: string; pageId: string; title: string | null; url: string; snippet: string; similarity: number | null }

export type PublicSearchResult = {
  requestId: string
  answer: string
  insufficientContext: boolean
  /** chat | answer | partial | not_found | off_topic: show a "no answer found" card only for not_found. */
  answerType: AnswerType
  sources: PublicSource[]
  /** Up to three follow-up questions answerable from the same pages; empty for small talk and no answer. */
  relatedQuestions: string[]
  usage: SearchUsage
  conversation: ConversationRef
}

export function publicResult(requestId: string, r: SearchResult): PublicSearchResult {
  return {
    requestId,
    answer: r.answer,
    insufficientContext: !r.grounded && !r.smallTalk,
    answerType: r.answerType,
    sources: r.citations.map((c) => ({ id: c.id, pageId: c.pageId, title: c.title, url: c.url, snippet: c.snippet, similarity: c.similarity })),
    relatedQuestions: r.relatedQuestions,
    usage: r.usage,
    conversation: r.conversation,
  }
}
