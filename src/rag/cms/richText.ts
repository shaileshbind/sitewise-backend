import { cleanText, htmlToText } from '../crawler/extract'
import { escapeInline, escapeLineStart, renderBlock } from '../markdown/render'

/**
 * CMS field values → Markdown in the same format as crawled pages (`rag-md/1`, markdown/render.ts). Independent of the client's Payload version: understands Lexical (Payload 3), Slate
 * (Payload 2), HTML strings, plain text, and blocks/arrays of those.
 *
 * Uploads, relationships and other non-text nodes are skipped. In blocks, only text-bearing values are kept: keys
 * that hold IDs, URLs, styling or configuration are ignored, so they can't leak into answers.
 */

type Node = Record<string, unknown>
const isObj = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v)

const SKIP_KEYS = new Set([
  'id', '_id', 'blockType', 'blockName', 'type', 'url', 'href', 'link', 'slug', 'image', 'media', 'icon', 'video', 'file',
  'relationTo', 'value', 'doc', 'reference', 'createdAt', 'updatedAt', '_status', 'color', 'colour', 'theme', 'variant',
  'size', 'width', 'height', 'alignment', 'align', 'style', 'className', 'anchor', 'target', 'newTab', 'appearance',
  'format', 'direction', 'indent', 'version', 'mode', 'tag', 'listType', 'checked', 'fields',
])
const MAX_DEPTH = 30

const inline = (s: string) => cleanText(s).replace(/\s+/g, ' ').trim()
/** Escaped running text, line by line (paragraphs keep their line breaks). */
const para = (s: string) =>
  escapeInline(s)
    .split('\n')
    .map((l) => escapeLineStart(l.trim()))
    .filter(Boolean)
    .join('\n')

// --- Lexical ------------------------------------------------------------------------------------------------------

const isLexical = (v: unknown): v is { root: Node } => isObj(v) && isObj(v.root) && Array.isArray((v.root as Node).children)

function lexicalInline(node: Node, depth = 0): string {
  if (depth > MAX_DEPTH) return ''
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : ''
  if (node.type === 'linebreak') return '\n'
  if (node.type === 'tab') return ' '
  if (!Array.isArray(node.children)) return ''
  return (node.children as Node[]).map((c) => lexicalInline(c, depth + 1)).join('')
}

function lexicalBlocks(nodes: unknown, out: string[], depth = 0): void {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return
  for (const raw of nodes) {
    if (!isObj(raw)) continue
    const node = raw
    switch (node.type) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(String(node.tag ?? 'h2').replace('h', '')) || 2))
        const t = inline(lexicalInline(node))
        if (t) out.push(`${'#'.repeat(level)} ${escapeInline(t)}`)
        break
      }
      case 'list': {
        const ordered = node.listType === 'number'
        let n = 0
        for (const item of (node.children as Node[] | undefined) ?? []) {
          if (!isObj(item)) continue
          // Nested lists inside an item are flattened after it.
          const nested = ((item.children as Node[] | undefined) ?? []).filter((c) => isObj(c) && c.type === 'list')
          const t = inline(lexicalInline({ ...item, children: ((item.children as Node[] | undefined) ?? []).filter((c) => !(isObj(c) && c.type === 'list')) }))
          if (t) out.push(`${ordered ? `${++n}.` : '-'} ${escapeInline(t)}`)
          lexicalBlocks(nested, out, depth + 1)
        }
        break
      }
      case 'quote':
      case 'paragraph': {
        const t = cleanText(lexicalInline(node)).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim()
        if (t)
          out.push(
            node.type === 'quote'
              ? para(t)
                  .split('\n')
                  .map((l) => `> ${l}`)
                  .join('\n')
              : para(t),
          )
        break
      }
      case 'table': {
        const rows = ((node.children as Node[] | undefined) ?? [])
          .filter(isObj)
          .map((row) => ((row.children as Node[] | undefined) ?? []).filter(isObj).map((cell) => inline(lexicalInline(cell))))
          .filter((r) => r.some(Boolean))
        if (rows.length) out.push(renderBlock({ kind: 'table', rows }))
        break
      }
      case 'code': {
        const t = lexicalInline(node).replace(/^\n+|\s+$/g, '')
        if (t.trim()) out.push(renderBlock({ kind: 'code', text: t }))
        break
      }
      case 'block':
      case 'inlineBlock':
        // Custom blocks carry their content in `fields`.
        if (isObj(node.fields)) valueBlocks(node.fields, out, depth + 1)
        break
      case 'upload':
      case 'relationship':
      case 'horizontalrule':
        break
      default:
        // Unknown container nodes (layout, collapsible, columns, ...): descend.
        if (Array.isArray(node.children)) lexicalBlocks(node.children, out, depth + 1)
    }
  }
}

