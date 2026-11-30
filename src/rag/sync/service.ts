import { generateWebhookSecret } from '../cms/webhookSignature'
import { seal } from '../crypto/aead'
import { getKeyRing } from '../crypto/keys'
import { audit } from '../db/repositories/audit'
import { setWebhookSecret } from '../db/repositories/cms'
import { ensureWebsiteSource } from '../db/repositories/crawl'
import { countRefreshRequests, getSiteSource } from '../db/repositories/sync'
import { getWebsite } from '../db/repositories/websites'
import { withPlatformTx } from '../db/tx'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'
import { MAX_EVENTS, MAX_QUEUED_URLS } from './webhook'

/** The page-update webhook of a website, for administrators (PLAN_V2 §10). The secret is stored encrypted and shown once. */

export type SiteWebhookView = {
  publicId: string
  webhookPath: string
  hasSecret: boolean
  /** URLs waiting for a refresh. */
  queued: number
  limits: { eventsPerRequest: number; queuedUrls: number }
}

export async function getSiteWebhook(admin: AdminContext, projectId: string): Promise<SiteWebhookView> {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    await ensureWebsiteSource(db, projectId)
    const source = (await getSiteSource(db, projectId))!
    return {
      publicId: source.publicId,
      webhookPath: `/api/v1/webhooks/sites/${source.publicId}`,
      hasSecret: source.hasSecret,
      queued: await countRefreshRequests(db, projectId),
      limits: { eventsPerRequest: MAX_EVENTS, queuedUrls: MAX_QUEUED_URLS },
    }
  })
}

/** Creates the webhook secret, or replaces it (the old one stops working at once). Returned once. */
export async function rotateSiteWebhookSecret(admin: AdminContext, projectId: string): Promise<string> {
  return withPlatformTx(admin, async (db) => {
    const website = await getWebsite(db, projectId, { forUpdate: true })
    if (!website) throw new ApiError('not_found', 'Website not found')
    if (website.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion')
    const sourceId = await ensureWebsiteSource(db, projectId)
    const source = (await getSiteSource(db, projectId))!
    const secret = generateWebhookSecret()
    const sealed = seal(getKeyRing(), secret, { projectId, table: 'rag_content_sources', column: 'webhook_secret_enc' })
    await setWebhookSecret(db, sourceId, { enc: sealed.ciphertext, kv: sealed.keyVersion })
    await audit(db, { action: source.hasSecret ? 'site.webhook_secret_rotate' : 'site.webhook_secret_create', targetType: 'content_source', targetId: source.publicId, projectId })
    return secret
  })
}
