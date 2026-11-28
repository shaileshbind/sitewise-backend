import { z } from 'zod'

import { startCrawl } from '@/rag/crawler/service'
import { getClient } from '@/rag/db/repositories/clients'
import { listCrawlJobs } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'

type Params = { projectId: string }

/** full: refetch every page (unchanged content is still skipped by hash); incremental: conditional requests + sitemap lastmod. */
const startBody = z.object({ kind: z.enum(['full', 'incremental']).default('incremental') }).strict()

export const GET = adminRoute<Params>('crawls.list', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, projectId))) throw new ApiError('not_found', 'Client not found')
    return { items: await listCrawlJobs(db, projectId, 50) }
  })
})

export const POST = adminRoute<Params>('crawls.start', async ({ req, params, admin, requestId }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const { kind } = await readJson(req, startBody, 1024)
  const crawl = await withPlatformTx(admin, (db) => startCrawl(db, projectId, kind))
  return jsonResponse({ crawl }, { status: 201, requestId })
})
