import type { Website } from '../db/repositories/websites'
import { domainRulesOf, helpTopicsOf, possessive, starterQuestionsOf, type DomainRule, type SiteAnalysis } from './siteAnalysis'

export { possessive }

/**
 * Who the assistant speaks for: everything the replies and prompts name. Each value is the administrator's setting
 * when there is one, else what the website's own pages say (siteAnalysis.ts), else a neutral default. Nothing here
 * is specific to one client: a new website needs no setup beyond its crawl.
 */
export type SiteProfile = {
  /** The business's name, as visitors know it. */
  brandName: string
  /** What the assistant calls itself. */
  assistantName: string
  tone: string | null
  contactUrl: string | null
  contactEmail: string | null
  helpTopics: string[]
  /** Questions to offer before the visitor asks anything. */
  starterQuestions: string[]
  /** Where source links point (see publicUrlOf), or undefined for the crawled addresses. */
  publicBaseUrl: string | undefined
  /** The widget's language (BCP 47): fixed replies use it. */
  language: string
  /** Answer rules for the kind of site (finance, products), from its pages. */
  domainRules: DomainRule[]
}

const DEFAULT_ASSISTANT_NAME = 'Site assistant'

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

const NOTHING_FOUND: SiteAnalysis = { brandName: null, publicOrigin: null, contactUrl: null, contactEmail: null, pageTypes: {} }

export function siteProfile(site: Pick<Website, 'name' | 'aiConfig' | 'widgetConfig' | 'indexingConfig'>, found: SiteAnalysis = NOTHING_FOUND): SiteProfile {
  const w = site.widgetConfig
  const brandName = oneLine(w.brandName) || found.brandName || oneLine(site.name)
  const publicBaseUrl = site.indexingConfig.publicBaseUrl ?? found.publicOrigin ?? undefined
  return {
    brandName,
    assistantName: w.assistantName && w.assistantName !== DEFAULT_ASSISTANT_NAME ? oneLine(w.assistantName) : `${possessive(brandName)} AI assistant`,
    tone: site.aiConfig.tone ? oneLine(site.aiConfig.tone) : null,
    contactUrl: w.contactUrl ?? (found.contactUrl ? publicUrlOf(found.contactUrl, null, publicBaseUrl) : null),
    contactEmail: w.contactEmail ?? found.contactEmail,
    helpTopics: w.helpTopics.length ? w.helpTopics : helpTopicsOf(found.pageTypes),
    starterQuestions: w.suggestedQuestions.length ? w.suggestedQuestions : starterQuestionsOf(found.pageTypes, brandName),
    publicBaseUrl,
    language: w.language,
    domainRules: domainRulesOf(found.pageTypes),
  }
}

/**
 * The address a visitor should open for a crawled page. Without a public base URL, the crawled address itself. With
 * one, the page's canonical URL when it is on the public origin (the page says where it lives), else the same path
 * on the public origin.
 */
export function publicUrlOf(sourceUrl: string, canonicalUrl: string | null | undefined, publicBaseUrl: string | undefined): string {
  if (!publicBaseUrl) return sourceUrl
  try {
    const base = new URL(publicBaseUrl)
    if (canonicalUrl) {
      const c = new URL(canonicalUrl)
      if (c.origin === base.origin) return c.toString()
    }
    const u = new URL(sourceUrl)
    return new URL(`${u.pathname}${u.search}`, base).toString()
  } catch {
    return sourceUrl
  }
}
