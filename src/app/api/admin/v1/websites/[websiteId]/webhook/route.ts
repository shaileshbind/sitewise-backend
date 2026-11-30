import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { getSiteWebhook } from '@/rag/sync/service'

/** The website's page-update webhook: its URL path, whether a secret exists, and how many URLs are waiting. */
export const GET = adminRoute<{ websiteId: string }>('site-webhook.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { webhook: await getSiteWebhook(admin, projectId) }
})
