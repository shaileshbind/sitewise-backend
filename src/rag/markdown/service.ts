import { strToU8, Zip, ZipDeflate } from 'fflate'

import { isExcluded, normalizeExclusion } from '../crawler/urls'
import { audit } from '../db/repositories/audit'
import { currentPages, deletePages, exportablePageUrls, getDocument, getPageVersion, listVersions, pageUrls, type ExportPage, type VersionSummary } from '../db/repositories/documents'
import { getWebsite, updateWebsite, type Website } from '../db/repositories/websites'
import { withPlatformTx } from '../db/tx'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'
import { markdownPath, uniqueMarkdownPaths, withFrontMatter } from './export'

/** Pages as Markdown for administrators (PLAN_V2 §7–8): one page or version, a whole website as a zip, exclusion rules. */

const asFile = (p: ExportPage) =>
  withFrontMatter(
    {
      clientId: p.clientId,
      websiteId: p.projectId,
      pageId: p.pageId,
      url: p.url,
      title: p.title,
      language: p.language,
      version: p.version,
      contentHash: p.contentHash,
      format: p.format,
      lastCrawledAt: p.fetchedAt,
      source: p.sourceType,
    },
    p.markdown,
  )

export async function pageMarkdown(admin: AdminContext, documentId: string, version: number | null): Promise<{ filename: string; content: string }> {
  return withPlatformTx(admin, async (db) => {
    const page = await getPageVersion(db, documentId, version)
    if (!page) throw new ApiError('not_found', version === null ? 'Page not found' : 'Version not found (it may have been pruned)')
    await audit(db, { action: 'page.download', targetType: 'page', targetId: documentId, projectId: page.projectId, details: { version: page.version } })
    const name = markdownPath(page.url).split('/').pop()!.replace(/\.md$/, '')
    return { filename: `${name}.v${page.version}.md`, content: asFile(page) }
  })
}

export async function pageVersions(admin: AdminContext, documentId: string): Promise<{ currentVersion: number; liveVersion: number | null; items: VersionSummary[] }> {
  return withPlatformTx(admin, async (db) => {
    const doc = await getDocument(db, documentId)
    if (!doc) throw new ApiError('not_found', 'Page not found')
    return { currentVersion: doc.currentVersion, liveVersion: doc.liveVersion, items: await listVersions(db, documentId) }
  })
}

const BATCH = 200

/**
 * Every page of a website as a zip of `.md` files (current versions, front matter included), streamed batch by
 * batch so a large site never sits in memory. Entry names come from markdownPath: no `..`, no absolute paths.
 */
export async function websiteMarkdownZip(admin: AdminContext, projectId: string): Promise<{ filename: string; stream: ReadableStream<Uint8Array> }> {
  const { website, pages } = await withPlatformTx(admin, async (db) => {
    const w = await getWebsite(db, projectId)
    if (!w) throw new ApiError('not_found', 'Website not found')
    const list = await exportablePageUrls(db, projectId)
    await audit(db, { action: 'website.markdown_export', targetType: 'website', targetId: projectId, projectId, details: { pages: list.length } })
    return { website: w, pages: list }
  })
  const withHost = pages.some((p) => new URL(p.url).hostname !== website.websiteHost)
  const paths = uniqueMarkdownPaths(pages, { withHost })
  const ids = pages.map((p) => p.pageId)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const zip = new Zip((err, chunk, final) => {
        if (err) return controller.error(err)
        controller.enqueue(chunk)
        if (final) controller.close()
      })
      try {
        for (let i = 0; i < ids.length; i += BATCH) {
          for (const page of await withPlatformTx(admin, (db) => currentPages(db, projectId, ids.slice(i, i + BATCH)))) {
            const entry = new ZipDeflate(paths.get(page.pageId)!, { level: 6 })
            entry.mtime = page.fetchedAt ? new Date(page.fetchedAt) : new Date('2000-01-01T00:00:00Z')
            zip.add(entry)
            entry.push(strToU8(asFile(page)), true)
          }
        }
        zip.end()
      } catch (err) {
        controller.error(err)
      }
    },
  })
  const slug = website.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'website'
  return { filename: `${slug}-markdown.zip`, stream }
}

/**
 * Replaces a website's exclusion rules (exact page URLs or path prefixes) and removes every page they match from the
 * index at once, with its versions and chunks. Crawls, page refreshes and the CMS connector skip excluded URLs from
 * then on; removing a rule brings the page back on the next crawl.
 */
export async function setExclusions(admin: AdminContext, projectId: string, raw: string[]): Promise<{ website: Website; removedPages: number }> {
  const rules: string[] = []
  for (const r of raw) {
    const n = normalizeExclusion(r)
    if (!n) throw new ApiError('invalid_request', `Not a page URL or a path starting with "/": ${r.slice(0, 100)}`, [{ path: 'patterns', message: 'invalid rule' }])
    if (!rules.includes(n)) rules.push(n)
  }
  if (rules.length > 100) throw new ApiError('invalid_request', 'At most 100 rules')
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion')
    const website = (await updateWebsite(db, projectId, { indexingConfig: { ...before.indexingConfig, excludePatterns: rules } }))!
    const matching = (await pageUrls(db, projectId)).filter((p) => isExcluded(p.url, rules)).map((p) => p.pageId)
    const removedPages = await deletePages(db, projectId, matching)
    await audit(db, { action: 'website.exclusions', targetType: 'website', targetId: projectId, projectId, details: { rules, removedPages } })
    return { website, removedPages }
  })
}
