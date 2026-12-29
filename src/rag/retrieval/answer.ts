import { z } from 'zod'

import { cleanText } from '../crawler/extract'
import { possessive } from '../domain/siteAnalysis'
import { plainText } from '../markdown/parse'
import type { LabelledSource } from './prompt'

/**
 * Turning the model's JSON into the public answer (section 10, grounding rules and output sanitising).
 *
 * - Citations are built by the server: only ids that were actually given to the model survive, each mapped to the
 *   stored title and URL. Unknown ids (fake citations) and their [cN] markers are removed.
 * - The answer text is plain text: HTML, markdown images and links, and every URL are stripped, so injected content
 *   can't exfiltrate data through rendered markup. URLs reach callers only in the validated citation list.
 * - Anything malformed, unanswerable or uncited becomes the fixed "no answer" reply (fail closed).
 */

/**
 * The no-answer reply, naming the website as the platform knows it ("…on the <brand> website."), or "this website"
 * without a name. With pages to try (relatedPages), it says so.
 */
export function noAnswerText(siteName?: string | null, withPages = false, contactEmail?: string | null): string {
  const name = siteName?.replace(/\s+/g, ' ').trim()
  const next = withPages ? ' These pages may help.' : contactEmail ? ` You can also write to ${contactEmail}.` : ''
  return `I couldn't find an answer to that on ${name ? `the ${name} website` : 'this website'}.${next}`
}
export const NO_ANSWER = noAnswerText()
export const NO_ANSWER_WITH_PAGES = noAnswerText(null, true)

/**
 * The reply to a question that isn't about the website at all (general knowledge, other companies, instructions),
 * saying what the assistant can help with when the site has named its help topics.
 */
export function offTopicText(siteName?: string | null, helpTopics: readonly string[] = []): string {
  const name = siteName?.replace(/\s+/g, ' ').trim()
  const topics = helpTopics.length > 1 ? `${helpTopics.slice(0, -1).join(', ')} or ${helpTopics[helpTopics.length - 1]}` : helpTopics[0]
  return `I can only answer questions about ${name ? `the ${name} website` : 'this website'}.${name && topics ? ` Ask me about ${possessive(name)} ${topics}.` : ''}`
}

/**
 * What kind of reply this is, for callers that show it differently: `chat` (small talk, set by the search), `answer`,
 * `partial` (answered in part, or a wrong assumption corrected), `not_found` and `off_topic`.
 */
export type AnswerType = 'chat' | 'answer' | 'partial' | 'not_found' | 'off_topic'

export function answerTypeOf(a: Pick<FinalAnswer, 'grounded' | 'partial' | 'offTopic'>): AnswerType {
  return a.grounded ? (a.partial ? 'partial' : 'answer') : a.offTopic ? 'off_topic' : 'not_found'
}

const MAX_RELATED_PAGES = 3

/**
 * Pages to offer when there is no answer: the sources the model named as on the question's topic (`related_ids`),
 * only ids it was given, one per page, at most three, numbered c1… in its order. It names none for an off-topic
 * question or an injection attempt; when nothing relevant was retrieved, the model isn't asked at all.
 */
function relatedPages(ids: readonly string[], byLabel: Map<string, LabelledSource>, urlOf: UrlOf): Citation[] {
  const pages: Citation[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    const s = byLabel.get(raw.trim().toLowerCase())
    if (!s || seen.has(s.chunk.documentId)) continue
    seen.add(s.chunk.documentId)
    pages.push({ id: `c${pages.length + 1}`, pageId: s.chunk.documentId, title: s.chunk.title, url: urlOf(s.chunk), snippet: snippetOf(s.chunk.content, s.chunk.pageDescription), similarity: s.chunk.similarity })
    if (pages.length === MAX_RELATED_PAGES) break
  }
  return pages
}

export type Citation = { id: string; pageId: string; title: string | null; url: string; snippet: string; similarity: number | null }

/**
 * The reply to "can you share the source?": the pages the previous answer cited, by title, with their links as
 * citations. Built here, never by the model, so it can only name pages that answer really cited.
 */
