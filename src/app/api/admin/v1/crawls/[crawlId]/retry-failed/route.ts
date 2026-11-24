import { retryFailedUrls } from '@/rag/crawler/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { crawlIdParam, parseParams } from '@/rag/http/params'

/** Re-opens a finished crawl and fetches its failed URLs again. */
export const POST = adminRoute<{ crawlId: string }>('crawls.retry-failed', async ({ params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  return { crawl: await withPlatformTx(admin, (db) => retryFailedUrls(db, crawlId)) }
})
