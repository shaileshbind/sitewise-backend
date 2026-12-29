/**
 * Facts about a crawled page besides its text, read from the same DOM (no script runs): label/value panels
 * ("Industry: FMCG"), structured data (schema.org JSON-LD types and dates), and the kind of page. They are stored with
 * the page (rag_documents.metadata), and panels the main-content extraction dropped are added back to its text, so
 * a question like "which FMCG brands…" can find every page tagged FMCG.
 *
 * JSON-LD is used only for metadata, never as text: visitors don't see it, and hidden text is never indexed
 * (extract.ts).
 */

type El = {
  nodeType: number
  tagName: string
  textContent: string | null
  childNodes: ArrayLike<El>
  parentNode: El | null
  nextElementSibling?: El | null
  previousElementSibling?: El | null
  getAttribute: (name: string) => string | null
  setAttribute?: (name: string, value: string) => void
  querySelectorAll: (sel: string) => ArrayLike<El>
  remove?: () => void
}

export type Facet = { label: string; values: string[] }

export type PageType = 'home' | 'about' | 'service' | 'product' | 'case_study' | 'blog' | 'team' | 'contact' | 'career' | 'investor' | 'policy' | 'faq' | 'other'

export type StructuredData = { types: string[]; datePublished: string | null; dateModified: string | null }

const MAX_FACETS = 12
const MAX_FACET_VALUES = 8
const MAX_LABEL_CHARS = 40
const MAX_VALUE_CHARS = 60

const text = (n: { textContent: string | null }) => (n.textContent ?? '').replace(/\s+/g, ' ').trim()
const elementChildren = (n: El) => Array.from(n.childNodes).filter((c) => c.nodeType === 1)
const words = (s: string) => s.split(' ').filter(Boolean).length

/** A short label: a few words, not a sentence. A trailing colon is dropped. */
function asLabel(raw: string): string | null {
  const t = raw.replace(/\s*:\s*$/, '').trim()
  return t && t.length <= MAX_LABEL_CHARS && words(t) <= 4 && !/[.!?]$/.test(t) ? t : null
}

/**
 * Label/value panels in the page's main content:
 * - a label (heading or short text) and a list as the only two elements of their container
 *   (`<div><h2>Industry</h2><ul><li>FMCG</li></ul></div>`);
 * - `<dl>` term/description pairs;
 * - `<strong>Label:</strong> value` in one short paragraph.
 * At most 12 labels with 8 short values each; the same label twice merges its values.
 */
export function readFacets(root: El): Facet[] {
  const byLabel = new Map<string, Facet>()
  const add = (rawLabel: string, rawValues: string[]) => {
    const label = asLabel(rawLabel)
    const values = rawValues.map((v) => v.trim()).filter((v) => v && v.length <= MAX_VALUE_CHARS)
    if (!label || values.length === 0 || values.length > MAX_FACET_VALUES) return
    const key = label.toLowerCase()
    const facet = byLabel.get(key)
    if (facet) {
      for (const v of values) if (!facet.values.includes(v) && facet.values.length < MAX_FACET_VALUES) facet.values.push(v)
    } else if (byLabel.size < MAX_FACETS) byLabel.set(key, { label, values: [...new Set(values)] })
  }

  for (const list of Array.from(root.querySelectorAll('ul, ol'))) {
    const parent = list.parentNode
    if (!parent || parent.nodeType !== 1) continue
    const kids = elementChildren(parent)
    if (kids.length !== 2 || kids[1] !== list) continue
    const label = kids[0]!
    if (label.querySelectorAll('ul, ol, a').length > 0) continue
    const items = elementChildren(list).filter((li) => li.tagName.toLowerCase() === 'li')
    if (items.length === 0 || items.some((li) => li.querySelectorAll('ul, ol').length > 0)) continue
    add(text(label), items.map(text))
  }

  for (const dl of Array.from(root.querySelectorAll('dl'))) {
    let term: string | null = null
    let values: string[] = []
    for (const child of elementChildren(dl)) {
      const tag = child.tagName.toLowerCase()
      if (tag === 'dt') {
        if (term) add(term, values)
        term = text(child)
        values = []
      } else if (tag === 'dd' && term) values.push(text(child))
    }
    if (term) add(term, values)
  }

  for (const strong of Array.from(root.querySelectorAll('p > strong:first-child, p > b:first-child'))) {
    const label = text(strong)
    const para = strong.parentNode!
    if (!label.endsWith(':')) continue
    const rest = text(para).slice(label.length).trim()
    if (rest && rest.length <= MAX_VALUE_CHARS * 2) add(label, rest.split(/\s*[,|]\s*/))
  }
  return [...byLabel.values()]
}

