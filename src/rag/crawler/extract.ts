import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'

import { escapeInline, link, linkTarget, MAX_TABLE_ROWS, renderBlocks, type Block, type ListItem } from '../markdown/render'
import { isPlaceholderSlug, isPlaceholderTitle, missingFacetLines, pageDataOf, readFacets, readStructuredData, readVisibleDate, restoreCounters, revealCloudflareEmails, type Facet, type StructuredData } from './pageFacts'
import { normalizeCrawlUrl } from './urls'

/**
 * HTML → clean Markdown (`rag-md/1`, see markdown/render.ts) plus metadata (section 6, step 6). No script ever runs:
 * linkedom only builds a DOM.
 *
 * Hidden content is removed BEFORE main-content extraction, because text a visitor can't see is a classic
 * prompt-injection carrier: elements marked hidden/aria-hidden, inline styles that hide or shrink text off-screen,
 * <template>/<noscript>, comments, and invisible Unicode (zero-width, bidi controls, tag characters). Text hidden
 * by an external stylesheet can't be detected without rendering; that residual risk is handled at generation time.
 */

export type ExtractedPage = {
  title: string | null
  language: string | null
  canonical: string | null
  noindex: boolean
  nofollow: boolean
  text: string
  links: string[]
  meta: {
    description: string | null
    siteName: string | null
    author: string | null
    publishedAt: string | null
    modifiedAt: string | null
    ogType: string | null
    ogImage: string | null
  }
  /** Label/value panels of the main content ("Industry: FMCG"), see pageFacts.ts. */
  facets: Facet[]
  /** Types and dates from the page's JSON-LD; metadata only, never text. */
  structured: StructuredData
  /** The date an article shows under its title ("18th Dec, 2026"), as YYYY-MM-DD; null when it shows none or several. */
  visibleDate: string | null
  /** A CMS test entry ("Dummyyy", "test-article"): never indexed, like noindex. */
  placeholder: boolean
}

/**
 * Bumped whenever extraction changes what text a page gives. A stored page read by an older version is fetched again
 * in full on the next crawl (no conditional request, no sitemap shortcut), so an improvement reaches every page
 * without a manual full crawl.
 */
export const EXTRACTOR_VERSION = 5

export const MAX_BODY_CHARS = 1_000_000
const MAX_LINKS = 2_000

const REMOVE_TAGS = 'script, style, noscript, template, iframe, frame, frameset, object, embed, applet, svg, canvas, math, form, input, select, textarea, dialog, link, meta, base'
/** What makes a <button> a content card rather than a control (see keepContentButtons). */
const BUTTON_CONTENT = 'p, h1, h2, h3, h4, h5, h6, ul, ol, table, blockquote'
const BUTTON_CONTENT_CHARS = 60
const REMOVE_HIDDEN = '[hidden], [aria-hidden="true"], [inert]'
const CONSENT_RE = /(^|[\s_-])(cookie|cookies|consent|gdpr|ccpa)([\s_-]|$)/i
const HIDDEN_STYLE_RE =
  /display\s*:\s*none|visibility\s*:\s*(hidden|collapse)|opacity\s*:\s*0*(\.0+)?\s*(;|$|!)|font-size\s*:\s*0+(\.0+)?\s*(px|em|rem|pt|%)?\s*(;|$|!)|(?:^|;)\s*(?:max-)?(?:height|width)\s*:\s*0+(px)?\s*(;|$|!)|clip\s*:\s*rect\(\s*0|clip-path\s*:\s*inset\(\s*50%|(?:left|top|text-indent)\s*:\s*-\d{4,}(px)?|color\s*:\s*transparent/i
// Zero-width and joiners, bidi embedding/override/isolate controls, BOM, soft hyphen, and Unicode tag characters.
const INVISIBLE_RE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/gu

export function cleanText(s: string): string {
  return s
    .normalize('NFC')
    .replace(INVISIBLE_RE, '')
    .replace(/[\t\f\v  -   　]+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
}

type DomNode = {
  nodeType: number
  childNodes: ArrayLike<DomNode>
  textContent: string | null
  parentNode: DomNode | null
  remove?: () => void
}
type DomElement = DomNode & {
  tagName: string
  getAttribute: (name: string) => string | null
  querySelectorAll: (sel: string) => ArrayLike<DomElement>
  remove: () => void
}

function removeComments(node: DomNode): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 8) child.remove?.()
    else if (child.nodeType === 1) removeComments(child)
  }
}

