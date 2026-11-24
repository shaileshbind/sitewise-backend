import { z } from 'zod'

import { inHostScope, type HostScope } from '../crawler/urls'

/**
 * Per-client CMS connection (section 7). Administrators map each public collection explicitly: nothing is indexed
 * unless it is listed here, and every URL a record produces must lie on the client's own website.
 */

const fieldPath = z
  .string()
  .max(200)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/, 'a field name or dot path, e.g. "content" or "hero.richText"')

export const cmsCollectionSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'a Payload collection slug'),
    titleField: fieldPath.default('title'),
    slugField: fieldPath.optional(),
    /** Rich text, blocks, textarea or HTML fields, flattened to text in this order. */
    bodyFields: z.array(fieldPath).min(1).max(20),
    /** Public URL of a record, e.g. "https://acme.com/blog/{slug}". {slug} and {id} are replaced (URL-encoded). */
    urlPattern: z.string().max(500).refine((v) => /\{(slug|id)\}/.test(v), 'must contain {slug} or {id}'),
    publishedAtField: fieldPath.optional(),
    languageField: fieldPath.optional(),
    /**
     * "status": the collection uses Payload drafts; only `_status: published` records are indexed (the default).
     * "always": the collection has no drafts and every record is public. Set only when that is true.
     */
    publication: z.enum(['status', 'always']).default('status'),
  })
  .strict()

export const cmsConfigSchema = z
  .object({
    /** The client's Payload server, e.g. https://cms.acme.com (no /api). */
    baseUrl: z.string().max(2048),
    /** Collection the read-only API key belongs to (Payload's `Authorization: <collection> API-Key <key>`). */
    authCollection: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('users'),
    collections: z
      .array(cmsCollectionSchema)
      .min(1)
      .max(20)
      .refine((cs) => new Set(cs.map((c) => c.slug)).size === cs.length, 'collection slugs must be unique'),
  })
  .strict()

export type CmsCollectionConfig = z.infer<typeof cmsCollectionSchema>
export type CmsConfig = z.infer<typeof cmsConfigSchema>

/** Every record URL must land on the client's website; a CMS can't point citations anywhere else. */
export function checkUrlPatterns(config: CmsConfig, site: HostScope): string[] {
  const problems: string[] = []
  for (const c of config.collections) {
    let url: URL
    try {
      url = new URL(c.urlPattern.replace(/\{(slug|id)\}/g, 'x'))
    } catch {
      problems.push(`${c.slug}: urlPattern is not an absolute URL`)
      continue
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push(`${c.slug}: urlPattern must be http(s)`)
    else if (!inHostScope(url.hostname, site)) problems.push(`${c.slug}: urlPattern must be on the client's website (${site.host})`)
  }
  return problems
}

/** Reads a dot path from a record; undefined when any step is missing. */
export function getPath(record: unknown, path: string): unknown {
  let cur: unknown = record
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

export function buildRecordUrl(pattern: string, record: { id: string; slug: string | null }): string | null {
  if (pattern.includes('{slug}') && !record.slug) return null
  const encodeSlug = (s: string) => s.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return pattern.replaceAll('{id}', encodeURIComponent(record.id)).replaceAll('{slug}', encodeSlug(record.slug ?? ''))
}
