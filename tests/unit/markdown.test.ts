import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { chunkDocument } from '@/rag/chunking/chunker'
import { flattenFields } from '@/rag/cms/richText'
import { extractPage } from '@/rag/crawler/extract'
import { markdownPath, uniqueMarkdownPaths, withFrontMatter } from '@/rag/markdown/export'
import { plainText, splitBlocks } from '@/rag/markdown/parse'
import { escapeLineStart, renderBlocks } from '@/rag/markdown/render'

/** The `rag-md/1` page format (PLAN_V2 §7): rendering, determinism, chunking of Markdown, export. */

const page = (body: string) => `<!doctype html><html lang="en"><head><title>Guide</title></head><body><main>${body}</main></body></html>`
const LONG = 'This paragraph is long enough for the readability extractor to treat the page as an article worth keeping. '.repeat(3)

describe('rendering', () => {
  it('escapes text that would read as Markdown at a line start', () => {
    expect(escapeLineStart('# 1 rated')).toBe('\\# 1 rated')
    expect(escapeLineStart('- not a list')).toBe('\\- not a list')
    expect(escapeLineStart('> not a quote')).toBe('\\> not a quote')
    expect(escapeLineStart('1. not a list')).toBe('1\\. not a list')
    expect(escapeLineStart('| not a table')).toBe('\\| not a table')
    expect(escapeLineStart('```')).toBe('\\```')
    expect(escapeLineStart('#hashtag stays')).toBe('#hashtag stays')
    expect(escapeLineStart('2024 was good')).toBe('2024 was good')
  })

  it('renders GFM tables, nested lists and fenced code', () => {
    const md = renderBlocks([
      { kind: 'table', rows: [['Size', 'Price'], ['S | M', '$10'], ['L']] },
      { kind: 'list', items: [{ depth: 0, marker: '-', text: 'Tents' }, { depth: 1, marker: '1.', text: 'Trailhead' }] },
      { kind: 'code', text: 'a ``` b' },
    ])
    expect(md).toBe(['| Size | Price |\n| --- | --- |\n| S \\| M | $10 |\n| L |  |', '- Tents\n  1. Trailhead', '````\na ``` b\n````'].join('\n\n'))
  })
})

describe('crawled pages to Markdown', () => {
  const html = page(`
    <h1>Guide</h1>
    <p>${LONG}</p>
    <p>See the <a href="/returns?utm_source=x">returns page</a>, <a href="mailto:a@b.example">email us</a> or <a href="javascript:alert(1)">click</a>.</p>
    <p># 1 rated tent [best] of 2026</p>
    <ul><li>Tents<ul><li>Trailhead 2</li></ul></li><li>Packs</li></ul>
    <pre>line one

line three</pre>
    <blockquote><p>Great kit</p></blockquote>`)

  it('keeps links to http(s) pages only, resolved and without tracking parameters', () => {
    const { text } = extractPage(html, 'https://shop.example/guide')
    expect(text).toContain('See the [returns page](https://shop.example/returns), email us or click.')
  })

  it('escapes Markdown-looking text, nests lists, keeps code and quotes', () => {
    const { text } = extractPage(html, 'https://shop.example/guide')
    expect(text).toContain('\\# 1 rated tent \\[best\\] of 2026')
    expect(text).toContain('- Tents\n  - Trailhead 2\n- Packs')
    expect(text).toContain('```\nline one\n\nline three\n```')
    expect(text).toContain('> Great kit')
  })

  it('is deterministic', () => {
    const a = extractPage(html, 'https://shop.example/guide').text
    const b = extractPage(html, 'https://shop.example/guide').text
    expect(createHash('sha256').update(a).digest('hex')).toBe(createHash('sha256').update(b).digest('hex'))
  })

  it('CMS rich text uses the same format', () => {
    const out = flattenFields([
      { root: { children: [{ type: 'paragraph', children: [{ type: 'text', text: '# not a heading' }] }, { type: 'code', children: [{ type: 'text', text: 'npm i' }] }] } },
    ])
    expect(out).toBe('\\# not a heading\n\n```\nnpm i\n```')
  })
})