/** Facet lines ("Industry: FMCG") for the facets whose values the page's text doesn't already show. */
export function missingFacetLines(facets: Facet[], pageText: string): string[] {
  const t = pageText.toLowerCase()
  return facets.filter((f) => !f.values.every((v) => t.includes(v.toLowerCase()))).map((f) => `${f.label}: ${f.values.join(', ')}`)
}

/**
 * Cloudflare's email obfuscation: the address is written hex-encoded (XOR with the first byte) in `data-cfemail`,
 * or in a `/cdn-cgi/l/email-protection#…` link, and a script shows it in the browser. No script runs here, so the page
 * would read "[email protected]". The decoded address is what visitors see.
 */
export function decodeCloudflareEmail(hex: string): string | null {
  if (!/^(?:[0-9a-f]{2}){2,200}$/i.test(hex)) return null
  const key = parseInt(hex.slice(0, 2), 16)
  let out = ''
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key)
  return /^[^\s@<>]{1,64}@[^\s@<>]{1,255}$/.test(out) ? out : null
}

export function revealCloudflareEmails(root: El): void {
  for (const el of Array.from(root.querySelectorAll('[data-cfemail]'))) {
    const email = decodeCloudflareEmail(el.getAttribute('data-cfemail') ?? '')
    if (email) el.textContent = email
  }
  for (const a of Array.from(root.querySelectorAll('a[href*="/cdn-cgi/l/email-protection"]'))) {
    const email = decodeCloudflareEmail((a.getAttribute('href') ?? '').split('#')[1] ?? '')
    if (!email) continue
    a.setAttribute?.('href', `mailto:${email}`)
    if (/email\s*protected/i.test(text(a))) a.textContent = email
  }
}

/** "0", "0+", "0%", "₹0 Cr", "$0M", "0 Lakh+": a number at zero with an optional currency before and unit after. */
const COUNTER_RE = /^((?:[₹$€£¥]|rs\.?|inr|usd|eur)\s?)?0+(?:[.,]0+)?(\s?(?:%|\+|[kmb]|cr|crores?|lakhs?|mn|bn|million|billion|x)\+?)?$/i
const COUNTER_ATTRS = ['data-target', 'data-count', 'data-value', 'data-to', 'data-end', 'data-number', 'data-countup', 'data-final']
const NUMBER_NEAR_RE = /["']?(?:title|value|count|number|stat|figure|counter|end|to|target|amount|metric|num)["']?\s*:\s*["']?(\d[\d,.]*)/gi
const STAT_TAGS = 'p, span, div, strong, b, em, h2, h3, h4, h5, h6, dt, dd, li'

/** The words next to a number that say what it counts ("Countries with Active Presence"). */
function counterLabel(el: El): string | null {
  for (const candidate of [el.nextElementSibling, el.previousElementSibling, el.parentNode?.nextElementSibling]) {
    const t = candidate ? text(candidate) : ''
    if (t && t.length <= 160 && words(t) >= 2 && !/^\d/.test(t)) return t
  }
  return null
}

/** The number a page's own data gives next to a label (a component's props, e.g. {"title":"43","description":label}). */
function numberNear(data: string, label: string): string | null {
  const at = data.indexOf(label.slice(0, 60))
  if (at < 0) return null
  const firstNumber = (s: string, labelAt: number) => {
    let best: { value: string; distance: number } | null = null
    for (const m of s.matchAll(NUMBER_NEAR_RE)) {
      const value = m[1]!.replace(/[.,]$/, '')
      const distance = Math.abs((m.index ?? 0) - labelAt)
      if (Number(value.replace(/,/g, '')) > 0 && (!best || distance < best.distance)) best = { value, distance }
    }
    return best?.value ?? null
  }
  // The label's own object first ({"title":"43","description":label}), then the text around it.
  const open = data.lastIndexOf('{', at)
  const close = data.indexOf('}', at)
  if (open >= 0 && close > at && at - open <= 400 && close - at <= 400) {
    const own = firstNumber(data.slice(open, close), at - open)
    if (own) return own
  }
  return firstNumber(data.slice(Math.max(0, at - 400), at + 400), Math.min(400, at))
}

