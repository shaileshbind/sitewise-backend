import { z } from 'zod'

import { issueCredential, type IssuedCredential } from '../credentials/service'
import { stopWebsiteCrawls } from '../crawler/service'
import { inHostScope, normalizeAllowedSubdomain, normalizeCrawlUrl } from '../crawler/urls'
import { audit, changedValues } from '../db/repositories/audit'
import { getClient, type Client } from '../db/repositories/clients'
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
import { withPlatformTx, type PlatformDb, type ProjectDb } from '../db/tx'
import { chatModelAllowed, recrawlIntervalAllowed, type Limits } from '../domain/limits'
import { aiConfigSchema, allowedOriginsSchema, indexingConfigSchema, retrievalConfigSchema, RULE_KEYS, type IndexingConfig } from '../domain/websiteConfig'
import { ApiError } from '../http/errors'
import { log } from '../logging/logger'
import { systemResolver, validateWebsiteUrl, type Resolver } from '../net/websiteUrl'
import type { AdminContext } from '../tenancy/context'
import { syncPendingVerifications, verificationView, type VerificationView } from '../verification/service'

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

/** Exclusion rules and crawl rules have their own endpoints (validation, side effects); refused in general settings. */
function refuseRuleKeys(config: IndexingConfig | undefined): void {
  const given = RULE_KEYS.filter((k) => config?.[k] !== undefined)
  if (given.length) {
    throw new ApiError(
      'invalid_request',
      'Set exclusion rules with PUT /websites/:id/exclusions and sitemaps or allowed subdomains with PUT /websites/:id/crawl-rules',
      given.map((k) => ({ path: `indexingConfig.${k}`, message: 'not settable here' })),
    )
  }
}

/** A general settings update replaces indexing_config but keeps the keys other endpoints own (and the schedule). */
function mergeIndexingConfig(before: IndexingConfig, patch: IndexingConfig | undefined): IndexingConfig | undefined {
  if (!patch) return undefined
  const kept = Object.fromEntries([...RULE_KEYS, 'recrawlIntervalHours' as const].filter((k) => before[k] !== undefined && patch[k] === undefined).map((k) => [k, before[k]]))
  return { ...patch, ...kept }
}

const actorName = (admin: AdminContext) => (admin.actor.type === 'admin' ? `admin:${admin.actor.userId}` : `system:${admin.actor.job}`)

