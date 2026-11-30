import { z } from 'zod'

import { resumeCrawl, startCrawl } from '../crawler/service'
import { audit } from '../db/repositories/audit'
import { activeCrawlJob, transitionJob, type CrawlJob } from '../db/repositories/crawl'
import {
  applyCheckOutcome,
  getVerification,
  insertOverride,
  insertPendingVerifications,
  listVerifications,
  requestChecks,
  revokePendingHosts,
  revokeVerificationRow,
  type Verification,
} from '../db/repositories/verifications'
import { canCrawl, getOwnWebsite, getWebsite, isBeingDeleted, type Website } from '../db/repositories/websites'
import { withPlatformTx, withProjectTx, type PlatformDb, type ProjectDb } from '../db/tx'
import { ApiError } from '../http/errors'
import type { JobPayloads } from '../jobs/queue'
import { log } from '../logging/logger'
import { createAdminContext, createProjectContext, type AdminContext } from '../tenancy/context'
import { runChecks, type CheckDeps } from './checks'
import { generateVerificationToken, instructionsFor, recordCoversHost, recordCoversSubdomains, requiredHosts, stripWww, type Instructions } from './coverage'

/**
 * Domain verification (PLAN_V2 §9, ADR-036, ADR-056). Crawls, page refreshes and scheduled recrawls need a website
 * whose verified records cover its whole scope. Records are checked by the worker (outbox → `domain.verify`), never
 * in a web request: a check may wait on DNS and two fetches.
 *
 * - New websites get a pending record per host to prove (and `*.<site>` when all subdomains are crawled).
 * - The first successful verification starts the website's first crawl.
 * - Verified records are re-checked weekly; two failures in a row fail the record and pause crawling (search keeps
 *   working). A later success resumes the paused crawl.
 * - Overrides need a reason, are audited, and are never re-checked.
 */

export const VERIFICATION_PAUSE_ERROR = 'Paused: domain ownership is not verified'
/** Consecutive failed re-checks after which a verified record fails. */
export const FAILURES_TO_FAIL = 2

export const overrideSchema = z.object({ reason: z.string().trim().min(10, 'at least 10 characters').max(500) }).strict()

export type VerificationRecordView = Verification & { instructions: Instructions | null }

export type VerificationView = {
  websiteId: string
  websiteUrl: string
  status: Website['verification']['status']
  verified: boolean
  /** Hosts (and `*.<site>`) still to prove. */
  missing: string[]
  required: { hosts: string[]; allSubdomains: boolean }
  /** True while a requested check hasn't run yet (the dashboard refreshes until it has). */
  checking: boolean
  records: VerificationRecordView[]
}

const actorName = (ctx: { actor: AdminContext['actor'] }) => (ctx.actor.type === 'admin' ? `admin:${ctx.actor.userId}` : `system:${ctx.actor.job}`)

function toView(website: Website, records: Verification[]): VerificationView {
  return {
    websiteId: website.projectId,
    websiteUrl: website.websiteUrl,
    status: website.verification.status,
    verified: website.verification.verified,
    missing: website.verification.missing,
    required: { hosts: requiredHosts(website), allSubdomains: website.includeSubdomains },
    checking: records.some((r) => r.checkRequestedAt !== null),
    records: records.map((r) => ({
      ...r,
      // Instructions only for records the site owner still has to (re)install; an override has nothing to install.
      instructions: r.method !== 'admin_override' && r.status !== 'revoked' ? instructionsFor(r.token, r.host, website.websiteUrl) : null,
    })),
  }
}

/** The verification view of a website, inside an open admin transaction. */
export async function verificationView(db: PlatformDb, projectId: string): Promise<VerificationView> {
  const website = await getWebsite(db, projectId)
  if (!website) throw new ApiError('not_found', 'Website not found')
  return toView(website, await listVerifications(db, projectId))
}

