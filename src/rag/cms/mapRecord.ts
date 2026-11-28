import { createHash } from 'node:crypto'

import { inHostScope, isExcluded, normalizeCrawlUrl, type HostScope } from '../crawler/urls'
import { buildRecordUrl, getPath, type CmsCollectionConfig } from './config'
import { flattenFields, scalarText } from './richText'

/** One CMS record → the fields of a rag_documents row, or the reason it is not indexed. */

export type MappedRecord =
  | {
      ok: true
      recordId: string
      title: string | null
      url: string
      language: string | null
      body: string
      metadata: Record<string, unknown>
      contentHash: Buffer
    }
  | { ok: false; recordId: string; reason: 'unpublished' | 'no_url' | 'url_outside_site' | 'no_content' | 'excluded' }

const MIN_CONTENT_CHARS = 20

export function mapRecord(record: Record<string, unknown> & { id: string | number }, c: CmsCollectionConfig, site: HostScope & { exclude?: readonly string[] }): MappedRecord {
  const recordId = String(record.id)
  if (c.publication === 'status' && record._status !== 'published') return { ok: false, recordId, reason: 'unpublished' }

  const slug = c.slugField ? scalarText(getPath(record, c.slugField), 500) : null
  const built = buildRecordUrl(c.urlPattern, { id: recordId, slug })
  if (!built) return { ok: false, recordId, reason: 'no_url' }
  const url = normalizeCrawlUrl(built)
  if (!url) return { ok: false, recordId, reason: 'no_url' }
  if (!inHostScope(new URL(url).hostname, site)) return { ok: false, recordId, reason: 'url_outside_site' }
  if (isExcluded(url, site.exclude)) return { ok: false, recordId, reason: 'excluded' }

  const title = scalarText(getPath(record, c.titleField))
  const body = flattenFields(c.bodyFields.map((f) => getPath(record, f)))
  if ((title?.length ?? 0) + body.length < MIN_CONTENT_CHARS) return { ok: false, recordId, reason: 'no_content' }

  const language = c.languageField ? scalarText(getPath(record, c.languageField), 35) : null
  const publishedAt = c.publishedAtField ? scalarText(getPath(record, c.publishedAtField), 64) : null
  const updatedAt = scalarText(record.updatedAt, 64)
  // The URL is part of the hash: a slug change re-indexes the record so stored citations follow the new URL.
  const contentHash = createHash('sha256').update(`${title ?? ''}\n${url}\n${body}`, 'utf8').digest()
  return {
    ok: true,
    recordId,
    title,
    url,
    language,
    body,
    metadata: { collection: c.slug, slug, publishedAt, updatedAt },
    contentHash,
  }
}
