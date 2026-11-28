import { getWebsite } from '@/rag/db/repositories/websites'
import { websiteUsage } from '@/rag/db/repositories/stats'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'

/** This month's searches, quota counters and AI usage for one website. */
export const GET = adminRoute<{ websiteId: string }>('websites.usage', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    return websiteUsage(db, projectId)
  })
})