describe('chunking Markdown', () => {
  it('keeps fenced code with blank lines in one block', () => {
    expect(splitBlocks('Intro\n\n```\na\n\nb\n```\n\nEnd')).toEqual(['Intro', '```\na\n\nb\n```', 'End'])
  })

  it('removes link targets and undoes escapes, except pipes in tables', () => {
    expect(plainText('See [returns \\[EU\\]](https://shop.example/returns?a=(1)) now. 1\\. ok \\# x')).toBe('See returns [EU] now. 1. ok # x')
    expect(plainText('| S \\| M | $10 |')).toBe('| S \\| M | $10 |')
  })

  it('an escaped # is text, not a heading; no URL reaches a chunk', () => {
    const chunks = chunkDocument({ title: 'Guide', body: '## Sizes\n\n\\# 1 rated tent. See [returns](https://shop.example/returns).' })
    expect(chunks).toHaveLength(1)
    expect(chunks[0]!.headingContext).toBe('Guide > Sizes')
    expect(chunks[0]!.content).toBe('# 1 rated tent. See returns.')
  })

  it('a changed link target alone gives the same chunk hashes (no re-embedding)', () => {
    const a = chunkDocument({ title: 'T', body: 'Read the [guide](https://a.example/x) today.' })
    const b = chunkDocument({ title: 'T', body: 'Read the [guide](https://a.example/y) today.' })
    expect(a[0]!.contentHash.equals(b[0]!.contentHash)).toBe(true)
  })

  it('splits a long GFM table repeating its header and separator', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| Model ${i} | ${i * 10} dollars | in stock at the Portland warehouse |`)
    const body = ['| Model | Price | Availability |', '| --- | --- | --- |', ...rows].join('\n')
    const chunks = chunkDocument({ title: 'Prices', body })
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(c.content.startsWith('| Model | Price | Availability |\n| --- | --- | --- |\n')).toBe(true)
  })
})

describe('export', () => {
  const meta = {
    clientId: 'c1',
    websiteId: 'w1',
    pageId: '42',
    url: 'https://shop.example/about',
    title: 'About: "us"',
    language: 'en',
    version: 3,
    contentHash: Buffer.alloc(32, 1),
    format: 'rag-md/1',
    lastCrawledAt: '2026-11-28T10:00:00.000Z',
    source: 'website',
  }

  it('adds front matter that a YAML reader parses, and the title as H1', () => {
    const md = withFrontMatter(meta, 'Body text')
    const header = md.split('---\n')[1]!
    const fields = Object.fromEntries(header.trim().split('\n').map((l) => [l.slice(0, l.indexOf(':')), JSON.parse(l.slice(l.indexOf(':') + 1))]))
    expect(fields).toMatchObject({ client_id: 'c1', website_id: 'w1', page_id: '42', title: 'About: "us"', version: 3, source: 'website' })
    expect(md.endsWith('\n\n# About: "us"\n\nBody text\n')).toBe(true)
    expect(withFrontMatter(meta, '# About\n\nx')).toContain('---\n\n# About\n\nx\n')
  })

  it('makes safe file names', () => {
    expect(markdownPath('https://shop.example/')).toBe('index.md')
    expect(markdownPath('https://shop.example/about/')).toBe('about.md')
    expect(markdownPath('https://shop.example/blog/a-b.html')).toBe('blog/a-b.md')
    // URL parsing already resolves encoded dot segments; names never start or end with dots.
    expect(markdownPath('https://shop.example/%2E%2E/%2E%2E/etc/passwd')).toBe('etc/passwd.md')
    expect(markdownPath('https://shop.example/.hidden./x')).toBe('hidden/x.md')
    expect(markdownPath('https://shop.example/con')).toBe('_con.md')
    expect(markdownPath('https://shop.example/caf%C3%A9 menu')).toBe('cafe-menu.md')
    expect(markdownPath('https://shop.example/search?q=tent')).toMatch(/^search__q-[0-9a-f]{8}\.md$/)
    expect(markdownPath('https://help.shop.example/x', { withHost: true })).toBe('help.shop.example/x.md')
  })

  it('gives colliding names distinct suffixes', () => {
    const paths = uniqueMarkdownPaths([
      { pageId: '1', url: 'https://shop.example/a-b' },
      { pageId: '2', url: 'https://shop.example/a%20b' },
      { pageId: '3', url: 'https://shop.example/c' },
    ])
    expect([...paths.values()].sort()).toEqual(['a-b--1.md', 'a-b--2.md', 'c.md'])
  })

  it('names stay unique on case-insensitive file systems', () => {
    const paths = uniqueMarkdownPaths([
      { pageId: '1', url: 'https://shop.example/About' },
      { pageId: '2', url: 'https://shop.example/about' },
      { pageId: '5', url: 'https://shop.example/a' },
      { pageId: '6', url: 'https://shop.example/a.html' },
      // A real path can't produce a renamed entry's `--`: segments collapse it.
      { pageId: '7', url: 'https://shop.example/a--5' },
    ])
    const names = [...paths.values()]
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length)
    expect([paths.get('1'), paths.get('2')]).toEqual(['About--1.md', 'about--2.md'])
    expect([paths.get('5'), paths.get('6'), paths.get('7')]).toEqual(['a--5.md', 'a--6.md', 'a-5.md'])
  })
})
