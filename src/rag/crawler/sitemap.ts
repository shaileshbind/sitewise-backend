import { gunzipSync } from 'node:zlib'
import { XMLParser } from 'fast-xml-parser'

/**
 * Sitemap parsing (urlset and nested sitemapindex). Entities and DTDs are not processed, so XML entity tricks
 * (billion laughs, external entities) have nothing to expand.
 */

export type SitemapEntry = { loc: string; lastmod: Date | null }
export type ParsedSitemap = { urls: SitemapEntry[]; sitemaps: string[] }

export const MAX_SITEMAP_FILES = 50
export const MAX_SITEMAP_URLS = 50_000
const MAX_UNZIPPED = 20 * 1024 * 1024

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  processEntities: false,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  parseTagValue: false,
  trimValues: true,
})

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

function parseDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/** XML escapes that may legitimately appear in <loc>; anything else is left as is. */
const unescapeXml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]!)

export function parseSitemap(body: Buffer): ParsedSitemap {
  let buf = body
  // .xml.gz served without Content-Encoding.
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf, { maxOutputLength: MAX_UNZIPPED })
  const text = buf.toString('utf8')

  let doc: Record<string, unknown>
  try {
    doc = parser.parse(text) as Record<string, unknown>
  } catch {
    return { urls: [], sitemaps: [] }
  }

  const urlset = doc.urlset as { url?: unknown } | undefined
  const index = doc.sitemapindex as { sitemap?: unknown } | undefined
  const urls: SitemapEntry[] = []
  for (const u of asArray(urlset?.url as Record<string, unknown> | Record<string, unknown>[] | undefined)) {
    if (typeof u?.loc === 'string' && u.loc) urls.push({ loc: unescapeXml(u.loc), lastmod: parseDate(u.lastmod) })
    if (urls.length >= MAX_SITEMAP_URLS) break
  }
  const sitemaps: string[] = []
  for (const s of asArray(index?.sitemap as Record<string, unknown> | Record<string, unknown>[] | undefined)) {
    if (typeof s?.loc === 'string' && s.loc) sitemaps.push(unescapeXml(s.loc))
    if (sitemaps.length >= MAX_SITEMAP_FILES) break
  }
  return { urls, sitemaps }
}