/**
 * Animated counters ("0 Countries with Active Presence") are rendered at their first frame, 0, and count up in the
 * browser. The real number is usually on the element (data-target, data-count…) or in the page's own data next to
 * the same label; that number replaces the 0. A counter whose number can't be found is removed: a stored 0 would be
 * a wrong fact. Only a number-only element beside a label counts as a counter.
 */
export function restoreCounters(root: El, pageData: string): void {
  for (const el of Array.from(root.querySelectorAll(STAT_TAGS))) {
    // Text only, or text with inline marks such as a currency symbol in its own <span>.
    if (Array.from(el.childNodes).some((c) => c.nodeType === 1 && !/^(?:span|sup|sub|small|b|strong|i|em)$/i.test(c.tagName))) continue
    const m = COUNTER_RE.exec(text(el).replace(/\s+/g, ' '))
    if (!m) continue
    const label = counterLabel(el)
    if (!label) continue
    const fromAttribute = [el, el.parentNode]
      .flatMap((x) => COUNTER_ATTRS.map((a) => x?.getAttribute(a) ?? null))
      .find((v) => v !== null && /^\d[\d,.]*$/.test(v.trim()) && Number(v.replace(/,/g, '')) > 0)
    const value = fromAttribute?.trim() ?? numberNear(pageData, label)
    if (value) el.textContent = `${m[1] ?? ''}${value}${m[2] ?? ''}`
    else el.remove?.()
  }
}