async function liveClient(db: PlatformDb, clientId: string, opts: { forUpdate?: boolean } = {}): Promise<Client> {
  const client = await getClient(db, clientId, opts)
  if (!client) throw new ApiError('not_found', 'Client not found')
  if (client.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion')
  return client
}

export type CreatedWebsite = { website: Website; credential: IssuedCredential; verification: VerificationView }

/**
 * Adds a website to a client, within the client's website limit, with its first secret key (returned once) and a
 * pending verification for its domain, all in one transaction. The first crawl starts once the domain is verified
 * (ADR-036).
 */
export async function createWebsite(
  admin: AdminContext,
  clientId: string,
  input: z.infer<typeof createWebsiteSchema>,
  resolve: Resolver = systemResolver,
): Promise<CreatedWebsite> {
  refuseRuleKeys(input.indexingConfig)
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
    await syncPendingVerifications(db, website, actorName(admin))
    return { website, credential, verification: await verificationView(db, website.projectId) }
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
  refuseRuleKeys(patch.indexingConfig)
  const site = patch.websiteUrl === undefined ? null : await checkWebsite(patch.websiteUrl, resolve)
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion; restore it first')
    const client = await liveClient(db, before.clientId)
    checkAgainstLimits(client.limits, patch)
    // Allowed subdomains must stay below the website's host.
    if (site) {
      const stray = (before.indexingConfig.allowedSubdomains ?? []).filter((h) => normalizeAllowedSubdomain(h, site.host) === null)
      if (stray.length) throw new ApiError('invalid_request', `Remove the allowed subdomains that aren't below ${site.host} first: ${stray.join(', ')}`)
    }
    const updated = await updateWebsite(db, projectId, {
      ...patch,
      indexingConfig: mergeIndexingConfig(before.indexingConfig, patch.indexingConfig),
      ...(site ? { websiteUrl: site.url, websiteHost: site.host } : {}),
    }).catch(rethrowWebsiteTaken)
    if (!updated) throw new ApiError('not_found', 'Website not found')
    // A new host, or crawling all subdomains, needs its own proof of ownership.
    await syncPendingVerifications(db, updated, actorName(admin))
    await audit(db, {
      action: 'website.update',
      targetType: 'website',
      targetId: projectId,
      projectId,
      // Field names, plus old and new values of scope, privacy and limit fields (never prompt text).
      details: {
        fields: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined),
        changes: {
          ...changedValues(before, updated, ['websiteUrl', 'includeSubdomains', 'storeAnswers', 'logRetentionDays', 'quotaMonthlyRequests', 'quotaMonthlyTokens', 'quotaSoftPct']),
          // Rendering runs the site's scripts in the worker's browser (ADR-064).
          ...Object.fromEntries(Object.entries(changedValues(before.indexingConfig, updated.indexingConfig, ['rendering'])).map(([k, v]) => [`indexingConfig.${k}`, v])),
        },
      },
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

export const crawlRulesSchema = z
  .object({
    /** Scheduled recrawl every N hours: 0 = off; otherwise at least the client's plan minimum. */
    recrawlIntervalHours: z.number().int().min(0).max(8760).optional(),
    sitemapUrls: z.array(z.string().trim().max(2048)).max(10).default([]),
    /** Extra pages to start from: paths ("/products") or URLs on the website. Left as they are when not given. */
    startUrls: z.array(z.string().trim().max(2048)).max(20).optional(),
    allowedSubdomains: z.array(z.string().trim().max(253)).max(20).default([]),
  })
  .strict()

/**
 * Crawl rules (PLAN_V2 §10): the schedule, extra sitemaps (inside the website's scope) and exact allowed subdomains
 * (below its host). A new subdomain needs its own proof of ownership unless an existing record covers it, so its
 * pending verification is created here.
 */
export async function setCrawlRules(admin: AdminContext, projectId: string, input: z.infer<typeof crawlRulesSchema>): Promise<Website> {
  return withPlatformTx(admin, async (db) => {
    const before = await getWebsite(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Website not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion; restore it first')
    const client = await liveClient(db, before.clientId)
    checkAgainstLimits(client.limits, { indexingConfig: { recrawlIntervalHours: input.recrawlIntervalHours } })

    const problems: { path: string; message: string }[] = []
    const subdomains = [...new Set(input.allowedSubdomains.filter(Boolean).map((h, i) => {
      const n = normalizeAllowedSubdomain(h, before.websiteHost)
      if (!n) problems.push({ path: `allowedSubdomains.${i}`, message: `not a subdomain of ${before.websiteHost}: ${h.slice(0, 100)}` })
      return n ?? ''
    }))].filter(Boolean)
    const scope = { host: before.websiteHost, includeSubdomains: before.includeSubdomains, allowedHosts: subdomains }
    const sitemaps = [...new Set(input.sitemapUrls.filter(Boolean).map((u, i) => {
      const n = normalizeCrawlUrl(u)
      if (!n || !inHostScope(new URL(n).hostname, scope)) problems.push({ path: `sitemapUrls.${i}`, message: `not a URL on this website: ${u.slice(0, 100)}` })
      return n ?? ''
    }))].filter(Boolean)
    const starts =
      input.startUrls === undefined
        ? (before.indexingConfig.startUrls ?? [])
        : [...new Set(input.startUrls.filter(Boolean).map((u, i) => {
            const n = normalizeCrawlUrl(u, before.websiteUrl)
            if (!n || !inHostScope(new URL(n).hostname, scope)) problems.push({ path: `startUrls.${i}`, message: `not a page of this website: ${u.slice(0, 100)}` })
            return n ?? ''
          }))].filter(Boolean)
    if (problems.length) throw new ApiError('invalid_request', 'Crawl rules rejected', problems)

    const indexingConfig: IndexingConfig = { ...before.indexingConfig, sitemapUrls: sitemaps, allowedSubdomains: subdomains }
    // Kept only when there are some, so a website that never set start pages keeps its settings as they were.
    if (starts.length) indexingConfig.startUrls = starts
    else delete indexingConfig.startUrls
    if (input.recrawlIntervalHours !== undefined) indexingConfig.recrawlIntervalHours = input.recrawlIntervalHours
    const updated = (await updateWebsite(db, projectId, { indexingConfig }))!
    await audit(db, {
      action: 'website.crawl_rules',
      targetType: 'website',
      targetId: projectId,
      projectId,
      details: { recrawlIntervalHours: indexingConfig.recrawlIntervalHours ?? null, sitemapUrls: sitemaps, startUrls: starts, allowedSubdomains: subdomains },
    })
    await syncPendingVerifications(db, updated, actorName(admin))
    return (await getWebsite(db, projectId))!
  })
}

export async function setAllowedOrigins(admin: AdminContext, projectId: string, origins: string[]): Promise<Website> {
  return withPlatformTx(admin, (db) => applyAllowedOrigins(db, projectId, origins))
}

/** Replaces the allowed origins, by an administrator or (in the website's own scope) its client's users. */
export async function applyAllowedOrigins(db: PlatformDb | ProjectDb, projectId: string, origins: string[]): Promise<Website> {
  const updated = await updateWebsite(db, projectId, { allowedOrigins: origins })
  if (!updated) throw new ApiError('not_found', 'Website not found or scheduled for deletion')
  await audit(db, { action: 'website.origins', targetType: 'website', targetId: projectId, projectId, details: { origins } })
  return updated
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
