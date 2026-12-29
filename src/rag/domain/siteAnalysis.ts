import { pageTypeOf, type PageType } from '../crawler/pageFacts'
import type { ProjectDb } from '../db/tx'

/**
 * What a website says about itself, read from its own indexed pages, so the assistant speaks for any client without
 * per-client setup: the brand's name, where visitors normally read the site, how to get in touch, and what the
 * assistant can help with. A setting an administrator enters always wins over what is found here (siteProfile.ts).
 *
 * - Brand name: the pages' og:site_name, else the suffix most page titles share ("About us | <brand>" → "<brand>").
 * - Public origin: where most pages' canonical URLs point when that isn't the crawled host (a staging copy that
 *   declares www.example.com). Only a clear majority counts, so one page can't send every link elsewhere.
 * - Contact: the contact page, and the email address it shows most (else the one most pages show).
 * - Help topics and starter questions: from the kinds of pages the site has (services, work, team, careers…).
 *
 * Read again at most every few minutes per website (one query); a crawl's changes show up on the next read.
 */

export type SiteAnalysis = {
  brandName: string | null
  publicOrigin: string | null
  contactUrl: string | null
  contactEmail: string | null
  /** Page kinds and how many pages of each. */
  pageTypes: Partial<Record<PageType, number>>
}

type Row = { url: string; title: string | null; site_name: string | null; og_type: string | null; structured: string[] | null; canonical: string | null; emails: string[] | null }

const EMAIL_RE = '[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,200}\\.[A-Za-z]{2,24}'
const MAX_PAGES_READ = 2_000
/** A share of pages above which a site name, title suffix or canonical origin is the site's own. */
const MAJORITY = 0.5
const MIN_PAGES = 2

/** The value most rows give and its count, ignoring nulls. */
function mostCommon(values: (string | null)[]): [string, number] | null {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: [string, number] | null = null
  for (const entry of counts) if (!best || entry[1] > best[1]) best = entry
  return best
}

/**
 * The part after a title's last separator ("Contact | <brand>", "Contact – <brand>"), up to a comma ("<brand>, a
 * leading maker of …" → "<brand>"), when short enough to be a name.
 */
function titleSuffix(title: string | null): string | null {
  const parts = title?.split(/\s+[|–—-]\s+/) ?? []
  const last = parts.length > 1 ? parts[parts.length - 1]!.split(',')[0]!.trim() : ''
  return last && last.length <= 60 && last.split(/\s+/).length <= 5 ? last : null
}

const originOf = (url: string | null) => {
  try {
    return url ? new URL(url).origin : null
  } catch {
    return null
  }
}

export function analyseRows(rows: Row[], crawledOrigins: string[]): SiteAnalysis {
  const n = rows.length
  const enough = (count: number) => count >= MIN_PAGES && count >= n * MAJORITY

  const siteName = mostCommon(rows.map((r) => r.site_name?.trim() || null))
  // Title suffixes count among the titles that have one: many pages carry a bare title ("Events", a product name).
  // The suffix they agree on is the brand when the home page's title carries it too, or a good share of all pages do.
  const suffixes = rows.map((r) => titleSuffix(r.title)).filter((s): s is string => s !== null)
  const suffix = mostCommon(suffixes)
  const home = rows.find((r) => /^https?:\/\/[^/]+\/?$/.test(r.url))
  const brandName =
    siteName && enough(siteName[1])
      ? siteName[0]
      : suffix && suffix[1] >= MIN_PAGES + 1 && suffix[1] >= suffixes.length * 0.6 && (titleSuffix(home?.title ?? null) === suffix[0] || suffix[1] >= n * 0.3)
        ? suffix[0]
        : null

  const canonical = mostCommon(rows.map((r) => originOf(r.canonical)))
  const publicOrigin = canonical && enough(canonical[1]) && !crawledOrigins.includes(canonical[0]) && canonical[0].startsWith('https://') ? canonical[0] : null

  const pageTypes: Partial<Record<PageType, number>> = {}
  const typed = rows.map((r) => ({ ...r, type: pageTypeOf(r.url, r.og_type, r.structured ?? []) }))
  for (const r of typed) pageTypes[r.type] = (pageTypes[r.type] ?? 0) + 1

  // The shortest contact address is the main contact page (/contact before /contact/press).
  const contact = typed.filter((r) => r.type === 'contact').sort((a, b) => a.url.length - b.url.length)[0] ?? null
  const contactEmail =
    mostCommon((contact?.emails ?? []).map((e) => e.toLowerCase()))?.[0] ??
    (() => {
      const pagesWith = mostCommon(rows.flatMap((r) => [...new Set((r.emails ?? []).map((e) => e.toLowerCase()))]))
      return pagesWith && pagesWith[1] >= MIN_PAGES ? pagesWith[0] : null
    })()

  return { brandName, publicOrigin, contactUrl: contact?.url ?? null, contactEmail, pageTypes }
}

