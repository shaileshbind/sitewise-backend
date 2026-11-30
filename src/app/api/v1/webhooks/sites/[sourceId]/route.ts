import { jsonResponse, readRawBody, route } from '@/rag/http/route'
import { acceptSiteWebhook, SITE_WEBHOOK_MAX_BYTES } from '@/rag/sync/webhook'

/**
 * POST /api/v1/webhooks/sites/:sourceId: a website reports pages that were created, updated or deleted (signed; see
 * docs/integration/site-webhooks.md). Returns 202 with a result per URL; the pages are fetched in the background.
 */
export const POST = route<{ sourceId: string }>({ name: 'site.webhook', ipLimit: { limit: 600, windowSeconds: 60 } }, async ({ req, params, requestId, ip }) => {
  const raw = await readRawBody(req, SITE_WEBHOOK_MAX_BYTES)
  const result = await acceptSiteWebhook(
    params.sourceId,
    { timestamp: req.headers.get('x-rag-timestamp'), signature: req.headers.get('x-rag-signature') },
    raw,
    { requestId, ip },
  )
  return jsonResponse({ accepted: true, ...result }, { status: 202, requestId })
})
