import { z } from 'zod'

import { issueCredential, type IssuedCredential } from '../credentials/service'
import { startCrawl, stopWebsiteCrawls } from '../crawler/service'
import { audit } from '../db/repositories/audit'
import { getClient, type Client } from '../db/repositories/clients'
import type { CrawlJob } from '../db/repositories/crawl'
import {
  countLiveWebsites,
  getWebsite,
  hardDeleteWebsiteData,
  insertWebsite,
  listWebsitesDueForHardDelete,
  markWebsiteDeleted,
  restoreWebsite,
  setWebsiteStatus,
  updateWebsite,
  type Website,
} from '../db/repositories/websites'
import { withPlatformTx, type PlatformDb } from '../db/tx'
import { chatModelAllowed, recrawlIntervalAllowed, type Limits } from '../domain/limits'
import { aiConfigSchema, allowedOriginsSchema, indexingConfigSchema, retrievalConfigSchema } from '../domain/websiteConfig'
import { ApiError } from '../http/errors'
import { log } from '../logging/logger'
import { systemResolver, validateWebsiteUrl, type Resolver } from '../net/websiteUrl'
import type { AdminContext } from '../tenancy/context'

/** Website lifecycle (PLAN_V2 §6). Platform administrators only; every change is audited. */

export const DEFAULT_DELETE_GRACE_DAYS = 7

const contact = {
  contactName: z.string().trim().max(200).nullish(),
  contactEmail: z.string().trim().email().max(320).nullish(),
}

export const createWebsiteSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    ...contact,
    websiteUrl: z.string().trim().min(1).max(2048),
    includeSubdomains: z.boolean().optional(),
    allowedOrigins: allowedOriginsSchema.optional(),
    aiConfig: aiConfigSchema.optional(),
    indexingConfig: indexingConfigSchema.optional(),
    retrievalConfig: retrievalConfigSchema.optional(),
    quotaMonthlyRequests: z.number().int().min(0).nullish(),
    quotaMonthlyTokens: z.number().int().min(0).nullish(),
  })
  .strict()

export const updateWebsiteSchema = createWebsiteSchema
  .partial()
  .extend({ storeAnswers: z.boolean().optional(), quotaSoftPct: z.number().int().min(1).max(100).optional() })
  .strict()

export const deleteWebsiteSchema = z
  .object({
    /** Typed confirmation: must equal the website's name exactly. */
    confirmName: z.string(),
    graceDays: z.number().int().min(0).max(90).default(DEFAULT_DELETE_GRACE_DAYS),
  })
  .strict()

async function checkWebsite(raw: string, resolve: Resolver) {
  const result = await validateWebsiteUrl(raw, resolve)
  if (!result.ok) throw new ApiError('invalid_request', `Website URL rejected: ${result.reason}`, [{ path: 'websiteUrl', message: result.reason }])
  return result
}

const isUniqueViolation = (err: unknown, constraint: string) =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505' && (err as { constraint?: string }).constraint === constraint

function rethrowWebsiteTaken(err: unknown): never {
  if (isUniqueViolation(err, 'rag_websites_website_live_key')) throw new ApiError('conflict', 'Another website already uses this URL')
  throw err
}

/** Settings a website may only use within its client's plan: the recrawl interval and the answer model. */
function checkAgainstLimits(limits: Limits, input: { indexingConfig?: { recrawlIntervalHours?: number }; aiConfig?: { chatModel?: string } }): void {
  const hours = input.indexingConfig?.recrawlIntervalHours
  if (!recrawlIntervalAllowed(limits, hours)) {
    throw new ApiError('invalid_request', `The client's plan allows recrawls at most every ${limits.minRecrawlHours} hours (or 0 to turn them off)`, [
      { path: 'indexingConfig.recrawlIntervalHours', message: `minimum ${limits.minRecrawlHours}` },
    ])
  }
  const model = input.aiConfig?.chatModel
  if (!chatModelAllowed(limits, model)) {
    throw new ApiError('invalid_request', "The client's plan doesn't include this answer model", [{ path: 'aiConfig.chatModel', message: 'not allowed by the plan' }])
  }
}