type MovableNode = DomNode & { firstChild: MovableNode | null; insertBefore: (n: MovableNode, ref: MovableNode | null) => void }

/**
 * A <button> is usually a control ("Menu", "Close", "Submit"), which is removed. But a whole card can be a button,
 * e.g. a team member's photo, name and role that open their bio. A button holding paragraphs, headings, lists or a
 * sentence of text is replaced by its content, which visitors see like any other text.
 */
function keepContentButtons(root: DomElement): void {
  for (const button of Array.from(root.querySelectorAll('button'))) {
    const text = (button.textContent ?? '').replace(/\s+/g, ' ').trim()
    const content = button.querySelectorAll(BUTTON_CONTENT).length > 0 || text.length >= BUTTON_CONTENT_CHARS
    const parent = button.parentNode as MovableNode | null
    if (content && parent) {
      const self = button as unknown as MovableNode
      while (self.firstChild) parent.insertBefore(self.firstChild, self)
    }
    button.remove()
  }
}

const OPACITY_ZERO_RE = /opacity\s*:\s*0*(\.0+)?\s*(!important)?\s*(;|$)/gi
const MOTION_RE = /(?:^|;)\s*(?:transform|transition|animation|will-change)\s*:\s*(?!none\b)/i

/**
 * Whether an inline style hides its text. Scroll-in animations are the exception: Framer Motion and similar libraries
 * render an element's first frame, `opacity:0; transform:translateY(40px)`, and fade it in when it scrolls into view.
 * Visitors see that text, often most of the page. So opacity 0 with a movement or transition doesn't count as hidden;
 * any other way of hiding still does (display, visibility, size, clipping, off-screen, transparent text).
 */
export function hidesText(style: string): boolean {
  if (!HIDDEN_STYLE_RE.test(style)) return false
  if (!MOTION_RE.test(style)) return true
  return HIDDEN_STYLE_RE.test(style.replace(OPACITY_ZERO_RE, ''))
}

function stripHidden(root: DomElement): void {
  removeComments(root)
  for (const el of Array.from(root.querySelectorAll(REMOVE_TAGS))) el.remove()
  keepContentButtons(root)
  for (const el of Array.from(root.querySelectorAll(REMOVE_HIDDEN))) el.remove()
  for (const el of Array.from(root.querySelectorAll('[style]'))) {
    if (hidesText(el.getAttribute('style') ?? '')) el.remove()
  }
  for (const el of Array.from(root.querySelectorAll('[id], [class]'))) {
    if (CONSENT_RE.test(`${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`)) el.remove()
  }
}

/** Layout that puts space around an element without any space in the HTML: utility classes and inline styles. */
const APART_CLASS_RE = /(?:^|\s)(?:[a-z0-9-]+:)*(?:inline-block|inline-flex|block|absolute|m[xlrse]?-(?!0(?:\s|$))[^\s]+)(?=\s|$)/
const APART_STYLE_RE = /(?:^|;)\s*(?:margin(?:-(?:left|right|inline)[a-z-]*)?\s*:\s*(?!0(?:px)?\s*(?:;|$))|display\s*:\s*(?:inline-)?(?:block|flex|grid)|position\s*:\s*absolute)/i
const LAYERED_RE = /(?:^|\s)(?:[a-z0-9-]+:)*absolute(?=\s|$)/
const LAYERED_STYLE_RE = /(?:^|;)\s*position\s*:\s*absolute/i
const ROW_CLASS_RE = /(?:^|\s)(?:[a-z0-9-]+:)*(?:inline-flex|flex|inline-grid|grid)(?=\s|$)/
const ROW_STYLE_RE = /(?:^|;)\s*display\s*:\s*(?:inline-)?(?:flex|grid)/i
const classOf = (el: DomElement) => el.getAttribute('class') ?? ''
const styleOf = (el: DomElement) => el.getAttribute('style') ?? ''
const standsApart = (el: DomElement) => APART_CLASS_RE.test(classOf(el)) || APART_STYLE_RE.test(styleOf(el))

/**
 * Text that visitors see apart, but whose HTML has no space between: words animated in one by one (each in its own
 * <span> with a margin), or a card's label, source and date side by side in a flex row. Read as they are, they run
 * together ("acultureofinnovation", "Business18th Dec"). A space goes between two neighbouring inline elements when
 * their layout keeps them apart; plain inline markup (`<b>Hel</b>lo`) and letters animated one by one stay joined.
 *
 * The same animations often stack a faint copy of each word behind it; visitors see one word, so the copy goes.
 */
