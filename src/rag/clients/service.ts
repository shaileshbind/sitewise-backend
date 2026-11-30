import { z } from 'zod'

import { stopWebsiteCrawls } from '../crawler/service'
import { audit, changedValues } from '../db/repositories/audit'
import {
  getClient,
  hardDeleteClientRows,
  insertClient,
  listClientsDueForHardDelete,
  markClientDeleted,
  restoreClient,
  setClientStatus,
  updateClient,
  type Client,
} from '../db/repositories/clients'
import { getPlan } from '../db/repositories/plans'
import { getWebsite, hardDeleteWebsiteData, markWebsiteDeleted, restoreWebsite, websiteIdsOfClient } from '../db/repositories/websites'
import { withPlatformTx, type PlatformDb } from '../db/tx'
import { ApiError } from '../http/errors'
import { log } from '../logging/logger'
import type { AdminContext } from '../tenancy/context'

/**
 * Client lifecycle (PLAN_V2 §6): the companies that own websites. Platform administrators only; every change is
 * audited. New clients start as `pending`: their websites can be verified, crawled and tried in the playground, but
 * public search starts only when the client is activated.
 */

export const DEFAULT_CLIENT_DELETE_GRACE_DAYS = 7

const overrides = {
  monthlySearches: z.number().int().min(0).nullish(),
  monthlyTokens: z.number().int().min(0).nullish(),
  maxWebsites: z.number().int().min(1).max(10_000).nullish(),
  maxPagesPerWebsite: z.number().int().min(1).max(1_000_000).nullish(),
  minRecrawlHours: z.number().int().min(1).max(8760).nullish(),
  allowedChatModels: z.array(z.string().trim().min(1).max(100)).max(20).nullish(),
}

export const createClientSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    companyName: z.string().trim().max(200).nullish(),
    contactName: z.string().trim().max(200).nullish(),
    contactEmail: z.string().trim().email().max(320).nullish(),
    contactPhone: z.string().trim().max(40).nullish(),
    planId: z.number().int().min(1),
    ...overrides,
  })
  .strict()

export const updateClientSchema = createClientSchema.partial().strict()

export const clientStatusSchema = z
  .object({ status: z.enum(['active', 'inactive', 'suspended']), reason: z.string().trim().min(3).max(500).optional() })
  .strict()

export const deleteClientSchema = z
  .object({
    /** Typed confirmation: must equal the client's name exactly. */
    confirmName: z.string(),
    graceDays: z.number().int().min(0).max(90).default(DEFAULT_CLIENT_DELETE_GRACE_DAYS),
  })
  .strict()

/** null in an update clears an override; undefined leaves it. */
const nullable = <T>(v: T | null | undefined): T | null | undefined => v

async function requirePlan(db: PlatformDb, planId: number) {
  const plan = await getPlan(db, planId)
  if (!plan || plan.archivedAt) throw new ApiError('invalid_request', 'Unknown or archived plan', [{ path: 'planId', message: 'not an active plan' }])
  return plan
}

export async function createClientAccount(admin: AdminContext, input: z.infer<typeof createClientSchema>): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    await requirePlan(db, input.planId)
    const client = await insertClient(db, {
      ...input,
      companyName: input.companyName ?? null,
      contactName: input.contactName ?? null,
      contactEmail: input.contactEmail ?? null,
      contactPhone: input.contactPhone ?? null,
    })
    await audit(db, { action: 'client.create', targetType: 'client', targetId: client.clientId, details: { name: client.name, plan: client.plan.code } })
    return client
  })
}

export async function getClientOr404(admin: AdminContext, clientId: string): Promise<Client> {
  const client = await withPlatformTx(admin, (db) => getClient(db, clientId))
  if (!client) throw new ApiError('not_found', 'Client not found')
  return client
}

const LIMIT_FIELDS = ['monthlySearches', 'monthlyTokens', 'maxWebsites', 'maxPagesPerWebsite', 'minRecrawlHours', 'allowedChatModels'] as const

export async function updateClientDetails(admin: AdminContext, clientId: string, patch: z.infer<typeof updateClientSchema>): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, clientId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion; restore it first')
    if (patch.planId !== undefined && patch.planId !== before.plan.id) await requirePlan(db, patch.planId)
    const updated = await updateClient(db, clientId, {
      ...patch,
      companyName: nullable(patch.companyName),
      contactName: nullable(patch.contactName),
      contactEmail: nullable(patch.contactEmail),
      contactPhone: nullable(patch.contactPhone),
    })
    if (!updated) throw new ApiError('not_found', 'Client not found')
    await audit(db, {
      action: 'client.update',
      targetType: 'client',
      targetId: clientId,
      details: {
        fields: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined),
        changes: { ...changedValues(before, updated, ['plan']), ...changedValues(before.overrides, updated.overrides, LIMIT_FIELDS) },
      },
    })
    return updated
  })
}

/**
 * Activate, deactivate or suspend. Inactive and suspended clients lose search at once (resolveCredential checks the
 * client) and their websites' crawls pause. Suspending needs a reason, kept on the client and in the audit log.
 */
