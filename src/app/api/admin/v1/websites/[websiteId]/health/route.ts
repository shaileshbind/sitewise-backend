import { healthFor } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'

/** Index health: pages by status, stale and failed pages with reasons, last and next crawl, verification. */
export const GET = adminRoute<{ websiteId: string }>('websites.health', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return healthFor(admin, projectId)
})