function spaceApart(root: DomElement, doc: { createTextNode: (s: string) => unknown }): void {
  for (const parent of [root, ...Array.from(root.querySelectorAll('*'))]) {
    const kids = Array.from(parent.childNodes)
    if (kids.length < 2) continue
    const row = ROW_CLASS_RE.test(classOf(parent)) || ROW_STYLE_RE.test(styleOf(parent))
    for (let i = 1; i < kids.length; i++) {
      if (kids[i - 1]!.nodeType !== 1 || kids[i]!.nodeType !== 1) continue
      const a = kids[i - 1] as DomElement
      const b = kids[i] as DomElement
      if (BLOCK_TAGS.has(a.tagName.toLowerCase()) || BLOCK_TAGS.has(b.tagName.toLowerCase())) continue
      const layered = [a, b].find((el) => LAYERED_RE.test(classOf(el)) || LAYERED_STYLE_RE.test(styleOf(el)))
      if (layered && plainText(a) && plainText(a) === plainText(b)) {
        layered.remove()
        continue
      }
      if (!row && !standsApart(a) && !standsApart(b)) continue
      const before = a.textContent ?? ''
      const after = b.textContent ?? ''
      if (!/[\p{L}\p{N},.;:!?)]$/u.test(before) || !/^[\p{L}\p{N}(]/u.test(after)) continue
      if ([...before].length === 1 && [...after].length === 1) continue
      ;(parent as unknown as MovableNode).insertBefore(doc.createTextNode(' ') as MovableNode, b as unknown as MovableNode)
    }
  }
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'body', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'header', 'hr', 'main', 'nav', 'p', 'section', 'summary', 'caption',
])

/** Plain inline text of a subtree, escaped for Markdown (headings, table cells use it unescaped). */
const plainText = (n: DomNode) => cleanText(n.textContent ?? '').replace(/\s+/g, ' ').trim()

/**
 * Inline Markdown of a subtree: escaped text, line breaks, and links to absolute http(s) URLs (relative ones are
 * resolved against `base`). Nested lists are left to the list walker.
 */
function inlineMarkdown(node: DomNode, base: string | null, opts: { skipLists?: boolean } = {}): string {
  if (node.nodeType === 3) return escapeInline(node.textContent ?? '')
  if (node.nodeType !== 1) return ''
  const el = node as DomElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'br') return '\n'
  if (opts.skipLists && (tag === 'ul' || tag === 'ol')) return ''
  const inner = Array.from(el.childNodes, (c) => inlineMarkdown(c, base, opts)).join('')
  if (tag === 'a') {
    const href = el.getAttribute('href') ?? ''
    const target = linkTarget(base ? normalizeCrawlUrl(href, base) : normalizeCrawlUrl(href))
    const text = inner.replace(/\s+/g, ' ').trim()
    return target && text && !text.includes('](') ? link(text, target) : inner
  }
  return BLOCK_TAGS.has(tag) || tag === 'li' ? `\n${inner}\n` : inner
}

const oneLine = (s: string) => cleanText(s).replace(/\s+/g, ' ').trim()

/** Items of a list and of the lists nested in its items, with their depth and marker. */
function listItems(list: DomElement, base: string | null, depth: number, out: ListItem[]): void {
  const ordered = list.tagName.toLowerCase() === 'ol'
  let n = 0
  for (const child of Array.from(list.childNodes)) {
    if (child.nodeType !== 1 || (child as DomElement).tagName.toLowerCase() !== 'li') continue
    const li = child as DomElement
    const text = oneLine(inlineMarkdown(li, base, { skipLists: true }))
    if (text) out.push({ depth, marker: ordered ? `${++n}.` : '-', text })
    const nested = (node: DomNode) => {
      for (const c of Array.from(node.childNodes)) {
        if (c.nodeType !== 1) continue
        const t = (c as DomElement).tagName.toLowerCase()
        if (t === 'ul' || t === 'ol') listItems(c as DomElement, base, depth + 1, out)
        else nested(c)
      }
    }
    nested(li)
  }
}