export async function changeClientStatus(admin: AdminContext, clientId: string, status: 'active' | 'inactive' | 'suspended', reason?: string): Promise<Client> {
  if (status === 'suspended' && !reason) throw new ApiError('invalid_request', 'A reason is required to suspend a client', [{ path: 'reason', message: 'required' }])
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, clientId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion; restore it first')
    if (before.status === status && (before.statusReason ?? undefined) === reason) return before
    const updated = (await setClientStatus(db, clientId, status, reason ?? null))!
    const websites = await websiteIdsOfClient(db, clientId, { live: true })
    if (status !== 'active') {
      for (const projectId of websites) await stopWebsiteCrawls(db, projectId, 'pause')
    }
    const action = `client.${status === 'active' ? 'activate' : status === 'inactive' ? 'deactivate' : 'suspend'}`
    await audit(db, { action, targetType: 'client', targetId: clientId, details: { from: before.status, reason: reason ?? null, websites } })
    // One row per website too, so a website's own audit history shows what happened to it.
    for (const projectId of websites) await audit(db, { action: `website.client_${status}`, targetType: 'website', targetId: projectId, projectId, details: { clientId } })
    return updated
  })
}

/** Step 1 of deleting a client: the client and its live websites are soft-deleted together with the same grace period. */
export async function softDeleteClient(admin: AdminContext, clientId: string, input: z.infer<typeof deleteClientSchema>): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, clientId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Client is already scheduled for deletion')
    if (input.confirmName !== before.name) throw new ApiError('invalid_request', 'confirmName does not match the client name')
    const websites = await websiteIdsOfClient(db, clientId, { live: true })
    for (const projectId of websites) {
      await markWebsiteDeleted(db, projectId, input.graceDays, { withClient: true })
      await stopWebsiteCrawls(db, projectId, 'cancel')
    }
    const deleted = (await markClientDeleted(db, clientId, input.graceDays))!
    await audit(db, {
      action: 'client.delete_requested',
      targetType: 'client',
      targetId: clientId,
      details: { name: before.name, websites: websites.length, websiteIds: websites, hardDeleteAfter: deleted.hardDeleteAfter },
    })
    for (const projectId of websites) {
      await audit(db, { action: 'website.delete_requested', targetType: 'website', targetId: projectId, projectId, details: { withClient: clientId, hardDeleteAfter: deleted.hardDeleteAfter } })
    }
    return deleted
  })
}

/** Restores the client and exactly the websites that were deleted with it. */
export async function restoreDeletedClient(admin: AdminContext, clientId: string): Promise<Client> {
  return withPlatformTx(admin, async (db) => {
    const before = await getClient(db, clientId, { forUpdate: true })
    if (!before) throw new ApiError('not_found', 'Client not found')
    if (before.status !== 'pending_deletion') throw new ApiError('conflict', 'Client is not scheduled for deletion')
    const restored = await restoreClient(db, clientId)
    if (!restored) throw new ApiError('conflict', 'The grace period has ended; the client can no longer be restored')
    let websites = 0
    for (const projectId of await websiteIdsOfClient(db, clientId, { live: false, deletedWithClient: true })) {
      const w = await getWebsite(db, projectId)
      if (!w?.hardDeleteAfter || new Date(w.hardDeleteAfter) <= new Date()) continue
      // A savepoint, so one website whose URL is now taken doesn't abort the whole restore.
      await db.query('SAVEPOINT restore_website')
      try {
        await restoreWebsite(db, projectId)
        await db.query('RELEASE SAVEPOINT restore_website')
        await audit(db, { action: 'website.restore', targetType: 'website', targetId: projectId, projectId, details: { withClient: clientId } })
        websites++
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT restore_website')
        if ((err as { code?: string }).code !== '23505') throw err
        // Another live website took its URL meanwhile: leave this one deleted and say so in the audit log.
        await audit(db, { action: 'website.restore_skipped', targetType: 'website', targetId: projectId, projectId, details: { reason: 'url taken' } })
      }
    }
    await audit(db, { action: 'client.restore', targetType: 'client', targetId: clientId, details: { websites } })
    return (await getClient(db, clientId))!
  })
}

/**
 * Step 2, run by the scheduled cleanup job: for each client whose grace period has ended, every website's data is
 * removed (each website in its own transaction), then the client's own rows. The audit log keeps the record.
 */
export async function purgeDeletedClients(system: AdminContext, batch = 5): Promise<{ clientId: string; websites: number }[]> {
  const due = await withPlatformTx(system, (db) => listClientsDueForHardDelete(db, batch))
  const done: { clientId: string; websites: number }[] = []
  for (const clientId of due) {
    try {
      const websites = await withPlatformTx(system, (db) => websiteIdsOfClient(db, clientId))
      for (const projectId of websites) {
        await withPlatformTx(system, async (db) => {
          // Re-checked per website, under locks a restore also takes: the client is still deleted and past its grace
          // period, and this website is deleted too. Anything else stops the purge rather than wiping live data.
          const owner = await db.query<{ due: boolean }>(
            `SELECT deleted_at IS NOT NULL AND hard_delete_after <= now() AS due FROM rag_clients WHERE client_id = $1 FOR SHARE`,
            [clientId],
          )
          const website = await getWebsite(db, projectId, { forUpdate: true })
          if (!owner.rows[0]?.due || !website || website.deletedAt === null) throw new Error('client or website is no longer due for deletion')
          const counts = await hardDeleteWebsiteData(db, projectId)
          await audit(db, { action: 'website.hard_delete', targetType: 'website', targetId: projectId, projectId, details: { clientId, deleted: counts } })
        })
      }
      const purged = await withPlatformTx(system, async (db) => {
        const current = await getClient(db, clientId, { forUpdate: true })
        if (!current?.hardDeleteAfter || new Date(current.hardDeleteAfter) > new Date()) return false
        const counts = await hardDeleteClientRows(db, clientId)
        await audit(db, { action: 'client.hard_delete', targetType: 'client', targetId: clientId, details: { name: current.name, websites: websites.length, deleted: counts } })
        return true
      })
      if (purged) done.push({ clientId, websites: websites.length })
    } catch (err) {
      log.error('client hard delete failed', { clientId, err })
    }
  }
  return done
}