async function liveClient(db: PlatformDb, clientId: string, opts: { forUpdate?: boolean } = {}): Promise<Client> {
  const client = await getClient(db, clientId, opts)
  if (!client) throw new ApiError('not_found', 'Client not found')
  if (client.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion')
  return client
}

export type CreatedWebsite = { website: Website; credential: IssuedCredential; crawl: CrawlJob }

/**
 * Adds a website to a client, within the client's website limit, with its first secret key (returned once), and
 * queues its first crawl, all in one transaction.
 */
export async function createWebsite(
  admin: AdminContext,
  clientId: string,
  input: z.infer<typeof createWebsiteSchema>,
  resolve: Resolver = systemResolver,
): Promise<CreatedWebsite> {
  // DNS is checked before the transaction opens, so a slow resolver never holds a database connection.
  const site = await checkWebsite(input.websiteUrl, resolve)
  return withPlatformTx(admin, async (db) => {
    // The client row lock serialises concurrent creations, so the website limit can't be overrun by a race.
    const client = await liveClient(db, clientId, { forUpdate: true })
    if (client.limits.maxWebsites !== null && (await countLiveWebsites(db, clientId)) >= client.limits.maxWebsites) {
      throw new ApiError('conflict', `The client's plan allows ${client.limits.maxWebsites} website${client.limits.maxWebsites === 1 ? '' : 's'}`)
    }
    checkAgainstLimits(client.limits, input)
    const website = await insertWebsite(db, { ...input, clientId, websiteUrl: site.url, websiteHost: site.host }).catch(rethrowWebsiteTaken)
    await audit(db, {
      action: 'website.create',
      targetType: 'website',
      targetId: website.projectId,
      projectId: website.projectId,
      details: { clientId, name: website.name, websiteUrl: website.websiteUrl },
    })
    const credential = await issueCredential(db, { projectId: website.projectId, kind: 'secret', label: 'Initial secret key' })
    const crawl = await startCrawl(db, website.projectId, 'initial')
    return { website, credential, crawl }
  })
}

export async function getWebsiteOr404(admin: AdminContext, projectId: string): Promise<Website> {
  const website = await withPlatformTx(admin, (db) => getWebsite(db, projectId))
  if (!website) throw new ApiError('not_found', 'Website not found')
  return website
}

export async function updateWebsiteDetails(
  admin: AdminContext,
  projectId: string,
  patch: z.infer<typeof updateWebsiteSchema>,
  resolve: Resolver = systemResolver,
): Promise<Website> {
  const site = patch.websiteUrl === undefined ? null : await checkWebsite(patch.websiteUrl, resolve)
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion; restore it first')
    const client = await liveClient(db, before.clientId)
    checkAgainstLimits(client.limits, patch)
    const updated = await updateWebsite(db, projectId, {
      ...patch,
      ...(site ? { websiteUrl: site.url, websiteHost: site.host } : {}),
    }).catch(rethrowWebsiteTaken)
    if (!updated) throw new ApiError('not_found', 'Website not found')
    await audit(db, {
      action: 'website.update',
      targetType: 'website',
      targetId: projectId,
      projectId,
      // Field names only: values may include admin-written prompt text.
      details: { fields: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined) },
    })
    return updated
  })
}

export async function changeWebsiteStatus(admin: AdminContext, projectId: string, status: 'active' | 'inactive'): Promise<Website> {
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion; restore it first')
    if (before.status === status) return before
    const updated = (await setWebsiteStatus(db, projectId, status))!
    // Deactivation pauses the website's crawl (data kept); reactivation leaves it paused until an admin resumes it.
    if (status === 'inactive') await stopWebsiteCrawls(db, projectId, 'pause')
    await audit(db, { action: status === 'active' ? 'website.activate' : 'website.deactivate', targetType: 'website', targetId: projectId, projectId })
    return updated
  })
}

export async function setAllowedOrigins(admin: AdminContext, projectId: string, origins: string[]): Promise<Website> {
  return withPlatformTx(admin, async (db) => {
    const updated = await updateWebsite(db, projectId, { allowedOrigins: origins })
    if (!updated) throw new ApiError('not_found', 'Website not found or scheduled for deletion')
    await audit(db, { action: 'website.origins', targetType: 'website', targetId: projectId, projectId, details: { origins } })
    return updated
  })
}

/**
 * Step 1 of deletion: credentials stop working at once (resolveCredential refuses websites that aren't active) and
 * jobs are cancelled, but data is kept until the grace period ends.
 */
export async function softDeleteWebsite(admin: AdminContext, projectId: string, input: z.infer<typeof deleteWebsiteSchema>): Promise<Website> {
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is already scheduled for deletion')
    if (input.confirmName !== before.name) throw new ApiError('invalid_request', 'confirmName does not match the website name')
    const deleted = (await markWebsiteDeleted(db, projectId, input.graceDays))!
    await stopWebsiteCrawls(db, projectId, 'cancel')
    await audit(db, {
      action: 'website.delete_requested',
      targetType: 'website',
      targetId: projectId,
      projectId,
      details: { name: before.name, hardDeleteAfter: deleted.hardDeleteAfter },
    })
    return deleted
  })
}

export async function restoreDeletedWebsite(admin: AdminContext, projectId: string): Promise<Website> {
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status !== 'pending_deletion') throw new ApiError('conflict', 'Website is not scheduled for deletion')
    if (before.clientStatus === 'pending_deletion') throw new ApiError('conflict', 'Its client is scheduled for deletion; restore the client instead')
    const restored = await restoreWebsite(db, projectId).catch(rethrowWebsiteTaken)
    if (!restored) throw new ApiError('conflict', 'The grace period has ended; the website can no longer be restored')
    await audit(db, { action: 'website.restore', targetType: 'website', targetId: projectId, projectId })
    return restored
  })
}

/**
 * Step 2 of deletion, run by the scheduled cleanup job: removes every row of each website whose grace period has
 * ended, one website per transaction, and records the deletion in the audit log (which is kept).
 */
export async function purgeDeletedWebsites(system: AdminContext, batch = 10): Promise<{ projectId: string; deleted: Record<string, number> }[]> {
  const due = await withPlatformTx(system, (db) => listWebsitesDueForHardDelete(db, batch))
  const done: { projectId: string; deleted: Record<string, number> }[] = []
  for (const projectId of due) {
    try {
      const deleted = await withPlatformTx(system, async (db) => {
        const current = await getWebsite(db, projectId, { forUpdate: true })
        // Restored or already purged since it was listed.
        if (!current?.hardDeleteAfter || new Date(current.hardDeleteAfter) > new Date()) return null
        const counts = await hardDeleteWebsiteData(db, projectId)
        await audit(db, { action: 'website.hard_delete', targetType: 'website', targetId: projectId, projectId, details: { name: current.name, deleted: counts } })
        return counts
      })
      if (deleted) done.push({ projectId, deleted })
    } catch (err) {
      log.error('hard delete failed', { projectId, err })
    }
  }
  return done
}
