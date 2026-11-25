import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'

import { normalizeCrawlUrl } from './urls'

/**
 * HTML → clean, structured text plus metadata (section 6, step 6). No script ever runs: linkedom only builds a DOM.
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
}

export const MAX_BODY_CHARS = 1_000_000
const MAX_LINKS = 2_000
const MAX_TABLE_ROWS = 300

const REMOVE_TAGS = 'script, style, noscript, template, iframe, frame, frameset, object, embed, applet, svg, canvas, math, form, button, input, select, textarea, dialog, link, meta, base'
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

function stripHidden(root: DomElement): void {
  removeComments(root)
  for (const el of Array.from(root.querySelectorAll(REMOVE_TAGS))) el.remove()
  for (const el of Array.from(root.querySelectorAll(REMOVE_HIDDEN))) el.remove()
  for (const el of Array.from(root.querySelectorAll('[style]'))) {
    if (HIDDEN_STYLE_RE.test(el.getAttribute('style') ?? '')) el.remove()
  }
  for (const el of Array.from(root.querySelectorAll('[id], [class]'))) {
    if (CONSENT_RE.test(`${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`)) el.remove()
  }
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'section', 'summary', 'ul', 'caption',
])

type Block = { kind: 'heading' | 'para' | 'item' | 'table' | 'pre'; text: string }

const inlineText = (n: DomNode) => cleanText(n.textContent ?? '').replace(/\s+/g, ' ').trim()

/** Walks rendered-order DOM into blocks: headings as `#`, list items as `-`/`1.`, tables as `a | b` rows. */
function toBlocks(root: DomNode): Block[] {
  const blocks: Block[] = []
  let inline = ''
  const flush = () => {
    const t = cleanText(inline).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
    if (t) blocks.push({ kind: 'para', text: t })
    inline = ''
  }
  const walk = (node: DomNode, ordered: { n: number } | null) => {
    if (node.nodeType === 3) {
      inline += node.textContent ?? ''
      return
    }
    if (node.nodeType !== 1) return
    const el = node as DomElement
    const tag = el.tagName.toLowerCase()
    if (/^h[1-6]$/.test(tag)) {
      flush()
      const t = inlineText(el)
      if (t) blocks.push({ kind: 'heading', text: `${'#'.repeat(Number(tag[1]))} ${t}` })
      return
    }
    if (tag === 'li') {
      flush()
      const t = inlineText(el)
      if (t) blocks.push({ kind: 'item', text: `${ordered ? `${++ordered.n}.` : '-'} ${t}` })
      return
    }
    if (tag === 'table') {
      flush()
      const rows = Array.from(el.querySelectorAll('tr'))
        .slice(0, MAX_TABLE_ROWS)
        .map((tr) => Array.from(tr.querySelectorAll('th, td')).map(inlineText).join(' | '))
        .filter((r) => r.replace(/[|\s]/g, ''))
      if (rows.length) blocks.push({ kind: 'table', text: rows.join('\n') })
      return
    }
    if (tag === 'pre') {
      flush()
      const t = cleanText(el.textContent ?? '').trim()
      if (t) blocks.push({ kind: 'pre', text: t })
      return
    }
    if (tag === 'br') {
      inline += '\n'
      return
    }
    const block = BLOCK_TAGS.has(tag)
    if (block) flush()
    const listCtx = tag === 'ol' ? { n: 0 } : tag === 'ul' ? null : ordered
    for (const child of Array.from(el.childNodes)) walk(child, listCtx)
    if (block) flush()
  }
  walk(root, null)
  flush()
  return blocks
}

function joinBlocks(blocks: Block[]): string {
  let out = ''
  blocks.forEach((b, i) => {
    if (i > 0) out += b.kind === 'item' && blocks[i - 1]!.kind === 'item' ? '\n' : '\n\n'
    out += b.text
  })
  return out.length > MAX_BODY_CHARS ? out.slice(0, MAX_BODY_CHARS) : out
}

/** An HTML fragment (e.g. a CMS field holding HTML) → structured text, with the same hidden-content stripping. */
export function htmlToText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const body = (document as unknown as { body: DomElement }).body
  stripHidden(body)
  return joinBlocks(toBlocks(body))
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

  // Links are collected before hidden content is stripped (navigation is useful for discovery, not for answers).
  const links: string[] = []
  if (!nofollow) {
    const seen = new Set<string>()
    for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
      if (/\bnofollow\b/i.test(a.getAttribute('rel') ?? '')) continue
      const n = normalizeCrawlUrl(a.getAttribute('href') ?? '', base)
      if (n && !seen.has(n)) {
        seen.add(n)
        links.push(n)
        if (links.length >= MAX_LINKS) break
      }
    }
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
  if (doc.documentElement) stripHidden(doc.documentElement)

  let text = ''
  try {
    const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse()
    if (article?.content && (article.textContent ?? '').trim().length >= 200) {
      const { document: contentDoc } = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`)
      const body = (contentDoc as unknown as { body: DomElement }).body
      stripHidden(body)
      text = joinBlocks(toBlocks(body))
    }
  } catch {
    // Fall through to the whole-body fallback.
  }
  if (!text && doc.body) {
    for (const el of Array.from(doc.body.querySelectorAll('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]'))) el.remove()
    text = joinBlocks(toBlocks(doc.body))
  }

  return { title: title?.slice(0, 1000) ?? null, language, canonical, noindex, nofollow, text, links, meta }
}