/** Inline script text with JSON escaping undone, where a page's components keep their data. */
export function pageDataOf(doc: { querySelectorAll: (sel: string) => ArrayLike<El> }): string {
  return Array.from(doc.querySelectorAll('script:not([src])'), (s) => s.textContent ?? '')
    .join('\n')
    .replace(/\\+(["'])/g, '$1')
    .replace(/\\u0026/g, '&')
}

const PLACEHOLDER_TITLE_RE =
  /^(?:dumm+y+(?: (?:text|page|post|article|news|content))?|test(?:ing)?(?: (?:article|page|post|blog|news|entry|content))?|lorem ipsum.*|placeholder|untitled(?: page)?|sample (?:article|page|post)|asdf+|qwerty|xyz+)$/

/**
 * A CMS test entry published by mistake ("Dummyyy", "test-article", "Lorem ipsum"): never indexed, and removed from
 * the index if it was. Judged by the title only, which a real page never sets to these.
 */
export function isPlaceholderTitle(title: string | null): boolean {
  const t = (title ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  return PLACEHOLDER_TITLE_RE.test(t)
}

/**
 * Whether a link leads to a CMS test entry, by the last part of its address ("/news/dummyyyyyy"). "/testing" alone
 * doesn't count: unlike a page titled "Testing", its address may well be a real page about testing.
 */
export function isPlaceholderSlug(href: string | null): boolean {
  const slug = (href ?? '').split(/[?#]/)[0]!.split('/').filter(Boolean).pop() ?? ''
  return !/^test(?:ing)?$/i.test(slug) && isPlaceholderTitle(slug)
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?'
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?'
const LEAD = '^(?:(?:published|posted|updated)(?: on)?:?\\s+)?'
const DAY_FIRST_RE = new RegExp(`${LEAD}${DAY}\\s+${MONTH},?\\s+(\\d{4})$`, 'i')
const MONTH_FIRST_RE = new RegExp(`${LEAD}${MONTH}\\s+${DAY},?\\s+(\\d{4})$`, 'i')
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/

/** A text that is a date and nothing else, as YYYY-MM-DD. "05/06/2026" is left out: its order can't be known. */
export function parseDateText(raw: string): string | null {
  const t = raw.replace(/\s+/g, ' ').trim()
  if (t.length > 40) return null
  const iso = ISO_RE.exec(t)
  const dayFirst = DAY_FIRST_RE.exec(t)
  const monthFirst = MONTH_FIRST_RE.exec(t)
  const monthOf = (name: string) => MONTH_NAMES.indexOf(name.slice(0, 3).toLowerCase()) + 1
  const parts = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : dayFirst
      ? [Number(dayFirst[3]), monthOf(dayFirst[2]!), Number(dayFirst[1])]
      : monthFirst
        ? [Number(monthFirst[3]), monthOf(monthFirst[1]!), Number(monthFirst[2])]
        : null
  if (!parts) return null
  const [y, m, d] = parts as [number, number, number]
  const date = new Date(Date.UTC(y, m - 1, d))
  return y >= 1990 && y <= 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null
}

/**
 * The date an article shows with its title. Many sites print it on the page and nowhere in the metadata, and without
 * it "latest news" can't tell new from old. Read between the start of the content and the first heading after the
 * <h1>, never from links (cards of other articles); two different dates there mean a listing, so none is taken.
 */
export function readVisibleDate(root: El): string | null {
  const dates = new Set<string>()
  let titleSeen = false
  let done = false
  const visit = (node: El) => {
    for (const child of Array.from(node.childNodes)) {
      if (done) return
      if (child.nodeType !== 1) continue
      const tag = child.tagName.toLowerCase()
      if (tag === 'a') continue
      if (tag === 'h1') {
        titleSeen = true
        continue
      }
      if (/^h[2-6]$/.test(tag)) {
        if (titleSeen) done = true
        continue
      }
      const date = tag === 'time' ? (parseDateText(child.getAttribute('datetime') ?? '') ?? parseDateText(text(child))) : elementChildren(child).length === 0 ? parseDateText(text(child)) : null
      if (date) dates.add(date)
      else visit(child)
    }
  }
  visit(root)
  return titleSeen && dates.size === 1 ? [...dates][0]! : null
}

/** Types and dates from the page's schema.org JSON-LD blocks (read before scripts are removed). */
export function readStructuredData(doc: { querySelectorAll: (sel: string) => ArrayLike<El> }): StructuredData {
  const types = new Set<string>()
  let datePublished: string | null = null
  let dateModified: string | null = null
  const visit = (node: unknown, depth: number) => {
    if (depth > 6 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const n of node.slice(0, 100)) visit(n, depth + 1)
      return
    }
    const o = node as Record<string, unknown>
    for (const t of [o['@type']].flat()) if (typeof t === 'string' && t.length <= 60) types.add(t)
    if (!datePublished && typeof o.datePublished === 'string') datePublished = o.datePublished.slice(0, 40)
    if (!dateModified && typeof o.dateModified === 'string') dateModified = o.dateModified.slice(0, 40)
    if (o['@graph']) visit(o['@graph'], depth + 1)
  }
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).slice(0, 20)) {
    try {
      visit(JSON.parse(script.textContent ?? ''), 0)
    } catch {
      // Malformed JSON-LD is common; it only costs this page's metadata.
    }
  }
  return { types: [...types].slice(0, 20), datePublished, dateModified }
}

const PATH_TYPES: [PageType, RegExp][] = [
  ['contact', /^(contact|contact-us|get-in-touch|locations?|offices?)$/],
  ['team', /^(team|our-team|people|leadership|management|founders?|board(-of-directors)?)$/],
  ['career', /^(careers?|jobs?|join-us|work-with-us|vacancies|openings)$/],
  ['investor', /^(investors?|investor-[a-z-]+|shareholders?|financials?|annual-reports?)$/],
  ['policy', /^(privacy|privacy-policy|terms|terms-and-conditions|terms-of-use|cookies?|cookie-policy|disclaimer|legal|refund-policy)$/],
  ['faq', /^(faqs?|help)$/],
  ['case_study', /^(work|case-stud(y|ies)|portfolio|projects?|success-stories)$/],
  ['blog', /^(blogs?|post|posts|news|articles?|insights|press|press-releases|stories|media|media-[a-z-]+|events?)$/],
  ['service', /^(services?|solutions?|what-we-do|capabilities|offerings?)$/],
  ['product', /^(products?|shop|store|catalog(ue)?|range)$/],
  ['about', /^(about|about-us|who-we-are|our-story|company|overview)$/],
]

/**
 * The kind of page, for list questions and answers that suggest a next step: from its address (the first path
 * segment that names a kind, e.g. /work/… → case study), then its structured data and Open Graph type.
 */
export function pageTypeOf(url: string, ogType: string | null, structuredTypes: string[]): PageType {
  let segments: string[]
  try {
    segments = new URL(url).pathname.toLowerCase().split('/').filter(Boolean)
  } catch {
    return 'other'
  }
  if (segments.length === 0) return 'home'
  for (const segment of segments) for (const [type, re] of PATH_TYPES) if (re.test(segment)) return type
  const types = structuredTypes.map((t) => t.toLowerCase())
  if (types.includes('faqpage')) return 'faq'
  if (types.includes('contactpage')) return 'contact'
  if (types.some((t) => ['article', 'blogposting', 'newsarticle'].includes(t)) || ogType === 'article') return 'blog'
  return 'other'
}
