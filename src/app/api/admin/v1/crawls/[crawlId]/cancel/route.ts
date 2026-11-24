import { cancelCrawl } from '@/rag/crawler/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { crawlIdParam, parseParams } from '@/rag/http/params'

/** Ends the crawl; URLs not yet fetched are marked skipped. Data already indexed is kept. */
export const POST = adminRoute<{ crawlId: string }>('crawls.cancel', async ({ params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  return { crawl: await withPlatformTx(admin, (db) => cancelCrawl(db, crawlId)) }
})
