import { crawlSchedule } from '@/rag/crawler/service'
import { getWebsite, type Website } from '@/rag/db/repositories/websites'
import { withPlatformTx, type PlatformDb } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { crawlRulesSchema, setCrawlRules } from '@/rag/websites/service'

type Params = { websiteId: string }

async function view(db: PlatformDb, website: Website) {
  return {
    sitemapUrls: website.indexingConfig.sitemapUrls ?? [],
    startUrls: website.indexingConfig.startUrls ?? [],
    allowedSubdomains: website.indexingConfig.allowedSubdomains ?? [],
    schedule: await crawlSchedule(db, website.projectId),
  }
}

/** Schedule, extra sitemaps, start pages and allowed subdomains (PLAN_V2 §10). */
export const GET = adminRoute<Params>('crawl-rules.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return withPlatformTx(admin, async (db) => {
    const website = await getWebsite(db, projectId)
    if (!website) throw new ApiError('not_found', 'Website not found')
    return { rules: await view(db, website) }
  })
})

export const PUT = adminRoute<Params>('crawl-rules.set', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, crawlRulesSchema, 32 * 1024)
  const website = await setCrawlRules(admin, projectId, input)
  return withPlatformTx(admin, async (db) => ({ website, rules: await view(db, website) }))
})