export async function analyseSite(db: ProjectDb, crawledOrigins: string[]): Promise<SiteAnalysis> {
  const { rows } = await db.query<Row>(
    `SELECT d.normalized_url AS url, d.title, d.metadata->>'siteName' AS site_name, d.metadata->>'ogType' AS og_type,
            CASE WHEN jsonb_typeof(d.metadata->'structuredTypes') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(d.metadata->'structuredTypes')) END AS structured,
            d.metadata->>'canonicalUrl' AS canonical,
            ARRAY(SELECT m[1] FROM regexp_matches(left(d.body, 20000), '(${EMAIL_RE})', 'g') AS m LIMIT 20) AS emails
     FROM rag_documents d
     WHERE d.project_id = $1 AND d.source_type = 'website' AND d.status IN ('indexed', 'pending')
     ORDER BY d.id
     LIMIT ${MAX_PAGES_READ}`,
    [db.ctx.projectId],
  )
  return analyseRows(rows, crawledOrigins)
}

/** The name with "'s", or just "'" when the name ends in s. */
export const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`)

const CACHE_MS = 5 * 60_000
const cache = new Map<string, { at: number; analysis: SiteAnalysis }>()

/** analyseSite, kept for a few minutes per website. */
export async function siteAnalysisFor(db: ProjectDb, crawledOrigins: string[], now = Date.now()): Promise<SiteAnalysis> {
  const hit = cache.get(db.ctx.projectId)
  if (hit && now - hit.at < CACHE_MS) return hit.analysis
  const analysis = await analyseSite(db, crawledOrigins)
  cache.set(db.ctx.projectId, { at: now, analysis })
  return analysis
}

/**
 * Answer rules a kind of site needs, switched on by its pages: investor pages bring the finance rules (period, unit
 * and basis; no forecasts or advice), product pages the product rules (no invented specifications or prices).
 */
export type DomainRule = 'finance' | 'products'

export function domainRulesOf(pageTypes: SiteAnalysis['pageTypes']): DomainRule[] {
  return [...((pageTypes.investor ?? 0) > 0 ? (['finance'] as const) : []), ...((pageTypes.product ?? 0) > 0 ? (['products'] as const) : [])]
}

/** What the assistant can help with, phrased to follow "<brand>'s", from the page kinds the site has. */
const TOPICS: [PageType, string][] = [
  ['service', 'services'],
  ['product', 'products'],
  ['case_study', 'work'],
  ['team', 'team'],
  ['contact', 'contact details'],
  ['career', 'careers'],
  ['investor', 'investor information'],
  ['blog', 'news'],
  ['about', 'story'],
]
const MAX_TOPICS = 6

export function helpTopicsOf(pageTypes: SiteAnalysis['pageTypes']): string[] {
  return TOPICS.filter(([type]) => (pageTypes[type] ?? 0) > 0)
    .map(([, topic]) => topic)
    .slice(0, MAX_TOPICS)
}

/** First questions to offer before the visitor asks anything, from the page kinds the site has. */
const STARTERS: [PageType, (brand: string) => string][] = [
  ['service', (b) => `What services does ${b} offer?`],
  ['product', (b) => `What products does ${b} make?`],
  ['case_study', (b) => `What work has ${b} done for its clients?`],
  ['about', (b) => `What is ${possessive(b)} story?`],
  ['investor', (b) => `Where can I find ${possessive(b)} financial results?`],
  ['blog', (b) => `What's the latest news from ${b}?`],
  ['career', (b) => `Is ${b} hiring?`],
  ['contact', (b) => `How can I get in touch with ${b}?`],
]
const MAX_STARTERS = 4

export function starterQuestionsOf(pageTypes: SiteAnalysis['pageTypes'], brand: string): string[] {
  return STARTERS.filter(([type]) => (pageTypes[type] ?? 0) > 0)
    .map(([, q]) => q(brand))
    .slice(0, MAX_STARTERS)
}
