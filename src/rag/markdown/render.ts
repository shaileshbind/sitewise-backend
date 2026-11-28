/**
 * The page format `rag-md/1` (PLAN_V2 §7): GitHub-flavoured Markdown, produced the same way for crawled pages and CMS
 * records, and deterministic (the same input always gives the same bytes, so unchanged pages keep their hash).
 *
 * - Headings `#`…`######`; blocks separated by one blank line.
 * - Lists `-` / `1.`, nested items indented two spaces per level.
 * - Tables with a header row and `| --- |` separator; `|` in cells escaped; at most 300 rows.
 * - Code in fences longer than any backtick run inside; quotes with `>`.
 * - Links `[text](https://…)`, absolute http(s) only. Images, emphasis and scripts are dropped.
 * - Text that would read as Markdown syntax (`#`, `-`, `>`, `1.` at a line start; `[`, `]`, `\`) is escaped.
 *
 * Front matter is not part of a page's text: it is added only when a page is exported (frontMatter.ts).
 */

export const MARKDOWN_FORMAT = 'rag-md/1'
export const MAX_TABLE_ROWS = 300

export type ListItem = { depth: number; marker: string; text: string }

export type Block =
  | { kind: 'heading'; level: number; text: string }
  /** Inline Markdown: already escaped, may contain links. Lines are kept. */
  | { kind: 'para'; text: string }
  | { kind: 'list'; items: ListItem[] }
  /** Plain cell text; the first row is the header. */
  | { kind: 'table'; rows: string[][] }
  | { kind: 'code'; text: string }
  /** Inline Markdown, like a paragraph. */
  | { kind: 'quote'; text: string }

/** Escapes characters that our own syntax uses inside running text. */
export const escapeInline = (s: string) => s.replace(/([\\[\]])/g, '\\$1')

/** A line of text that would otherwise start a heading, list, quote, table, code fence or rule. */
export function escapeLineStart(line: string): string {
  const m = /^(\s*)(#{1,6}(?=\s|$)|[-+*](?=\s)|>|\||`{3,}|~{3,}|\d{1,9}(?=[.)]\s)|(?:-{3,}|_{3,}|\*{3,})\s*$)/.exec(line)
  if (!m) return line
  const [, lead, token] = m
  // Ordered markers: escape the dot ("1\. text"); everything else: a backslash before the token.
  if (/^\d/.test(token!)) return `${lead}${token}\\${line.slice(lead!.length + token!.length)}`
  return `${lead}\\${line.slice(lead!.length)}`
}

/** An absolute http(s) URL in a form that is safe inside `(...)`, or null. */
export function linkTarget(url: string | null | undefined): string | null {
  if (!url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  return u.toString().replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20')
}

export const link = (text: string, url: string) => `[${text}](${url})`

const cell = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/\|/g, '\\|')

function renderTable(rows: string[][]): string {
  const body = rows.slice(0, MAX_TABLE_ROWS).filter((r) => r.some((c) => c.trim()))
  if (body.length === 0) return ''
  const width = Math.max(...body.map((r) => r.length))
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i] ?? '')).join(' | ')} |`
  return [line(body[0]!), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.slice(1).map(line)].join('\n')
}

function renderCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}\n${fence}`
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

export function renderBlock(b: Block): string {
  switch (b.kind) {
    case 'heading':
      return `${'#'.repeat(Math.min(6, Math.max(1, b.level)))} ${b.text.replace(/\s+/g, ' ').trim()}`
    case 'para':
      return lines(b.text).map(escapeLineStart).join('\n')
    case 'quote':
      return lines(b.text)
        .map((l) => `> ${escapeLineStart(l)}`)
        .join('\n')
    case 'list':
      return b.items.map((i) => `${'  '.repeat(Math.min(i.depth, 6))}${i.marker} ${i.text.replace(/\s+/g, ' ').trim()}`).join('\n')
    case 'table':
      return renderTable(b.rows)
    case 'code':
      return renderCode(b.text.replace(/\s+$/, ''))
  }
}

/** Blocks → page Markdown (no trailing newline; exports add one). Empty blocks are dropped. */
export function renderBlocks(blocks: Block[], maxChars = 1_000_000): string {
  const out = blocks.map(renderBlock).filter((s) => s.trim()).join('\n\n')
  return out.length > maxChars ? out.slice(0, maxChars) : out
}
