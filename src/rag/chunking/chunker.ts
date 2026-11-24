import { createHash } from 'node:crypto'

/**
 * Document text → retrieval chunks (section 8). Pure and deterministic: the same document always yields the same
 * chunks and hashes, so unchanged chunks reuse their stored vectors.
 *
 * Input is the structured text the crawler and CMS connector produce: blocks separated by blank lines, headings as
 * `#`…`######`, list items as `-`/`1.`, table rows as `a | b`.
 *
 * Defaults (ADR-019): target 350 tokens, hard max 512, overlap 50, min 40. About 300–500 tokens keeps a chunk to one
 * sub-topic, so citations stay precise and the context budget fits several sources, while leaving headroom under
 * the embedding model's input limit after the heading path is prepended.
 */

export type ChunkOptions = { targetTokens: number; maxTokens: number; overlapTokens: number; minTokens: number }
export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { targetTokens: 350, maxTokens: 512, overlapTokens: 50, minTokens: 40 }

export type Chunk = {
  index: number
  content: string
  headingContext: string
  /** Text sent to the embedding model: heading path + content, so a chunk carries its context. */
  embedText: string
  tokenEstimate: number
  contentHash: Buffer
}

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/g

/** Conservative token estimate without a tokenizer: ~3.6 chars per token for Latin text, one per CJK character. */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0
  return Math.ceil((text.length - cjk) / 3.6) + cjk
}

const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const sentences = (text: string) => [...sentenceSegmenter.segment(text)].map((s) => s.segment.trim()).filter(Boolean)

const isTable = (block: string) => block.split('\n').every((l) => l.includes(' | ')) && block.includes('\n')
const isList = (block: string) => block.split('\n').every((l) => /^(-|\d+\.) /.test(l))
const HEADING = /^(#{1,6}) (.+)$/

/** Splits one oversized block into pieces that each fit `max`, keeping structure where it can. */
function splitBlock(block: string, max: number): string[] {
  if (estimateTokens(block) <= max) return [block]
  if (isTable(block)) {
    // Rows in groups, each group repeating the header row so it stays readable on its own.
    const [header, ...rows] = block.split('\n')
    const pieces: string[] = []
    let cur: string[] = []
    for (const row of rows) {
      if (cur.length && estimateTokens([header, ...cur, row].join('\n')) > max) {
        pieces.push([header, ...cur].join('\n'))
        cur = []
      }
      cur.push(row)
    }
    if (cur.length) pieces.push([header, ...cur].join('\n'))
    return pieces.flatMap((p) => (estimateTokens(p) > max ? hardSplit(p, max) : [p]))
  }
  const units = isList(block) ? block.split('\n') : sentences(block)
  const pieces: string[] = []
  let cur = ''
  for (const unit of units.flatMap((u) => (estimateTokens(u) > max ? hardSplit(u, max) : [u]))) {
    const joined = cur ? `${cur}${isList(block) ? '\n' : ' '}${unit}` : unit
    if (cur && estimateTokens(joined) > max) {
      pieces.push(cur)
      cur = unit
    } else cur = joined
  }
  if (cur) pieces.push(cur)
  return pieces
}

/** Last resort for a single run-on sentence or row: split on words. */
function hardSplit(text: string, max: number): string[] {
  const words = text.split(/\s+/)
  const pieces: string[] = []
  let cur = ''
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w
    if (cur && estimateTokens(next) > max) {
      pieces.push(cur)
      cur = w
    } else cur = next
  }
  if (cur) pieces.push(cur)
  // A single "word" longer than max (e.g. a giant token): cut by characters.
  return pieces.flatMap((p) => (estimateTokens(p) > max ? (p.match(new RegExp(`.{1,${Math.floor(max * 3.6)}}`, 'gs')) ?? []) : [p]))
}

/** The tail of a chunk, whole sentences, up to `tokens` — repeated at the start of the next chunk in the same section. */
function overlapTail(text: string, tokens: number): string {
  if (tokens <= 0) return ''
  const parts = sentences(text.replace(/\n/g, ' '))
  const out: string[] = []
  let used = 0
  for (let i = parts.length - 1; i >= 0; i--) {
    const t = estimateTokens(parts[i]!)
    if (used + t > tokens) break
    out.unshift(parts[i]!)
    used += t
  }
  return out.join(' ')
}

export function chunkDocument(doc: { title: string | null; body: string }, options: Partial<ChunkOptions> = {}): Chunk[] {
  const o = { ...DEFAULT_CHUNK_OPTIONS, ...options }
  const headingPath: string[] = []
  type Draft = { parts: string[]; heading: string; section: number }
  const drafts: Draft[] = []
  let section = 0
  let cur: Draft | null = null

  const context = () => [doc.title?.trim(), ...headingPath.filter(Boolean)].filter(Boolean).join(' > ')
  const flush = () => {
    if (cur && cur.parts.length) drafts.push(cur)
    cur = null
  }

  for (const raw of doc.body.split(/\n{2,}/)) {
    const block = raw.trim()
    if (!block) continue
    const h = HEADING.exec(block)
    if (h && !block.includes('\n')) {
      flush()
      const level = h[1]!.length
      headingPath.length = level - 1
      headingPath[level - 1] = h[2]!.trim()
      section++
      continue
    }
    // Oversized blocks are cut at the target size, leaving room for overlap below the hard maximum.
    for (const piece of estimateTokens(block) > o.maxTokens ? splitBlock(block, o.targetTokens) : [block]) {
      if (!cur) cur = { parts: [], heading: context(), section }
      const candidate = [...cur.parts, piece].join('\n\n')
      if (cur.parts.length && estimateTokens(candidate) > o.targetTokens) {
        const previous = cur
        flush()
        // Overlap only within one section: across a heading the context already changes.
        const tail = overlapTail(previous.parts.join(' '), o.overlapTokens)
        const withTail = tail && estimateTokens(`${tail}\n\n${piece}`) <= o.maxTokens ? [tail, piece] : [piece]
        cur = { parts: withTail, heading: context(), section }
      } else {
        cur.parts.push(piece)
      }
    }
  }
  flush()

  // A tiny trailing chunk joins the previous one in the same section when it fits.
  const merged: Draft[] = []
  for (const d of drafts) {
    const prev = merged[merged.length - 1]
    const text = d.parts.join('\n\n')
    if (prev && prev.section === d.section && estimateTokens(text) < o.minTokens && estimateTokens([...prev.parts, text].join('\n\n')) <= o.maxTokens) {
      prev.parts.push(text)
    } else merged.push({ ...d, parts: [text] })
  }

  return merged.map((d, index) => {
    const content = d.parts.join('\n\n').slice(0, 8000)
    const embedText = d.heading ? `${d.heading}\n\n${content}` : content
    return {
      index,
      content,
      headingContext: d.heading,
      embedText,
      tokenEstimate: estimateTokens(embedText),
      contentHash: createHash('sha256').update(embedText, 'utf8').digest(),
    }
  })
}