// --- Slate --------------------------------------------------------------------------------------------------------

const isSlate = (v: unknown): v is Node[] => Array.isArray(v) && v.length > 0 && v.every((n) => isObj(n) && Array.isArray(n.children))

function slateInline(node: Node, depth = 0): string {
  if (depth > MAX_DEPTH) return ''
  if (typeof node.text === 'string') return node.text
  return ((node.children as Node[] | undefined) ?? []).map((c) => slateInline(c, depth + 1)).join('')
}

function slateBlocks(nodes: Node[], out: string[], depth = 0): void {
  if (depth > MAX_DEPTH) return
  for (const node of nodes) {
    const type = String(node.type ?? 'p')
    if (/^h[1-6]$/.test(type)) {
      const t = inline(slateInline(node))
      if (t) out.push(`${'#'.repeat(Number(type[1]))} ${escapeInline(t)}`)
    } else if (type === 'ul' || type === 'ol') {
      let n = 0
      for (const li of (node.children as Node[]) ?? []) {
        const t = inline(slateInline(li))
        if (t) out.push(`${type === 'ol' ? `${++n}.` : '-'} ${escapeInline(t)}`)
      }
    } else if (type === 'upload' || type === 'relationship') {
      continue
    } else {
      const t = inline(slateInline(node))
      if (t) out.push(type === 'blockquote' ? `> ${para(t)}` : para(t))
    }
  }
}

// --- Generic values -----------------------------------------------------------------------------------------------

const looksLikeHtml = (s: string) => /<\/?(p|div|h[1-6]|ul|ol|li|br|table|span|strong|em|a)\b[^>]*>/i.test(s)
const looksLikeNoise = (s: string) =>
  /^[0-9a-f]{24}$/i.test(s) || /^[0-9a-f-]{36}$/i.test(s) || /^https?:\/\//i.test(s) || /^#[0-9a-f]{3,8}$/i.test(s) || /^\d{4}-\d{2}-\d{2}T/.test(s)

function valueBlocks(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_DEPTH || value === null || value === undefined) return
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s || looksLikeNoise(s)) return
    if (looksLikeHtml(s)) {
      const t = htmlToText(s)
      if (t) out.push(t)
    } else {
      const t = para(cleanText(s).trim())
      if (t) out.push(t)
    }
    return
  }
  if (isLexical(value)) return lexicalBlocks(value.root.children, out, depth + 1)
  if (isSlate(value)) return slateBlocks(value, out, depth + 1)
  if (Array.isArray(value)) {
    for (const v of value) valueBlocks(v, out, depth + 1)
    return
  }
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (SKIP_KEYS.has(k)) continue
      valueBlocks(v, out, depth + 1)
    }
  }
}

/** Flattens the configured body fields of one record into Markdown. */
export function flattenFields(values: unknown[]): string {
  const out: string[] = []
  for (const v of values) valueBlocks(v, out)
  let text = ''
  out.forEach((block, i) => {
    if (i > 0) text += /^(-|\d+\.) /.test(block) && /^(-|\d+\.) /.test(out[i - 1]!) ? '\n' : '\n\n'
    text += block
  })
  return text.length > 1_000_000 ? text.slice(0, 1_000_000) : text
}

/** A short scalar (title, slug, language) as clean text, or null. */
export function scalarText(v: unknown, max = 1000): string | null {
  if (typeof v === 'number') return String(v)
  if (typeof v !== 'string') return null
  const t = inline(v)
  return t ? t.slice(0, max) : null
}
