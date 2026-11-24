import { z } from 'zod'

import { issueCredential, type IssuedCredential } from '../credentials/service'
import { startCrawl, stopClientCrawls } from '../crawler/service'
import type { CrawlJob } from '../db/repositories/crawl'
import { aiConfigSchema, allowedOriginsSchema, indexingConfigSchema, retrievalConfigSchema } from '../domain/clientConfig'
import { audit } from '../db/repositories/audit'
import {
  getClient,
  hardDeleteClientData,
  insertClient,
  listClientsDueForHardDelete,
  markClientDeleted,
  restoreClient,
  setClientStatus,
  updateClient,
  type Client,
} from '../db/repositories/clients'
import { withPlatformTx } from '../db/tx'
import { ApiError } from '../http/errors'
import { log } from '../logging/logger'
import { systemResolver, validateWebsiteUrl, type Resolver } from '../net/websiteUrl'
import type { AdminContext } from '../tenancy/context'

/** Client lifecycle (section 5). Platform administrators only; every change is audited. */

export const DEFAULT_DELETE_GRACE_DAYS = 7

const contact = {
  contactName: z.string().trim().max(200).nullish(),
  contactEmail: z.string().trim().email().max(320).nullish(),
}

export const createClientSchema = z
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

export const updateClientSchema = createClientSchema
  .partial()
  .extend({ storeAnswers: z.boolean().optional(), quotaSoftPct: z.number().int().min(1).max(100).optional() })
  .strict()

export const deleteClientSchema = z
  .object({
    /** Typed confirmation: must equal the client's name exactly. */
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
  if (isUniqueViolation(err, 'rag_clients_website_live_key')) throw new ApiError('conflict', 'Another active client already uses this website URL')
  throw err
}

export type CreatedClient = { client: Client; credential: IssuedCredential; crawl: CrawlJob }

/** Creates the client, its first secret key (returned once) and queues its first crawl, all in one transaction. */
export async function createClient(admin: AdminContext, input: z.infer<typeof createClientSchema>, resolve: Resolver = systemResolver): Promise<CreatedClient> {
  // DNS is checked before the transaction opens, so a slow resolver never holds a database connection.
  const site = await checkWebsite(input.websiteUrl, resolve)
  return withPlatformTx(admin, async (db) => {
    const client = await insertClient(db, { ...input, websiteUrl: site.url, websiteHost: site.host }).catch(rethrowWebsiteTaken)
    await audit(db, {
      action: 'client.create',
      targetType: 'client',
      targetId: client.projectId,
      projectId: client.projectId,
      details: { name: client.name, websiteUrl: client.websiteUrl },
    })
    const credential = await issueCredential(db, { projectId: client.projectId, kind: 'secret', label: 'Initial secret key' })
    const crawl = await startCrawl(db, client.projectId, 'initial')
    return { client, credential, crawl }
  })
}

export async function getClientOr404(admin: AdminContext, projectId: string): Promise<Client> {
  const client = await withPlatformTx(admin, (db) => getClient(db, projectId))
  if (!client) throw new ApiError('not_found', 'Client not found')
  return client
}

export async function updateClientDetails(
  admin: AdminContext,
  projectId: string,
  patch: z.infer<typeof updateClientSchema>,
  resolve: Resolver = systemResolver,
): Promise<Client> {
  const site = patch.websiteUrl === undefined ? null : await checkWebsite(patch.websiteUrl, resolve)
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion; restore it first')
    const updated = await updateClient(db, projectId, {
      ...patch,
      ...(site ? { websiteUrl: site.url, websiteHost: site.host } : {}),
    }).catch(rethrowWebsiteTaken)
    if (!updated) throw new ApiError('not_found', 'Client not found')
    await audit(db, {
      action: 'client.update',
      targetType: 'client',
      targetId: projectId,
      projectId,
      // Field names only: values may include admin-written prompt text.
      details: { fields: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined) },
    })
    return updated
  })
}

export async function changeClientStatus(admin: AdminContext, projectId: string, status: 'active' | 'inactive'): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion; restore it first')
    if (before.status === status) return before
    const updated = (await setClientStatus(db, projectId, status))!
    // Deactivation pauses the client's crawl (data kept); reactivation leaves it paused until an admin resumes it.
    if (status === 'inactive') await stopClientCrawls(db, projectId, 'pause')
    await audit(db, { action: status === 'active' ? 'client.activate' : 'client.deactivate', targetType: 'client', targetId: projectId, projectId })
    return updated
  })
}

export async function setAllowedOrigins(admin: AdminContext, projectId: string, origins: string[]): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const updated = await updateClient(db, projectId, { allowedOrigins: origins })
    if (!updated) throw new ApiError('not_found', 'Client not found or scheduled for deletion')
    await audit(db, { action: 'client.origins', targetType: 'client', targetId: projectId, projectId, details: { origins } })
    return updated
  })
}

/**
 * Step 1 of deletion: credentials stop working at once (resolveCredential refuses non-active clients) and jobs
 * pause, but data is kept until the grace period ends.
 */
export async function softDeleteClient(admin: AdminContext, projectId: string, input: z.infer<typeof deleteClientSchema>): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is already scheduled for deletion')
    if (input.confirmName !== before.name) throw new ApiError('invalid_request', 'confirmName does not match the client name')
    const deleted = (await markClientDeleted(db, projectId, input.graceDays))!
    await stopClientCrawls(db, projectId, 'cancel')
    await audit(db, {
      action: 'client.delete_requested',
      targetType: 'client',
      targetId: projectId,
      projectId,
      details: { name: before.name, hardDeleteAfter: deleted.hardDeleteAfter },
    })
    return deleted
  })
}

export async function restoreDeletedClient(admin: AdminContext, projectId: string): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, projectId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status !== 'pending_deletion') throw new ApiError('conflict', 'Client is not scheduled for deletion')
    const restored = await restoreClient(db, projectId).catch(rethrowWebsiteTaken)
    if (!restored) throw new ApiError('conflict', 'The grace period has ended; the client can no longer be restored')
    await audit(db, { action: 'client.restore', targetType: 'client', targetId: projectId, projectId })
    return restored
  })
}

/**
 * Step 2 of deletion, run by the scheduled cleanup job: removes every row of each client whose grace period has
 * ended, one client per transaction, and records the deletion in the audit log (which is kept).
 */
export async function purgeDeletedClients(system: AdminContext, batch = 10): Promise<{ projectId: string; deleted: Record<string, number> }[]> {
  const due = await withPlatformTx(system, (db) => listClientsDueForHardDelete(db, batch))
  const done: { projectId: string; deleted: Record<string, number> }[] = []
  for (const projectId of due) {
    try {
      const deleted = await withPlatformTx(system, async (db) => {
        const current = await getClient(db, projectId, { forUpdate: true })
        // Restored or already purged since it was listed.
        if (!current?.hardDeleteAfter || new Date(current.hardDeleteAfter) > new Date()) return null
        const counts = await hardDeleteClientData(db, projectId)
        await audit(db, { action: 'client.hard_delete', targetType: 'client', targetId: projectId, projectId, details: { name: current.name, deleted: counts } })
        return counts
      })
      if (deleted) done.push({ projectId, deleted })
    } catch (err) {
      log.error('hard delete failed', { projectId, err })
    }
  }
  return done
}
