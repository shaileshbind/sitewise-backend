import { rotateWebhookSecret } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { jsonResponse } from '@/rag/http/route'

/** New webhook secret, shown once. The old one stops working immediately: update the client CMS right away. */
export const POST = adminRoute<{ websiteId: string }>('cms.rotate-secret', async ({ params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return jsonResponse({ webhookSecret: await rotateWebhookSecret(admin, projectId) }, { status: 201, requestId })
})
