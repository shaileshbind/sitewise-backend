import { describe, expect, it } from 'vitest'

import { extractPage } from '@/rag/crawler/extract'
import { needsRendering, readFetchedPage, RenderError, type Renderer, type RenderInput } from '@/rag/crawler/rendering'
import { parseRobots } from '@/rag/crawler/robots'
import type { SafeResponse } from '@/rag/net/safeFetch'

const UA = 'TestBot/1.0'
// Six different sentences: one sentence repeated is read as a marquee and kept once (extract.ts dropRepeats).
const long = (topic: string) => `<p>${[1, 2, 3, 4, 5, 6].map((n) => `${topic}, part ${n}, is explained here at length, with prices, delivery times and support details.`).join(' ')}</p>`
const shell = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
const serverRendered = `<html><head><title>Docs</title></head><body><main>${long('The product')}</main><script src="/app.js"></script></body></html>`

const page = (html: string) => extractPage(html, 'https://acme.test/')
const response = (html: string, url = 'https://acme.test/'): SafeResponse => ({
  url,
  status: 200,
  contentType: 'text/html',
  body: Buffer.from(html),
  etag: null,
  lastModified: null,
  xRobotsTag: null,
  redirects: [],
})
const rules = parseRobots('https://acme.test/robots.txt', 200, 'User-agent: *\nDisallow: /private\n', UA)
const website = (rendering?: 'static' | 'auto' | 'always') => ({ projectId: '00000000-0000-4000-8000-000000000001', indexingConfig: rendering ? { rendering } : {} })

/** A renderer that returns fixed HTML and keeps what it was given. */
function fakeRenderer(result: string | Error): Renderer & { inputs: RenderInput[] } {
  const inputs: RenderInput[] = []
  return {
    inputs,
    async render(input) {
      inputs.push(input)
      if (result instanceof Error) throw result
      return { html: result, navigations: [], stats: { requests: 1, cached: 0, blocked: 0, bytes: 10, ms: 5 } }
    },
    async close() {},
  }
}

describe('needsRendering', () => {
  it('static never renders; always renders any page with scripts; auto only pages with almost no text', () => {
    expect(needsRendering('static', shell, page(shell))).toBe(false)
    expect(needsRendering('auto', shell, page(shell))).toBe(true)
    expect(needsRendering('auto', serverRendered, page(serverRendered))).toBe(false)
    expect(needsRendering('always', serverRendered, page(serverRendered))).toBe(true)
  })

  it('a page without scripts, or with only data blocks, has nothing to render', () => {
    const noScripts = '<html><body><div id="root"></div></body></html>'
    const dataOnly = '<html><body><div></div><script type="application/ld+json">{"@type":"Thing"}</script></body></html>'
    expect(needsRendering('always', noScripts, page(noScripts))).toBe(false)
    expect(needsRendering('always', dataOnly, page(dataOnly))).toBe(false)
    expect(needsRendering('always', '<script type="module" src="/m.js"></script>', page('<p>x</p>'))).toBe(true)
  })

  it('a page that is noindex as served is never rendered', () => {
    const noindex = '<html><head><meta name="robots" content="noindex"></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
    expect(needsRendering('always', noindex, page(noindex))).toBe(false)
  })
})

describe('readFetchedPage', () => {
  const rendered = `<!doctype html><html><head><title>App rendered</title></head><body><main>${long('The rendered app')}</main></body></html>`

  it('renders when the setting asks for it and uses the rendered text', async () => {
    const renderer = fakeRenderer(rendered)
    const out = await readFetchedPage(response(shell), { website: website('auto'), rules, userAgent: UA, deps: { renderer } })
    expect(out.rendered).toBe(true)
    expect(out.note).toBeNull()
    expect(out.page.title).toBe('App rendered')
    expect(out.page.text).toContain('The rendered app')
    // The browser gets the fetched HTML; robots.txt applies to the page's own origin only.
    expect(renderer.inputs[0]!.html.toString()).toBe(shell)
    expect(renderer.inputs[0]!.isAllowed('https://acme.test/private/data.json')).toBe(false)
    expect(renderer.inputs[0]!.isAllowed('https://acme.test/api/data.json')).toBe(true)
    expect(renderer.inputs[0]!.isAllowed('https://cdn.example/private/lib.js')).toBe(true)
  })

  it('static never calls the renderer; the default (auto) renders only a page with almost no text', async () => {
    const renderer = fakeRenderer(rendered)
    const out = await readFetchedPage(response(shell), { website: website('static'), rules, userAgent: UA, deps: { renderer } })
    expect(out).toMatchObject({ rendered: false, note: null })
    expect(renderer.inputs).toHaveLength(0)
    await readFetchedPage(response(serverRendered), { website: website(), rules, userAgent: UA, deps: { renderer } })
    expect(renderer.inputs).toHaveLength(0)
    expect((await readFetchedPage(response(shell), { website: website(), rules, userAgent: UA, deps: { renderer } })).rendered).toBe(true)
  })

  it('without a renderer, or when rendering fails, the page as served is used and the reason noted', async () => {
    const off = await readFetchedPage(response(shell), { website: website('always'), rules, userAgent: UA, deps: {} })
    expect(off).toMatchObject({ rendered: false, note: 'not rendered: JavaScript rendering is off on this worker' })

    const failed = await readFetchedPage(response(shell), { website: website('always'), rules, userAgent: UA, deps: { renderer: fakeRenderer(new RenderError('timed out')) } })
    expect(failed.rendered).toBe(false)
    expect(failed.note).toBe('not rendered (timed out); the page as served was used')
    expect(failed.page.title).toBe('App')
  })

  it('rendering never makes a page worse: less text keeps the page as served', async () => {
    const thinner = '<html><head><title>Broken</title></head><body><p>Loading…</p></body></html>'
    const out = await readFetchedPage(response(serverRendered), { website: website('always'), rules, userAgent: UA, deps: { renderer: fakeRenderer(thinner) } })
    expect(out.rendered).toBe(false)
    expect(out.page.title).toBe('Docs')
    expect(out.note).toMatch(/less text/)
  })

  it('a noindex added by the page’s scripts is respected', async () => {
    const noindex = `<html><head><meta name="robots" content="noindex"></head><body><main>${long('Hidden')}</main></body></html>`
    const out = await readFetchedPage(response(shell), { website: website('auto'), rules, userAgent: UA, deps: { renderer: fakeRenderer(noindex) } })
    expect(out.rendered).toBe(true)
    expect(out.page.noindex).toBe(true)
  })
})
