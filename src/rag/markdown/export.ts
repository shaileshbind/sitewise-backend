import { createHash } from 'node:crypto'

/**
 * Exporting pages as `.md` files (PLAN_V2 §7): YAML front matter added on export only (never stored or hashed, so
 * timestamps can't create versions), and safe, deterministic file names for downloads and zip archives.
 */

export type PageMeta = {
  clientId: string
  websiteId: string
  pageId: string
  url: string
  title: string | null
  language: string | null
  version: number
  contentHash: Buffer
  format: string
  lastCrawledAt: string | null
  source: string
}

// JSON strings are valid YAML 1.2 scalars, so titles with colons, quotes or newlines can't break the header.
const scalar = (v: string | number | null) => (v === null ? 'null' : typeof v === 'number' ? String(v) : JSON.stringify(v))

/** The page as a standalone Markdown file: front matter, the title as `# H1` unless the page starts with one, the text. */
export function withFrontMatter(meta: PageMeta, markdown: string): string {
  const header = [
    '---',
    `client_id: ${scalar(meta.clientId)}`,
    `website_id: ${scalar(meta.websiteId)}`,
    `page_id: ${scalar(meta.pageId)}`,
    `url: ${scalar(meta.url)}`,
    `title: ${scalar(meta.title)}`,
    `language: ${scalar(meta.language)}`,
    `version: ${scalar(meta.version)}`,
    `content_hash: ${scalar(`sha256:${meta.contentHash.toString('hex')}`)}`,
    `format: ${scalar(meta.format)}`,
    `last_crawled_at: ${scalar(meta.lastCrawledAt)}`,
    `source: ${scalar(meta.source)}`,
    '---',
  ].join('\n')
  const title = meta.title && !/^# /.test(markdown) ? `# ${meta.title.replace(/\s+/g, ' ').trim()}\n\n` : ''
  return `${header}\n\n${title}${markdown.replace(/\s+$/, '')}\n`
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function segment(raw: string): string {
  let s = raw
  try {
    s = decodeURIComponent(raw)
  } catch {
    // keep the raw segment
  }
  s = s
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100)
  if (!s) return '_'
  return RESERVED.test(s.split('.')[0]!) ? `_${s}` : s
}

/**
 * A page URL → a relative `.md` path: `/` → `index.md`, `/about/` → `about.md`, `/blog/a-b` → `blog/a-b.md`, a query
 * string → a `__q-<8 hex>` suffix. Only `[A-Za-z0-9._-]` survive in names; no `..`, no absolute paths, no Windows
 * device names. With `withHost`, the host is the first folder (for websites that span subdomains).
 */
export function markdownPath(url: string, opts: { withHost?: boolean } = {}): string {
  const u = new URL(url)
  const parts = u.pathname
    .split('/')
    .filter(Boolean)
    .map(segment)
  if (parts.length === 0) parts.push('index')
  let last = parts.pop()!.replace(/\.(html?|php|aspx?)$/i, '')
  if (!last || last === '_') last = 'index'
  if (u.search) last += `__q-${createHash('sha256').update(u.search).digest('hex').slice(0, 8)}`
  const path = [...parts, `${last}.md`].join('/')
  return opts.withHost ? `${segment(u.hostname)}/${path}` : path
}

/** File names for a set of pages: collisions (two URLs mapping to one name) get `--<pageId>` before `.md`. */
export function uniqueMarkdownPaths(pages: { pageId: string; url: string }[], opts: { withHost?: boolean } = {}): Map<string, string> {
  const byPath = new Map<string, string[]>()
  for (const p of pages) {
    const path = markdownPath(p.url, opts)
    byPath.set(path, [...(byPath.get(path) ?? []), p.pageId])
  }
  const out = new Map<string, string>()
  for (const [path, ids] of byPath) {
    for (const id of ids) out.set(id, ids.length === 1 ? path : path.replace(/\.md$/, `--${id}.md`))
  }
  return out
}