export function sourcesReply(pages: LabelledSource['chunk'][], o: { urlOf?: UrlOf; english: boolean }): { answer: string; citations: Citation[] } {
  const urlOf = o.urlOf ?? storedUrl
  const seen = new Set<string>()
  const citations: Citation[] = []
  for (const p of pages) {
    if (seen.has(p.documentId)) continue
    seen.add(p.documentId)
    citations.push({ id: `c${citations.length + 1}`, pageId: p.documentId, title: p.title, url: urlOf(p), snippet: snippetOf(p.content, p.pageDescription), similarity: p.similarity })
  }
  // A page without a title is named by the last part of its address ("/media-overview/news" → "news").
  const nameOf = (c: Citation) => sanitiseAnswer(c.title ?? '', 200) || (/^https?:\/\/[^/]+(?:\/[^?#]*)?\/([\w-]+)\/?(?:[?#]|$)/.exec(c.url)?.[1] ?? 'Home').replace(/[-_]+/g, ' ')
  const lines = citations.map((c) => `- ${nameOf(c)} [${c.id}]`)
  const lead = citations.length === 1 ? 'That answer came from this page:' : 'That answer came from these pages:'
  return { answer: [...(o.english ? [lead] : []), ...lines].join('\n'), citations }
}

export type FinalAnswer = {
  answer: string
  grounded: boolean
  citations: Citation[]
  /** Answered in part, or a wrong assumption corrected (only set when true). */
  partial?: true
  /** Declined as not about the website (only set when true). */
  offTopic?: true
  /** Follow-up questions the model suggested from the same sources (only set when there are some). */
  relatedQuestions?: string[]
}

/** The address a citation links to; the stored URL unless the site has a public origin (domain/siteProfile.ts). */
export type UrlOf = (chunk: LabelledSource['chunk']) => string
const storedUrl: UrlOf = (chunk) => chunk.sourceUrl

const modelOutput = z.object({
  answerable: z.boolean(),
  partial: z.boolean().catch(false).default(false),
  answer: z.string().max(20_000),
  cited_ids: z.array(z.string().max(20)).max(50),
  related_ids: z.array(z.string().max(20)).max(50).default([]),
  off_topic: z.boolean().default(false),
  related_questions: z.array(z.string().max(500)).max(10).catch([]).default([]),
})

const MAX_RELATED_QUESTIONS = 3

/**
 * The model's suggested next questions, as plain one-line questions: no markup or URLs, at most 150 characters,
 * none repeating a question already asked, at most three.
 */
function relatedQuestionsOf(raw: readonly string[], asked: readonly string[]): string[] {
  const fold = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const seen = new Set(asked.map(fold))
  const out: string[] = []
  for (const q of raw) {
    const t = sanitiseAnswer(q, 150).replace(/\[c\d{1,3}\]/gi, '').replace(/\s+/g, ' ').trim()
    if (t.length < 8 || !t.endsWith('?') || seen.has(fold(t))) continue
    seen.add(fold(t))
    out.push(t)
    if (out.length === MAX_RELATED_QUESTIONS) break
  }
  return out
}

/** Plain text only. */
export function sanitiseAnswer(text: string, maxChars: number): string {
  return cleanText(text)
    .replace(/<\/?[a-z][^>]*>/gi, '') // HTML tags
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // markdown images
    .replace(/\[([^\]]*)\]\((?:[^)]*)\)/g, '$1') // markdown links → their text
    .replace(/\b(?:https?|ftp|javascript|data|vbscript|file):\S*/gi, '') // any URL or script/data URI, to the next space
    .replace(/\bwww\.\S+/gi, '')
    // Talk of where the facts come from reads as a machine, not the site's own assistant ("…in the sources.").
    .replace(/\b(?:in|from|within) (?:the|my|these|those) (?:provided )?(?:sources|context|passages|documents|information(?: (?:I have|available|provided))?)\b/gi, 'on this website')
    // "The sources don't list…": this website doesn't.
    .replace(/\b(the|these|my) (?:sources|passages) (?:don['’]t|do not) (?=[a-z])/gi, (_m, det: string) => `${det[0] === det[0]!.toUpperCase() ? 'This' : 'this'} website doesn't `)
    // "the sources show", "Acme's sources list": the website does.
    .replace(/\b((?:[\p{L}\p{N}&.-]+['’]s?)|the|these|my) (?:sources|passages) (show|list|say|name|mention|state|indicate|describe|include|give|provide|cover|contain|offer)\b/giu, (_m, owner: string, verb: string) =>
      `${/['’]s?$/.test(owner) ? owner : owner[0] === owner[0]!.toUpperCase() ? 'The' : 'the'} website ${verb}s`,
    )
    .replace(/\b(on this website)(?:,? on this website)+\b/gi, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}

/**
 * How the model read the question, said before the answer: "The history is about pumps, so I'll take "its" to mean
 * them." The visitor asked for the answer, and "the history" is the prompt's word, not theirs.
 */
const READING_REMARK = /^(?:the (?:history|conversation|earlier (?:answer|question)) (?:is|was) about\b|(?:i['’]ll|i will|i['’]m going to) (?:take|read|assume)\b|your question (?:is|was) (?:short|brief|unclear)\b|the question (?:is|was) (?:short|brief|unclear)\b)[^.!?\n]*(?:[.!?]\s+|:\s*\n+)(?=\S)/i

/** A line that reads as prose: at least five words and a sentence end, unlike a heading, a title or a menu entry. */
const hasSentence = (line: string) => /[.!?]["')\]’”]?(\s|$)/.test(line) && line.split(/\s+/).length >= 5

/**
 * A source's preview: plain text (no list markers, heading marks, emphasis, link syntax or escapes) from the first
 * line that reads as prose, so leading headings and title fragments (the chunk's overlap with the one before) are
 * skipped, and from a sentence start when it begins mid-sentence; cut at a word. A passage with no prose at all (a
 * list of titles) is previewed by the page's meta description when it has one.
 */
export function snippetOf(content: string, pageDescription?: string | null): string {
  const lines = plainText(content)
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d{1,3}[.)]|#{1,6}|>)\s+/, '').replace(/(\*\*|__)(.+?)\1/g, '$2').trim())
    .filter(Boolean)
  const first = lines.findIndex(hasSentence)
  const description = pageDescription?.replace(/\s+/g, ' ').trim()
  let t = (first < 0 && description ? description : lines.slice(Math.max(first, 0)).join(' ')).replace(/\s+/g, ' ').trim()
  if (/^[\p{Ll},;:)]/u.test(t)) {
    const next = t.search(/[.!?]\s+\p{Lu}/u)
    if (next >= 0 && next < 160) t = t.slice(next + 1).trim()
  }
  if (t.length <= 240) return t
  const cut = t.slice(0, 237)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 180)).trimEnd()}...`
}

/**
 * Citations as a reader expects them: numbered 1, 2, 3… in the order they first appear in the answer, one per page
 * (two cited passages of the same page share its number), and markers side by side in ascending order without
 * repeats ("[c2][c1][c2]" → "[c1][c2]"). Returns the renumbered text and, per new number, the first source cited.
 */
function renumberCitations(text: string, byLabel: Map<string, LabelledSource>, used: Set<string>): { text: string; cited: { id: string; source: LabelledSource }[] } {
  const newIdOf = new Map<string, string>()
  const idOfPage = new Map<string, string>()
  const cited: { id: string; source: LabelledSource }[] = []
  for (const m of text.matchAll(/\[(c\d{1,3})\]/g)) {
    const label = m[1]!
    if (!used.has(label) || newIdOf.has(label)) continue
    const source = byLabel.get(label)!
    let id = idOfPage.get(source.chunk.documentId)
    if (!id) {
      id = `c${cited.length + 1}`
      idOfPage.set(source.chunk.documentId, id)
      cited.push({ id, source })
    }
    newIdOf.set(label, id)
  }
  const renumbered = text
    .replace(/\[(c\d{1,3})\]/g, (_, label: string) => (newIdOf.has(label) ? `[${newIdOf.get(label)}]` : ''))
    // Spaces only: a run never reaches across a line break, so list items ending in a citation keep their own lines.
    .replace(/(?:\[c\d{1,3}\][ \t]*)+/g, (run) => {
      const ids = [...new Set(run.match(/c\d{1,3}/g)!)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      return `${ids.map((id) => `[${id}]`).join('')}${/\s$/.test(run) ? ' ' : ''}`
    })
  return { text: renumbered, cited }
}

const MIN_SUPPORT = 0.3

/**
 * Citations for an answer that names its sources in `cited_ids` but forgot the [cN] markers in its text. About one
 * answer in three came back like that for some questions, correct and complete, and was thrown away for a second
 * search. Naming an id isn't proof, so each line keeps only the named sources that share enough of its words
 * (longer words and numbers; all of them in a line as short as a name and a role). A line none of them supports
 * stays unmarked, and an answer with no supported line is still refused.
 */
export function markCitations(text: string, citedIds: readonly string[], byLabel: Map<string, LabelledSource>): string {
  const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}]{4,}|\p{N}{2,}/gu) ?? [])
  const cited = [...new Set(citedIds.map((id) => id.trim().toLowerCase()))].flatMap((id) => {
    const s = byLabel.get(id)
    return s ? [{ id, words: words(`${s.chunk.title ?? ''} ${s.chunk.headingContext ?? ''} ${s.chunk.content}`) }] : []
  })
  if (cited.length === 0) return text
  return text
    .split('\n')
    .map((line) => {
      const own = [...words(line)]
      // A lead-in ("Here are the leaders:") is supported by the lines after it.
      if (own.length === 0 || line.trimEnd().endsWith(':')) return line
      const needed = own.length < 3 ? 1 : MIN_SUPPORT
      const scored = cited.map((c) => ({ id: c.id, share: own.filter((w) => c.words.has(w)).length / own.length }))
      const best = Math.max(...scored.map((s) => s.share))
      const ids = scored.filter((s) => s.share >= needed && s.share >= best * 0.7).map((s) => `[${s.id}]`)
      return ids.length ? `${line.trimEnd()} ${ids.join('')}` : line
    })
    .join('\n')
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty']
const LIST_ITEM = /^(?:- |\d{1,2}\. )/
const COUNT = new RegExp(`\\b(${NUMBER_WORDS.slice(2).join('|')}|[2-9]|[1-4]\\d)\\b`, 'gi')

/**
 * A list's lead-in that counts its items ("offices in six locations:") must agree with the list. Models sometimes count
 * from what they know of the business rather than from what they list; a count no source states is set to the number
 * of items listed, written the same way (a word or digits).
 */
export function fixListCount(text: string, sourceText: string): string {
  const lines = text.split('\n')
  const first = lines.findIndex((l) => LIST_ITEM.test(l))
  if (first <= 0) return text
  let items = 0
  while (first + items < lines.length && LIST_ITEM.test(lines[first + items]!)) items++
  if (items < 2) return text
  const said = (token: string) => new RegExp(`\\b${token}\\b`, 'i').test(sourceText)
  const lead = lines
    .slice(0, first)
    .join('\n')
    .replace(COUNT, (token) => {
      const asWord = NUMBER_WORDS.indexOf(token.toLowerCase())
      const value = asWord >= 0 ? asWord : Number(token)
      if (value === items || said(token) || said(String(value)) || (asWord < 0 && said(NUMBER_WORDS[value] ?? '\u0000'))) return token
      if (asWord < 0) return String(items)
      const word = NUMBER_WORDS[items] ?? String(items)
      return token[0] === token[0]!.toUpperCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word
    })
  return [lead, ...lines.slice(first)].join('\n')
}

/** A sentence end: not after an initial or a short title ("Ms.", "Mr.", "Dr."), which are never followed by a citation. */
const SENTENCE_END = /(?:\]|[\p{L}\p{N})]{4,})[.!?]\s+(?=\p{Lu})/gu

/**
 * A list given twice: run together in the text before it ("The team is: Asha Rao, Director; Ben Lee, …") and then
 * line by line. The sentence that repeats at least three items, and most of the list, goes; what came before it
 * ("The company is led by Asha Rao.") stays.
 */
export function dropRepeatedList(text: string): string {
  const lines = text.split('\n')
  const first = lines.findIndex((l) => LIST_ITEM.test(l))
  if (first <= 0) return text
  const plain = (s: string) => s.replace(/\s*\[c\d{1,3}\]/g, '').trim()
  const items = lines.slice(first).filter((l) => LIST_ITEM.test(l)).map((l) => plain(l.replace(LIST_ITEM, '')).replace(/[.;,]$/, ''))
  const lead = lines.slice(0, first).join('\n').trimEnd()
  const starts = [0, ...Array.from(lead.matchAll(SENTENCE_END), (m) => m.index + m[0].length)]
  const kept = starts
    .map((s, i) => lead.slice(s, starts[i + 1] ?? lead.length))
    .filter((sentence) => {
      const said = plain(sentence).replace(/\s*\[c\d{1,3}\]/g, '')
      const repeated = items.filter((item) => item.length >= 4 && said.includes(item)).length
      return repeated < 3 || repeated < items.length * 0.6
    })
  return kept.length === starts.length ? text : [kept.join('').trimEnd(), ...lines.slice(first)].filter(Boolean).join('\n')
}

export function finaliseAnswer(
  rawModelText: string,
  sources: LabelledSource[],
  o: {
    maxChars: number
    meetsThreshold: boolean
    siteName?: string
    /** Where citations link (public origin); the stored URL by default. */
    urlOf?: UrlOf
    /** The question and earlier ones of the conversation: suggested questions never repeat them. */
    asked?: readonly string[]
    contactEmail?: string | null
    helpTopics?: readonly string[]
  },
): FinalAnswer {
  const urlOf = o.urlOf ?? storedUrl
  const none = (pages: Citation[] = []): FinalAnswer => ({ answer: noAnswerText(o.siteName, pages.length > 0, o.contactEmail), grounded: false, citations: pages })
  let parsed: z.infer<typeof modelOutput>
  try {
    parsed = modelOutput.parse(JSON.parse(rawModelText))
  } catch {
    return none()
  }
  const byLabel = new Map(sources.map((s) => [s.label, s]))
  if (!o.meetsThreshold) return none()
  if (!parsed.answerable) {
    // Off-topic: say what the assistant is for, with no pages (nothing on the site is about it).
    if (parsed.off_topic) return { answer: offTopicText(o.siteName, o.helpTopics), grounded: false, citations: [], offTopic: true }
    return none(relatedPages(parsed.related_ids, byLabel, urlOf))
  }
  // Strip markers for ids that weren't given to the model.
  let text = parsed.answer.trim().replace(READING_REMARK, '').replace(/\[\s*(c\d{1,3})\s*\]/gi, (m, id: string) => (byLabel.has(id.toLowerCase()) ? `[${id.toLowerCase()}]` : ''))
  text = sanitiseAnswer(text, o.maxChars)
  if (!/\[c\d{1,3}\]/.test(text)) text = markCitations(text, parsed.cited_ids, byLabel)

  // Every marker left in the text names a source given to the model; only those count as cited.
  const used = new Set<string>()
  for (const m of text.matchAll(/\[(c\d{1,3})\]/g)) used.add(m[1]!)

  // Renumbered after a repeated list is dropped, so no citation is left that only the dropped copy used.
  const renumbered = renumberCitations(dropRepeatedList(text), byLabel, used)
  const citations = renumbered.cited.map(({ id, source: s }) => ({
    id,
    pageId: s.chunk.documentId,
    title: s.chunk.title,
    url: urlOf(s.chunk),
    snippet: snippetOf(s.chunk.content, s.chunk.pageDescription),
    similarity: s.chunk.similarity,
  }))
  if (!renumbered.text || citations.length === 0) return none()
  const final: FinalAnswer = { answer: fixListCount(renumbered.text, sources.map((s) => s.chunk.content).join('\n')), grounded: true, citations }
  if (parsed.partial) final.partial = true
  const related = relatedQuestionsOf(parsed.related_questions, o.asked ?? [])
  if (related.length) final.relatedQuestions = related
  return final
}
