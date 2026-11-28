import { z } from 'zod'

import { startCrawl } from '@/rag/crawler/service'
import { getWebsite } from '@/rag/db/repositories/websites'
import { listCrawlJobs } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'

type Params = { websiteId: string }

/** full: refetch every page (unchanged content is still skipped by hash); incremental: conditional requests + sitemap lastmod. */
const startBody = z.object({ kind: z.enum(['full', 'incremental']).default('incremental') }).strict()

export const GET = adminRoute<Params>('crawls.list', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    return { items: await listCrawlJobs(db, projectId, 50) }
  })
})

export const POST = adminRoute<Params>('crawls.start', async ({ req, params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { kind } = await readJson(req, startBody, 1024)
  const crawl = await withPlatformTx(admin, (db) => startCrawl(db, projectId, kind))
  return jsonResponse({ crawl }, { status: 201, requestId })
})
