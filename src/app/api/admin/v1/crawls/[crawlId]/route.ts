import { getCrawlJobAdmin } from '@/rag/db/repositories/crawl'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { crawlIdParam, parseParams } from '@/rag/http/params'

/** Job state and progress counters (total, processed, unchanged, failed, skipped). */
export const GET = adminRoute<{ crawlId: string }>('crawls.get', async ({ params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  const crawl = await withPlatformTx(admin, (db) => getCrawlJobAdmin(db, crawlId))
  if (!crawl) throw new ApiError('not_found', 'Crawl not found')
  return { crawl }
})
