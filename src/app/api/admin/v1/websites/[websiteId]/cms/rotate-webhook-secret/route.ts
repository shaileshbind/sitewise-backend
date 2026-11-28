import { rotateWebhookSecret } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { jsonResponse } from '@/rag/http/route'

/** New webhook secret, shown once. The old one stops working immediately: update the client CMS right away. */
export const POST = adminRoute<{ projectId: string }>('cms.rotate-secret', async ({ params, admin, requestId }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return jsonResponse({ webhookSecret: await rotateWebhookSecret(admin, projectId) }, { status: 201, requestId })
})