/** Prose rather than a title: two sentences, or one long sentence ending in a full stop. */
const isSentence = (t: string) => {
  const words = t.split(/\s+/).length
  return (/[.!?]["')\]’”]?$/.test(t) && words >= 12) || /[.!?]\s+\p{Lu}/u.test(t) || words >= 30
}

/** What makes a link a card (a news item: label, date, title) rather than words in a sentence. */
const CARD_CONTENT = 'div, p, h1, h2, h3, h4, h5, h6, ul, ol, figure, article, section'

/** Walks rendered-order DOM into Markdown blocks (see markdown/render.ts for the format). */
function toBlocks(root: DomNode, base: string | null): Block[] {
  const blocks: Block[] = []
  let inline = ''
  const flush = () => {
    const t = cleanText(inline).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
    if (t) blocks.push({ kind: 'para', text: t })
    inline = ''
  }
  const walk = (node: DomNode) => {
    if (node.nodeType === 3) {
      inline += escapeInline(node.textContent ?? '')
      return
    }
    if (node.nodeType !== 1) return
    const el = node as DomElement
    const tag = el.tagName.toLowerCase()
    if (/^h[1-6]$/.test(tag)) {
      flush()
      const t = plainText(el)
      // A sentence set in heading type (a site-wide blurb in an <h5>) is text, not a section title: kept as a
      // paragraph so it is indexed like one.
      if (t) blocks.push(isSentence(t) ? { kind: 'para', text: escapeInline(t) } : { kind: 'heading', level: Number(tag[1]), text: escapeInline(t) })
      return
    }
    if (tag === 'ul' || tag === 'ol') {
      flush()
      const items: ListItem[] = []
      listItems(el, base, 0, items)
      if (items.length) blocks.push({ kind: 'list', items })
      return
    }
    if (tag === 'table') {
      flush()
      const rows = Array.from(el.querySelectorAll('tr'))
        .slice(0, MAX_TABLE_ROWS)
        .map((tr) => Array.from(tr.querySelectorAll('th, td')).map(plainText))
        .filter((r) => r.some(Boolean))
      if (rows.length) blocks.push({ kind: 'table', rows })
      return
    }
    if (tag === 'pre') {
      flush()
      const t = (el.textContent ?? '').normalize('NFC').replace(INVISIBLE_RE, '').replace(/^\n+|\s+$/g, '')
      if (t.trim()) blocks.push({ kind: 'code', text: t })
      return
    }
    if (tag === 'blockquote') {
      flush()
      const t = cleanText(inlineMarkdown(el, base)).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
      if (t) blocks.push({ kind: 'quote', text: t })
      return
    }
    if (tag === 'a') {
      const card = el.querySelectorAll(CARD_CONTENT).length > 0
      // A card is an entry of its own, so ten news items are ten lines, not one; a card for a CMS test entry
      // ("/news/dummyyyy"), whose page is never indexed either, isn't listed.
      if (card && isPlaceholderSlug(el.getAttribute('href'))) return
      if (card) flush()
      inline += inlineMarkdown(el, base)
      if (card) flush()
      return
    }
    if (tag === 'br') {
      inline += '\n'
      return
    }
    const block = BLOCK_TAGS.has(tag)
    if (block) flush()
    for (const child of Array.from(el.childNodes)) walk(child)
    if (block) flush()
  }
  walk(root)
  flush()
  return dropRepeats(blocks)
}

const MAX_REPEAT_RUN = 8

/** A text that is one phrase written several times over ("Join us Join us Join us"), as that phrase once. */
function oncePhrase(t: string): string {
  if (t.length > 2_000) return t
  const m = /^([\s\S]{8,}?)(?:\s*\1)+$/.exec(t)
  return m ? m[1]!.trim() : t
}

/**
 * Marquees and carousels repeat their content so it can scroll without a gap: the same phrase several times in one
 * paragraph, a list whose items come round twice, or the same run of blocks again right after itself. Visitors see
 * one copy; so does the index. Only immediate repeats go: the same line elsewhere on the page (an email under each
 * office) stays.
 */
function dropRepeats(blocks: Block[]): Block[] {
  const tidied = blocks.map((b): Block => {
    if (b.kind === 'para') return { ...b, text: oncePhrase(b.text) }
    if (b.kind === 'list') {
      const n = b.items.length
      for (let copies = n; copies >= 2; copies--) {
        if (n % copies !== 0) continue
        const period = n / copies
        if (b.items.every((item, i) => item.text === b.items[i % period]!.text && item.depth === b.items[i % period]!.depth)) return { ...b, items: b.items.slice(0, period) }
      }
    }
    return b
  })
  const key = tidied.map((b) => JSON.stringify(b))
  const out: Block[] = []
  const outKeys: string[] = []
  for (let i = 0; i < tidied.length; ) {
    let skip = 0
    for (let p = 1; p <= MAX_REPEAT_RUN && !skip; p++) {
      if (outKeys.length < p || i + p > tidied.length) continue
      if (key.slice(i, i + p).every((k, j) => k === outKeys[outKeys.length - p + j])) skip = p
    }
    if (skip) {
      i += skip
      continue
    }
    out.push(tidied[i]!)
    outKeys.push(key[i]!)
    i++
  }
  return out
}

/** An HTML fragment (e.g. a CMS field holding HTML) → Markdown, with the same hidden-content stripping. */
export function htmlToText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const body = (document as unknown as { body: DomElement }).body
  stripHidden(body)
  return renderBlocks(toBlocks(body, null), MAX_BODY_CHARS)
}

type StreamNode = DomNode & { nextSibling: StreamNode | null; firstChild: StreamNode | null }
type StreamDoc = {
  querySelector: (s: string) => (DomElement & StreamNode & { insertBefore: (n: StreamNode, ref: StreamNode | null) => void }) | null
  querySelectorAll: (s: string) => ArrayLike<DomElement>
}

/**
 * React streaming SSR (e.g. the Next.js App Router): a Suspense boundary is sent first as a fallback after
 * <template id="B:x">, and its real content arrives later in <div hidden id="S:y">, which an inline
 * `$RC("B:x","S:y")` call moves into place in the browser (`$RS("S:y","P:x")` for a placeholder <template id="P:x">).
 * No script runs here, so make the same moves before hidden content is stripped, or the page's real text would be
 * removed as hidden. Only segments the page's own script reveals are moved; any other hidden element stays hidden.
 */
function revealStreamedSegments(doc: StreamDoc): void {
  const scripts = Array.from(doc.querySelectorAll('script:not([src])'), (s) => s.textContent ?? '').join('\n')
  const calls = scripts.matchAll(/\$(RC|RS)\(\s*"([BPS]):([0-9a-z]{1,16})"\s*,\s*"([BPS]):([0-9a-z]{1,16})"\s*\)/gi)
  for (const [, fn, k1, id1, k2, id2] of calls) {
    const [placeholderId, segmentId] = fn === 'RC' && k1 === 'B' && k2 === 'S' ? [`B:${id1}`, `S:${id2}`] : fn === 'RS' && k1 === 'S' && k2 === 'P' ? [`P:${id2}`, `S:${id1}`] : []
    if (!placeholderId) continue
    const placeholder = doc.querySelector(`template[id="${placeholderId}"]`)
    const segment = doc.querySelector(`div[hidden][id="${segmentId}"]`)
    const parent = placeholder?.parentNode as (StreamNode & { insertBefore: (n: StreamNode, ref: StreamNode | null) => void }) | null
    if (!placeholder || !segment || !parent) continue

    // A boundary's fallback runs from the placeholder to its closing <!--/$--> comment (React's own marker walk).
    let end: StreamNode | null = null
    if (placeholderId.startsWith('B:')) {
      let depth = 0
      for (let n = placeholder.nextSibling; n; n = n.nextSibling) {
        if (n.nodeType !== 8) continue
        const d = n.textContent ?? ''
        if (d === '/$' || d === '/&') {
          if (depth === 0) {
            end = n
            break
          }
          depth--
        } else if (['$', '$?', '$!', '$~', '&'].includes(d)) depth++
      }
      if (!end) continue
      for (let n = placeholder.nextSibling; n && n !== end; ) {
        const next = n.nextSibling
        n.remove?.()
        n = next
      }
    } else end = placeholder.nextSibling
    while (segment.firstChild) parent.insertBefore(segment.firstChild, end)
    placeholder.remove()
    segment.remove()
  }
}

/**
 * Page addresses in a page's own data: JSON and framework payloads in inline scripts (`"href":"/team"`, the Next.js
 * flight data's `\"href\":\"/team\"`, `"url":"https://…"`). Menus that are only built in the browser (a dropdown
 * opened on hover) keep their links there, so without this a page linked only from such a menu is never found.
 * Only values of link-like keys count, and only paths or http(s) URLs; framework internals are left out. The crawler
 * then applies the same host scope, file-type, robots.txt and exclusion checks as for any link.
 */
const DATA_LINK_RE = /\\*"(?:href|url|link|path|pathname|permalink|to)\\*"\s*:\s*\\*"((?:\/|https?:\/\/)[^"\\\s<>]{0,2000})\\*"/gi
const INTERNAL_PATH_RE = /^\/(?:_next|_nuxt|__nextjs|api|static|assets|cdn-cgi|wp-json|wp-admin|wp-includes|graphql)(?:\/|$)/i

