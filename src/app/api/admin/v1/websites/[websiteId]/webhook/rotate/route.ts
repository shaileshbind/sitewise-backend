import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { jsonResponse } from '@/rag/http/route'
import { rotateSiteWebhookSecret } from '@/rag/sync/service'

/** Creates or replaces the webhook secret, shown once. A replaced secret stops working at once. */
export const POST = adminRoute<{ websiteId: string }>('site-webhook.rotate', async ({ params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return jsonResponse({ webhookSecret: await rotateSiteWebhookSecret(admin, projectId) }, { status: 201, requestId })
})
