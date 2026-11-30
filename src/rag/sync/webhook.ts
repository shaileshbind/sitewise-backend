import { z } from 'zod'

import { verifyWebhook } from '../cms/webhookSignature'
import { isExcluded, looksLikeNonHtml, normalizeCrawlUrl, inHostScope, websiteScope } from '../crawler/urls'
import { open as openSealed } from '../crypto/aead'
import { getKeyRing } from '../crypto/keys'
import { appendAudit } from '../db/repositories/audit'
import { recordNonce } from '../db/repositories/cms'
import { enqueueRefreshes, findSiteSourceForWebhook, type RefreshEvent } from '../db/repositories/sync'
import { canCrawl, getOwnWebsite } from '../db/repositories/websites'
import { withAuthTx, withProjectTx } from '../db/tx'
import { ApiError } from '../http/errors'
import { auditAllowed, consumeRateLimit } from '../http/rateLimit'
import { log } from '../logging/logger'
import { createProjectContext, type RequestMeta } from '../tenancy/context'

/**
 * Site webhooks (PLAN_V2 §10, ADR-048): any website stack tells us a page was created, updated or deleted. Signed
 * like the CMS webhook (X-Rag-Timestamp, X-Rag-Signature: v1=HMAC-SHA-256(secret, timestamp + "." + body), ±300 s,
 * each signature once). The body names URLs only; it is never stored as content. Each URL is checked against the
 * website's own scope and exclusion rules, then queued: the worker fetches the page itself, like a crawl does.
 */

export const SITE_WEBHOOK_MAX_BYTES = 8 * 1024
export const MAX_EVENTS = 50
export const MAX_QUEUED_URLS = 1000
const PER_SOURCE_LIMIT = { limit: 120, windowSeconds: 60 }

const eventSchema = z
  .object({
    event: z.enum(['page.created', 'page.updated', 'page.deleted']),
    url: z.string().min(1).max(2048),
    /** Random per event, so repeated genuine events don't look like replays. */
    nonce: z.string().max(64).optional(),
  })
  .strict()

const bodySchema = z.union([eventSchema, z.object({ events: z.array(eventSchema).min(1).max(MAX_EVENTS), nonce: z.string().max(64).optional() }).strict()])

export type EventResult = { url: string; outcome: 'queued' | 'ignored'; reason?: 'invalid_url' | 'outside_site' | 'not_a_page' | 'excluded' | 'not_verified' | 'website_inactive' }
export type SiteWebhookResult = { queued: number; results: EventResult[] }

export async function acceptSiteWebhook(
  publicId: string,
  headers: { timestamp: string | null; signature: string | null },
  rawBody: string,
  meta: RequestMeta,
  opts: { maxQueued?: number } = {},
): Promise<SiteWebhookResult> {
  const refuse = () => new ApiError('unauthorized', 'Invalid webhook signature')
  if (!z.uuid().safeParse(publicId).success) throw refuse()

  const source = await withAuthTx((db) => findSiteSourceForWebhook(db, publicId))
  if (!source?.secretEnc || source.secretKv === null) throw refuse()

  const secret = openSealed(getKeyRing(), { ciphertext: source.secretEnc, keyVersion: source.secretKv }, {
    projectId: source.projectId,
    table: 'rag_content_sources',
    column: 'webhook_secret_enc',
  })
  const check = verifyWebhook(secret, headers, rawBody)
  if (!check.ok) {
    if (await auditAllowed(`site-webhook:${source.id}:rejected`)) {
      await withAuthTx((db) =>
        appendAudit(db, { actorType: 'anonymous', actorId: null }, meta, {
          action: 'site.webhook_rejected',
          targetType: 'content_source',
          targetId: publicId,
          projectId: source.projectId,
          details: { reason: check.reason },
        }),
      )
    } else {
      log.warn('site.webhook_rejected (audit rows throttled)', { sourceId: source.id, projectId: source.projectId, reason: check.reason })
    }
    throw refuse()
  }

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(JSON.parse(rawBody))
  } catch {
    throw new ApiError('invalid_request', `Body must be {"event","url"} or {"events":[…]} with at most ${MAX_EVENTS} events`)
  }
  const events = 'events' in body ? body.events : [body]

  const ctx = createProjectContext({ projectId: source.projectId, actor: { type: 'system', job: 'site.webhook' }, scopes: [], meta })
  return withProjectTx(ctx, async (db) => {
    // Replay protection: each signature is accepted once. Checked before the per-source limit, so replaying one
    // captured request can't use up the site's allowance (a refusal below rolls the nonce back for a retry).
    if (!(await recordNonce(db, source.id, check.nonce))) throw refuse()
    const rl = await consumeRateLimit(`site-webhook:${source.id}`, PER_SOURCE_LIMIT.limit, PER_SOURCE_LIMIT.windowSeconds)
    if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
    const website = await getOwnWebsite(db)
    const blocked: EventResult['reason'] | null = !website || !canCrawl(website) ? (website && !website.verification.verified ? 'not_verified' : 'website_inactive') : null
    const results: EventResult[] = []
    const accepted: { url: string; event: RefreshEvent }[] = []
    for (const e of events) {
      const url = normalizeCrawlUrl(e.url)
      const reason: EventResult['reason'] | null =
        blocked ??
        (!url
          ? 'invalid_url'
          : !inHostScope(new URL(url).hostname, websiteScope(website!))
            ? 'outside_site'
            : looksLikeNonHtml(url)
              ? 'not_a_page'
              : isExcluded(url, website!.indexingConfig.excludePatterns)
                ? 'excluded'
                : null)
      if (reason) results.push({ url: url ?? e.url.slice(0, 200), outcome: 'ignored', reason })
      else {
        results.push({ url: url!, outcome: 'queued' })
        accepted.push({ url: url!, event: e.event })
      }
    }
    const queued = await enqueueRefreshes(db, accepted, opts.maxQueued ?? MAX_QUEUED_URLS)
    if (queued === null) throw new ApiError('rate_limited', `Too many pages are waiting to be refreshed (at most ${opts.maxQueued ?? MAX_QUEUED_URLS}); try again later`, undefined, { 'retry-after': '60' })
    return { queued, results }
  })
}
