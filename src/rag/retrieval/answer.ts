import { z } from 'zod'

import { cleanText } from '../crawler/extract'
import type { LabelledSource } from './prompt'

/**
 * Turning the model's JSON into the public answer (section 10, grounding rules and output sanitising).
 *
 * - Citations are built by the server: only ids that were actually given to the model survive, each mapped to the
 *   stored title and URL. Unknown ids (fake citations) and their [cN] markers are removed.
 * - The answer text is plain text: HTML, markdown images and links, and every URL are stripped, so injected content
 *   can't exfiltrate data through rendered markup. URLs reach callers only in the validated citation list.
 * - Anything malformed, unanswerable or uncited becomes the fixed "not enough information" reply (fail closed).
 */

export const NO_ANSWER = "The indexed content doesn't contain enough information to answer this question."

export type Citation = { id: string; pageId: string; title: string | null; url: string; snippet: string; similarity: number | null }
export type FinalAnswer = { answer: string; grounded: boolean; citations: Citation[] }

const modelOutput = z.object({
  answerable: z.boolean(),
  answer: z.string().max(20_000),
  cited_ids: z.array(z.string().max(20)).max(50),
})

/** Plain text only. */
export function sanitiseAnswer(text: string, maxChars: number): string {
  return cleanText(text)
    .replace(/<\/?[a-z][^>]*>/gi, '') // HTML tags
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // markdown images
    .replace(/\[([^\]]*)\]\((?:[^)]*)\)/g, '$1') // markdown links → their text
    .replace(/\b(?:https?|ftp|javascript|data|vbscript|file):\S*/gi, '') // any URL or script/data URI, to the next space
    .replace(/\bwww\.\S+/gi, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}

const snippetOf = (content: string) => {
  const t = content.replace(/\s+/g, ' ').trim()
  return t.length > 240 ? `${t.slice(0, 237)}...` : t
}

export function finaliseAnswer(rawModelText: string, sources: LabelledSource[], o: { maxChars: number; meetsThreshold: boolean }): FinalAnswer {
  let parsed: z.infer<typeof modelOutput>
  try {
    parsed = modelOutput.parse(JSON.parse(rawModelText))
  } catch {
    return { answer: NO_ANSWER, grounded: false, citations: [] }
  }
  if (!parsed.answerable || !o.meetsThreshold) return { answer: NO_ANSWER, grounded: false, citations: [] }

  const byLabel = new Map(sources.map((s) => [s.label, s]))
  // Strip markers for ids that weren't given to the model.
  let text = parsed.answer.replace(/\[\s*(c\d{1,3})\s*\]/gi, (m, id: string) => (byLabel.has(id.toLowerCase()) ? `[${id.toLowerCase()}]` : ''))
  text = sanitiseAnswer(text, o.maxChars)

  const used = new Set<string>()
  for (const m of text.matchAll(/\[(c\d{1,3})\]/g)) used.add(m[1]!)
  for (const id of parsed.cited_ids) if (byLabel.has(id.toLowerCase()) && text.includes(`[${id.toLowerCase()}]`)) used.add(id.toLowerCase())

  const citations = [...used]
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .map((id) => {
      const s = byLabel.get(id)!
      return { id, pageId: s.chunk.documentId, title: s.chunk.title, url: s.chunk.sourceUrl, snippet: snippetOf(s.chunk.content), similarity: s.chunk.similarity }
    })
  if (!text || citations.length === 0) return { answer: NO_ANSWER, grounded: false, citations: [] }
  return { answer: text, grounded: true, citations }
}
