import { acceptWebhook, WEBHOOK_MAX_BYTES } from '@/rag/cms/webhook'
import { jsonResponse, readRawBody, route } from '@/rag/http/route'

/**
 * POST /api/v1/webhooks/payload/:sourceId: a client CMS reports that a record changed (signed; see
 * docs/rag/CMS_CONNECTOR.md). Returns 202 once the change is queued; indexing happens in the background.
 */
export const POST = route<{ sourceId: string }>({ name: 'cms.webhook', ipLimit: { limit: 1200, windowSeconds: 60 } }, async ({ req, params, requestId, ip }) => {
  const raw = await readRawBody(req, WEBHOOK_MAX_BYTES)
  const outcome = await acceptWebhook(
    params.sourceId,
    { timestamp: req.headers.get('x-rag-timestamp'), signature: req.headers.get('x-rag-signature') },
    raw,
    { requestId, ip },
  )
  return jsonResponse({ accepted: true, outcome }, { status: 202, requestId })
})
