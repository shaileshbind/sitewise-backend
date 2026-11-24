import { pauseCrawl } from '@/rag/crawler/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { crawlIdParam, parseParams } from '@/rag/http/params'

/** Stops after the tasks already running finish; pending URLs stay queued in the frontier. */
export const POST = adminRoute<{ crawlId: string }>('crawls.pause', async ({ params, admin }) => {
  const { crawlId } = parseParams(crawlIdParam, params)
  return { crawl: await withPlatformTx(admin, (db) => pauseCrawl(db, crawlId)) }
})
