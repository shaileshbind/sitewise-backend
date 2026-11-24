import { z } from 'zod'

import { getCrawlJobAdmin, listFrontier } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { crawlIdParam, parseParams } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

const query = z
  .object({
    status: z.enum(['pending', 'fetching', 'done', 'unchanged', 'skipped', 'failed', 'blocked', 'gone']).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict()

/** Discovered, processed and failed URLs of a crawl, with HTTP status and reason. */
export const GET = adminRoute<{ crawlId: string }>('crawls.urls', async ({ req, params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  const q = parseOr400(query, searchParamsObject(req))
  return withPlatformTx(admin, async (db) => {
    if (!(await getCrawlJobAdmin(db, crawlId))) throw new ApiError('not_found', 'Crawl not found')
    const { items, total } = await listFrontier(db, crawlId, { status: q.status, limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
    return { items, total, page: q.page, pageSize: q.pageSize }
  })
})