function dataLinks(doc: { querySelectorAll: (s: string) => ArrayLike<DomElement> }, base: string): string[] {
  const out: string[] = []
  for (const script of Array.from(doc.querySelectorAll('script:not([src])'))) {
    // JSON escapes "/" as "\/"; undo it so absolute URLs read as URLs.
    const text = (script.textContent ?? '').replace(/\\\//g, '/')
    for (const [, raw] of text.matchAll(DATA_LINK_RE)) {
      const n = normalizeCrawlUrl(raw!, base)
      if (n && !INTERNAL_PATH_RE.test(new URL(n).pathname)) out.push(n)
    }
  }
  return out
}

/** Letters and digits only, to compare text whatever its spacing and markup. */
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** Whether at least half of a text's lines (by length) are found in the page's own content. */
function comesFrom(text: string, pageWords: string): boolean {
  let all = 0
  let found = 0
  for (const line of text.split('\n')) {
    const words = squash(line.replace(/\]\([^)]*\)/g, ']'))
    if (words.length < 12) continue
    all += words.length
    if (pageWords.includes(words)) found += words.length
  }
  return all === 0 || found >= all / 2
}

function robotsDirectives(values: (string | null)[]): { noindex: boolean; nofollow: boolean } {
  const all = values.filter(Boolean).join(',').toLowerCase()
  return { noindex: /\b(noindex|none)\b/.test(all), nofollow: /\b(nofollow|none)\b/.test(all) }
}