async function liveWebsite(db: PlatformDb, projectId: string): Promise<Website> {
  const website = await getWebsite(db, projectId, { forUpdate: true })
  if (!website) throw new ApiError('not_found', 'Website not found')
  if (website.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion')
  return website
}

/**
 * A pending record for each host (or `*.<site>`) the website still has to prove and has no live record for, and
 * pending records that something else now covers are retired. Call after anything that changes the scope.
 */
export async function syncPendingVerifications(db: PlatformDb | ProjectDb, website: Website, createdBy: string): Promise<void> {
  await insertPendingVerifications(db, website.projectId, website.verification.missing, generateVerificationToken, createdBy)
  const records = await listVerifications(db, website.projectId)
  const verified = records.filter((r) => r.status === 'verified')
  const covered = records
    .filter((r) => r.status === 'pending')
    .filter((r) =>
      r.host.startsWith('*.') ? verified.some((v) => recordCoversSubdomains(v, stripWww(r.host.slice(2)))) : verified.some((v) => recordCoversHost(v, r.host)),
    )
    .map((r) => r.host)
  await revokePendingHosts(db, website.projectId, covered)
}

/** The website's first crawl, once it is verified and may be crawled, if it never had one. */
export async function startFirstCrawlIfVerified(db: PlatformDb, projectId: string): Promise<CrawlJob | null> {
  const website = await getWebsite(db, projectId)
  if (!website || !canCrawl(website)) return null
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_crawl_jobs WHERE project_id = $1`, [projectId])
  if (rows[0]!.n > 0) return null
  return startCrawl(db, projectId, 'initial')
}

/** A crawl paused because verification failed resumes once the website is verified again. */
export async function resumeVerificationPausedCrawl(db: PlatformDb, projectId: string): Promise<CrawlJob | null> {
  const website = await getWebsite(db, projectId)
  const job = await activeCrawlJob(db, projectId)
  if (!website || !canCrawl(website) || job?.state !== 'paused' || job.error !== VERIFICATION_PAUSE_ERROR) return null
  return resumeCrawl(db, job.id)
}

/** Pauses the website's unfinished crawl because the domain is no longer verified (data and progress are kept). */
export async function pauseForVerification(db: PlatformDb | ProjectDb, projectId: string): Promise<void> {
  const job = await activeCrawlJob(db, projectId)
  if (job) await transitionJob(db, projectId, job.id, ['queued', 'running'], 'paused', { error: VERIFICATION_PAUSE_ERROR })
}

// --- admin ---------------------------------------------------------------------------------------------------------

export async function getVerificationView(admin: AdminContext, projectId: string): Promise<VerificationView> {
  return withPlatformTx(admin, (db) => verificationView(db, projectId))
}

/** "Check now": queues a check of one record, or of every live record that can be checked. */
export async function requestVerificationCheck(admin: AdminContext, projectId: string, verificationId?: string): Promise<VerificationView> {
  return withPlatformTx(admin, async (db) => {
    const website = await liveWebsite(db, projectId)
    await syncPendingVerifications(db, website, actorName(admin))
    if ((await requestChecks(db, projectId, verificationId)) === 0) {
      throw new ApiError(verificationId ? 'not_found' : 'conflict', verificationId ? 'Verification not found, revoked, or an override (overrides are not checked)' : 'Nothing to check')
    }
    return verificationView(db, projectId)
  })
}

/** An administrator vouches for the whole website scope. Audited with the reason; starts the first crawl. */
export async function overrideVerification(admin: AdminContext, projectId: string, reason: string): Promise<{ verification: VerificationView; crawl: CrawlJob | null }> {
  return withPlatformTx(admin, async (db) => {
    const website = await liveWebsite(db, projectId)
    const record = await insertOverride(db, projectId, { host: website.websiteHost, token: generateVerificationToken(), reason, createdBy: actorName(admin) })
    // The records it replaced (a valid DNS proof among them, perhaps) are named, so revoking the override later
    // leaves a trail of what was there before.
    await audit(db, { action: 'verification.override', targetType: 'website', targetId: projectId, projectId, details: { verificationId: record.id, host: record.host, reason, replaced: record.replaced } })
    const updated = (await getWebsite(db, projectId))!
    await syncPendingVerifications(db, updated, actorName(admin))
    const crawl = await startFirstCrawlIfVerified(db, projectId)
    await resumeVerificationPausedCrawl(db, projectId)
    return { verification: await verificationView(db, projectId), crawl }
  })
}

/** Withdraws a record (e.g. the domain changed hands). Crawling pauses if the website is no longer covered. */
export async function revokeVerification(admin: AdminContext, projectId: string, verificationId: string): Promise<VerificationView> {
  return withPlatformTx(admin, async (db) => {
    await liveWebsite(db, projectId)
    const revoked = await revokeVerificationRow(db, projectId, verificationId)
    if (!revoked) throw new ApiError('not_found', 'Verification not found or already revoked')
    await audit(db, { action: 'verification.revoke', targetType: 'website', targetId: projectId, projectId, details: { verificationId, host: revoked.host, method: revoked.method } })
    const updated = (await getWebsite(db, projectId))!
    if (!updated.verification.verified) await pauseForVerification(db, projectId)
    await syncPendingVerifications(db, updated, actorName(admin))
    return verificationView(db, projectId)
  })
}

// --- worker: domain.verify -----------------------------------------------------------------------------------------

export type VerifyDeps = CheckDeps & { failuresToFail?: number }

/** Runs one check (network outside any transaction), then applies the result and its consequences. */
export async function handleDomainVerify(data: JobPayloads['domain.verify'], deps: VerifyDeps = {}): Promise<'verified' | 'pending' | 'failed' | 'skipped'> {
  const ctx = createProjectContext({ projectId: data.projectId, actor: { type: 'system', job: 'domain.verify' }, scopes: [], meta: { requestId: 'job_domain.verify', ip: null } })
  const loaded = await withProjectTx(ctx, async (db) => {
    const website = await getOwnWebsite(db)
    const record = await getVerification(db, data.projectId, data.verificationId)
    if (!website || isBeingDeleted(website) || !record || record.status === 'revoked' || record.method === 'admin_override') return null
    return { website, record }
  })
  if (!loaded) return 'skipped'

  const result = await runChecks(loaded.record, loaded.website.websiteUrl, deps)

  const applied = await withProjectTx(ctx, async (db) => {
    const change = await applyCheckOutcome(db, loaded.record.id, result, deps.failuresToFail ?? FAILURES_TO_FAIL)
    if (!change) return null
    const { before, after } = change
    const website = await getOwnWebsite(db)
    if (after.status === 'verified' && before.status !== 'verified') {
      await audit(db, { action: 'verification.verified', targetType: 'website', targetId: data.projectId, details: { verificationId: after.id, host: after.host, method: after.method, matched: after.matchedRecord } })
    }
    if (after.status === 'failed' && before.status === 'verified') {
      await audit(db, { action: 'verification.failed', targetType: 'website', targetId: data.projectId, details: { verificationId: after.id, host: after.host, error: after.lastError } })
      if (website && !website.verification.verified) await pauseForVerification(db, data.projectId)
    }
    if (website && after.status === 'verified') await syncPendingVerifications(db, website, 'system:domain.verify')
    return { after, verified: website?.verification.verified ?? false }
  })
  if (!applied) return 'skipped'

  if (result.ok && applied.verified) {
    const system = createAdminContext({ actor: { type: 'system', job: 'domain.verify' }, meta: { requestId: 'job_domain.verify', ip: null } })
    try {
      await withPlatformTx(system, async (db) => {
        await startFirstCrawlIfVerified(db, data.projectId)
        await resumeVerificationPausedCrawl(db, data.projectId)
      })
    } catch (err) {
      // E.g. a crawl another path started meanwhile: verification itself succeeded.
      log.warn('crawl not started after verification', { projectId: data.projectId, err })
    }
  }
  return applied.after.status === 'verified' ? 'verified' : applied.after.status === 'failed' ? 'failed' : 'pending'
}
