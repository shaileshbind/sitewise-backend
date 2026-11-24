import { resumeCrawl } from '@/rag/crawler/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { crawlIdParam, parseParams } from '@/rag/http/params'

/** Picks up where it stopped: pending URLs are re-enqueued. */
export const POST = adminRoute<{ crawlId: string }>('crawls.resume', async ({ params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  return { crawl: await withPlatformTx(admin, (db) => resumeCrawl(db, crawlId)) }
})