export function extractPage(html: string, pageUrl: string, opts: { xRobotsTag?: string | null; botToken?: string } = {}): ExtractedPage {
  const { document } = parseHTML(html)
  const doc = document as unknown as {
    documentElement: DomElement | null
    body: DomElement | null
    title: string
    querySelector: (s: string) => DomElement | null
    querySelectorAll: (s: string) => ArrayLike<DomElement>
  }
  const metaContent = (sel: string) => {
    const v = doc.querySelector(sel)?.getAttribute('content')
    return v ? cleanText(v).trim().slice(0, 1000) || null : null
  }

  // A <base href> changes how relative links resolve; only an absolute http(s) base is honoured.
  const baseHref = doc.querySelector('base[href]')?.getAttribute('href')
  const base = (baseHref && normalizeCrawlUrl(baseHref, pageUrl)) || pageUrl

  const bot = (opts.botToken ?? '').toLowerCase()
  const robotsMeta = Array.from(doc.querySelectorAll('meta[name]'))
    .filter((m) => {
      const name = (m.getAttribute('name') ?? '').toLowerCase()
      return name === 'robots' || (bot && name === bot)
    })
    .map((m) => m.getAttribute('content'))
  const { noindex, nofollow } = robotsDirectives([...robotsMeta, opts.xRobotsTag ?? null])

  const canonicalHref = doc.querySelector('link[rel~="canonical"][href]')?.getAttribute('href')
  const canonical = canonicalHref ? normalizeCrawlUrl(canonicalHref, base) : null
  const language = doc.documentElement?.getAttribute('lang')?.trim().slice(0, 35) || null
  // Before scripts go (stripHidden), and before links are read (a decoded address becomes a mailto: link).
  const structured = readStructuredData(doc as unknown as Parameters<typeof readStructuredData>[0])
  if (doc.documentElement) {
    revealCloudflareEmails(doc.documentElement as unknown as Parameters<typeof revealCloudflareEmails>[0])
    // Counters read their real numbers from the page's own data, which goes with the scripts.
    restoreCounters(doc.documentElement as unknown as Parameters<typeof restoreCounters>[0], pageDataOf(doc as unknown as Parameters<typeof pageDataOf>[0]))
  }

  // Links are collected before hidden content is stripped (navigation is useful for discovery, not for answers):
  // <a href> links first, then addresses in the page's own data, e.g. menus built in the browser.
  const links: string[] = []
  if (!nofollow) {
    const seen = new Set<string>()
    const add = (n: string | null) => {
      // Cloudflare's own endpoints (/cdn-cgi/…, e.g. its email-protection page) are never pages of the site.
      if (n && !seen.has(n) && links.length < MAX_LINKS && !new URL(n).pathname.startsWith('/cdn-cgi/')) {
        seen.add(n)
        links.push(n)
      }
    }
    for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
      if (/\bnofollow\b/i.test(a.getAttribute('rel') ?? '')) continue
      const href = a.getAttribute('href') ?? ''
      // A phone number linked without "tel:" ("+912222664160") would resolve as a path on the site.
      if (/^\+?[\d\s().-]{7,}$/.test(href.trim())) continue
      add(normalizeCrawlUrl(href, base))
    }
    for (const n of dataLinks(doc, base)) add(n)
  }

  const meta = {
    description: metaContent('meta[name="description"]') ?? metaContent('meta[property="og:description"]'),
    siteName: metaContent('meta[property="og:site_name"]'),
    author: metaContent('meta[name="author"]'),
    publishedAt: metaContent('meta[property="article:published_time"]'),
    modifiedAt: metaContent('meta[property="article:modified_time"]') ?? metaContent('meta[property="og:updated_time"]'),
    ogType: metaContent('meta[property="og:type"]'),
    ogImage: (() => {
      const v = metaContent('meta[property="og:image"]')
      return v ? normalizeCrawlUrl(v, base) : null
    })(),
  }
  const titleTag = cleanText(doc.title ?? '').trim()
  const title = (metaContent('meta[property="og:title"]') ?? titleTag) || null

  revealStreamedSegments(doc as unknown as StreamDoc)
  if (doc.documentElement) {
    stripHidden(doc.documentElement)
    // Before Readability, which drops the class names this reads.
    spaceApart(doc.documentElement, document as unknown as { createTextNode: (s: string) => unknown })
  }

  // The page's main content without site chrome: <main> when it has one, else the body. Built from a copy first,
  // because Readability changes the document it reads. Inside <main>, a <header> or <footer> belongs to the content
  // (an article's title and intro, often its only text), so only menus and side panels are removed there; the
  // site's own header and footer sit outside <main>.
  const chrome = 'nav, aside, [role="navigation"], [role="banner"], [role="contentinfo"]'
  const main = doc.querySelector('main, [role="main"]')
  let mainText = ''
  let mainWords = ''
  let facets: Facet[] = []
  let visibleDate: string | null = null
  const root = main ?? doc.body
  if (root) {
    const copy = (root as unknown as { cloneNode: (deep: boolean) => DomElement }).cloneNode(true)
    for (const el of Array.from(copy.querySelectorAll(main ? chrome : `${chrome}, header, footer`))) el.remove()
    facets = readFacets(copy as unknown as Parameters<typeof readFacets>[0])
    visibleDate = readVisibleDate(copy as unknown as Parameters<typeof readVisibleDate>[0])
    mainWords = squash(copy.textContent ?? '')
    mainText = renderBlocks(toBlocks(copy, base), MAX_BODY_CHARS)
  }

  let text = ''
  try {
    const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse()
    if (article?.content && (article.textContent ?? '').trim().length >= 200) {
      const { document: contentDoc } = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`)
      const body = (contentDoc as unknown as { body: DomElement }).body
      stripHidden(body)
      text = renderBlocks(toBlocks(body, base), MAX_BODY_CHARS)
    }
  } catch {
    // Fall through to the main-content fallback.
  }
  // Readability picks one article block. On a page of equal sections (offices, team, services) it can keep one and
  // drop the rest; when it kept less than half of the main content, the whole main content is used instead.
  // On a page with little text of its own it can also pick the site's footer blurb, which is on every page.
  if (!text || text.length < mainText.length * 0.5 || (mainText && !comesFrom(text, mainWords))) text = mainText
  // Readability keeps the article and drops side panels; a case study's "Industry: FMCG" is often only there.
  const missing = missingFacetLines(facets, text)
  if (text && missing.length) text = `${missing.map(escapeInline).join('\n')}\n\n${text}`

  return { title: title?.slice(0, 1000) ?? null, language, canonical, noindex, nofollow, text, links, meta, facets, structured, visibleDate, placeholder: isPlaceholderTitle(title) }
}
