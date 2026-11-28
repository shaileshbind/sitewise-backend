import { z } from 'zod'

import { open as openSealed } from '../crypto/aead'
import { getKeyRing } from '../crypto/keys'
import { appendAudit } from '../db/repositories/audit'
import { enqueueSyncRequest, findSourceForWebhook, recordNonce } from '../db/repositories/cms'
import { withAuthTx, withProjectTx } from '../db/tx'
import { ApiError } from '../http/errors'
import { auditAllowed, consumeRateLimit } from '../http/rateLimit'
import { log } from '../logging/logger'
import { createProjectContext, type RequestMeta } from '../tenancy/context'
import { cmsConfigSchema } from './config'
import { verifyWebhook } from './webhookSignature'

/**
 * Surface C: the client CMS tells us a record changed. Authenticated by the per-source HMAC signature, not by any
 * ID in the request. The body is only a hint (collection, ID, operation): it is never stored or indexed; the worker
 * re-reads the record from the CMS. Every refusal looks the same to the caller.
 */

const bodySchema = z
  .object({
    collection: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    id: z.union([z.string().min(1).max(100), z.number().int()]).transform(String),
    operation: z.enum(['create', 'update', 'delete']),
    /** Random per event (the reference hook sends one), so repeated genuine events don't look like replays. */
    nonce: z.string().max(64).optional(),
  })
  .strict()

export const WEBHOOK_MAX_BYTES = 4 * 1024
const PER_SOURCE_LIMIT = { limit: 600, windowSeconds: 60 }

export type WebhookOutcome = 'queued' | 'ignored'

export async function acceptWebhook(
  publicId: string,
  headers: { timestamp: string | null; signature: string | null },
  rawBody: string,
  meta: RequestMeta,
): Promise<WebhookOutcome> {
  const refuse = () => new ApiError('unauthorized', 'Invalid webhook signature')
  if (!z.uuid().safeParse(publicId).success) throw refuse()

  const source = await withAuthTx((db) => findSourceForWebhook(db, publicId))
  if (!source?.secretEnc || source.secretKv === null) throw refuse()

  const secret = openSealed(getKeyRing(), { ciphertext: source.secretEnc, keyVersion: source.secretKv }, {
    projectId: source.projectId,
    table: 'rag_content_sources',
    column: 'webhook_secret_enc',
  })
  const check = verifyWebhook(secret, headers, rawBody)
  if (!check.ok) {
    if (!(await auditAllowed(`webhook:${source.id}:rejected`))) {
      log.warn('cms.webhook_rejected (audit rows throttled)', { sourceId: source.id, projectId: source.projectId, reason: check.reason })
      throw refuse()
    }
    await withAuthTx((db) =>
      appendAudit(db, { actorType: 'anonymous', actorId: null }, meta, {
        action: 'cms.webhook_rejected',
        targetType: 'cms_source',
        targetId: publicId,
        projectId: source.projectId,
        details: { reason: check.reason },
      }),
    )
    throw refuse()
  }

  const rl = await consumeRateLimit(`webhook:${source.id}`, PER_SOURCE_LIMIT.limit, PER_SOURCE_LIMIT.windowSeconds)
  if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(JSON.parse(rawBody))
  } catch {
    throw new ApiError('invalid_request', 'Body must be {"collection","id","operation"}')
  }

  const ctx = createProjectContext({ projectId: source.projectId, actor: { type: 'system', job: 'cms.webhook' }, scopes: [], meta })
  return withProjectTx(ctx, async (db) => {
    // Replay protection: each signature is accepted once.
    if (!(await recordNonce(db, source.id, check.nonce))) throw refuse()
    // Accepted but dropped: disabled source, website or client not indexable, or a collection this client doesn't index.
    const config = cmsConfigSchema.safeParse(source.config)
    if (!source.enabled || !source.indexable || !config.success || !config.data.collections.some((c) => c.slug === body.collection)) return 'ignored'
    await enqueueSyncRequest(db, source.id, body.collection, body.id)
    return 'queued'
  })
}
