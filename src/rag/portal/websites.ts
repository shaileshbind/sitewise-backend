import type { z } from 'zod'

import { crawlSchedule } from '../crawler/service'
import { issueCredential, revoke, rotateCredential, type Scope } from '../credentials/service'
import type { CredentialKind } from '../credentials/token'
import { analyticsBreakdown, analyticsSeries, usageByKind, websiteIndexHealth, websiteQuestions, type DayRange } from '../db/repositories/analytics'
import { clientMonthUsage, getClient } from '../db/repositories/clients'
import { getClientUser } from '../db/repositories/clientUsers'
import { getCredential, listCredentials, type Credential } from '../db/repositories/credentials'
import { listDocuments, type DocumentStatus } from '../db/repositories/documents'
import { currentPeriod } from '../db/repositories/search'
import { canServe, getWebsite, type Website } from '../db/repositories/websites'
import { ensureClientScope, withClientTx, withProjectTx, type ProjectDb } from '../db/tx'
import type { widgetConfigSchema } from '../domain/websiteConfig'
import { ApiError } from '../http/errors'
import { createProjectContext, type ClientContext } from '../tenancy/context'
import { applyAllowedOrigins } from '../websites/service'
import { applyWidget, readWidgetManifest } from '../websites/widget'

/**
 * What a signed-in client user sees and changes (ADR-066): their client, its websites, pages, crawl health,
 * analytics and integration. Platform internals stay out: AI configuration, quotas per website, contacts, costs,
 * who on the platform created a key.
 *
 * Website data is read in that website's own project scope, never in a cross-website one. A ProjectContext is made
 * only after the website was found among the client's own websites (client scope, row-level security), and the
 * ownership is checked again inside the website's transaction.
 */

const NOT_FOUND = 'Website not found'

export type PortalWebsite = {
  websiteId: string
  name: string
  websiteUrl: string
  websiteHost: string
  includeSubdomains: boolean
  status: Website['status']
  /** Visitors can search: the website and its client are both active. */
  publicSearch: boolean
  allowedOrigins: string[]
  verification: { status: Website['verification']['status']; verified: boolean }
  createdAt: string
}

const toPortalWebsite = (w: Website): PortalWebsite => ({
  websiteId: w.projectId,
  name: w.name,
  websiteUrl: w.websiteUrl,
  websiteHost: w.websiteHost,
  includeSubdomains: w.includeSubdomains,
  status: w.status,
  publicSearch: canServe(w),
  allowedOrigins: w.allowedOrigins,
  verification: { status: w.verification.status, verified: w.verification.verified },
  createdAt: w.createdAt,
})

/** Runs `fn` in the website's own scope, once the website is known to be one of this client's live websites. */
export async function withClientWebsite<T>(ctx: ClientContext, websiteId: string, fn: (db: ProjectDb, website: Website) => Promise<T>): Promise<T> {
  const owned = await withClientTx(ctx, async (db) => {
    const { rows } = await db.query(`SELECT 1 FROM rag_websites WHERE project_id = $1 AND client_id = $2 AND status <> 'pending_deletion'`, [websiteId, ctx.clientId])
    return rows.length > 0
  })
  if (!owned) throw new ApiError('not_found', NOT_FOUND)
  const project = createProjectContext({ projectId: websiteId, actor: ctx.actor, scopes: [], meta: ctx.meta })
  return withProjectTx(project, async (db) => {
    await ensureClientScope(db)
    const website = await getWebsite(db, websiteId)
    if (!website || website.clientId !== ctx.clientId || website.status === 'pending_deletion') throw new ApiError('not_found', NOT_FOUND)
    return fn(db, website)
  })
}

// --- the signed-in user and their client ---------------------------------------------------------------------------

export async function portalMe(ctx: ClientContext) {
  return withClientTx(ctx, async (db) => {
    const [user, client] = [await getClientUser(db, ctx.actor.userId), await getClient(db, ctx.clientId)]
    if (!user || !client) throw new ApiError('unauthorized', 'Authentication required')
    return {
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
      client: { clientId: client.clientId, name: client.name, status: client.status },
    }
  })
}

/** The client, its plan limits against this month's use, and each website with its pages and last crawl. */
export async function portalOverview(ctx: ClientContext) {
  const { client, usage, period, ids } = await withClientTx(ctx, async (db) => {
    const client = await getClient(db, ctx.clientId)
    if (!client) throw new ApiError('unauthorized', 'Authentication required')
    const period = currentPeriod()
    const { rows } = await db.query<{ project_id: string }>(
      `SELECT project_id FROM rag_websites WHERE client_id = $1 AND status <> 'pending_deletion' ORDER BY created_at, id`,
      [ctx.clientId],
    )
    return { client, usage: await clientMonthUsage(db, ctx.clientId, period), period, ids: rows.map((r) => r.project_id) }
  })
  const websites = []
  for (const id of ids) {
    const site = await withClientWebsite(ctx, id, async (db, w) => {
      const health = await websiteIndexHealth(db, id, 1)
      return {
        ...toPortalWebsite(w),
        pages: health.pages,
        lastCrawl: health.lastCrawl ? { state: health.lastCrawl.state, finishedAt: health.lastCrawl.finishedAt } : null,
      }
    }).catch((err) => (err instanceof ApiError && err.code === 'not_found' ? null : Promise.reject(err)))
    if (site) websites.push(site)
  }
  return {
    client: {
      clientId: client.clientId,
      name: client.name,
      status: client.status,
      plan: { name: client.plan.name },
      limits: {
        monthlySearches: client.limits.monthlySearches,
        monthlyTokens: client.limits.monthlyTokens,
        maxWebsites: client.limits.maxWebsites,
        maxPagesPerWebsite: client.limits.maxPagesPerWebsite,
      },
    },
    usage: { period, ...usage },
    websites,
  }
}

// --- one website ---------------------------------------------------------------------------------------------------

export async function portalWebsite(ctx: ClientContext, websiteId: string) {
  return withClientWebsite(ctx, websiteId, async (db, w) => {
    const health = await websiteIndexHealth(db, websiteId)
    const schedule = await crawlSchedule(db, websiteId)
    return {
      website: toPortalWebsite(w),
      health,
      schedule: { effectiveHours: schedule.effectiveHours, lastCompletedAt: schedule.lastCompletedAt, nextRunAt: schedule.nextRunAt, blockedBy: schedule.blockedBy },
    }
  })
}

export async function portalPages(ctx: ClientContext, websiteId: string, q: { status?: DocumentStatus; q?: string; limit: number; offset: number }) {
  return withClientWebsite(ctx, websiteId, async (db) => {
    const { items, total } = await listDocuments(db, websiteId, q)
    return {
      items: items.map((d) => ({
        id: d.id,
        url: d.sourceUrl,
        title: d.title,
        status: d.status,
        language: d.language,
        lastIndexedAt: d.lastIndexedAt,
        updatedAt: d.updatedAt,
      })),
      total,
    }
  })
}

/** Searches, answers, feedback, latency and tokens; the platform's cost estimates are left out. */
export async function portalAnalytics(ctx: ClientContext, websiteId: string, range: DayRange) {
  return withClientWebsite(ctx, websiteId, async (db) => {
    const { days, totals } = await analyticsSeries(db, { projectId: websiteId }, range)
    const noCost = <T extends { costUsd: number }>({ costUsd: _cost, ...rest }: T) => rest
    return {
      range,
      days: days.map(noCost),
      totals: noCost(totals),
      byKey: (await analyticsBreakdown(db, { projectId: websiteId }, range, 'key')).map(noCost),
      byKind: (await usageByKind(db, { projectId: websiteId }, range)).map(({ kind, via, tokens }) => ({ kind, via, tokens })),
    }
  })
}

export async function portalQuestions(ctx: ClientContext, websiteId: string, days?: number) {
  return withClientWebsite(ctx, websiteId, async (db, w) => {
    const window = Math.min(days ?? w.logRetentionDays, w.logRetentionDays)
    return { days: window, retentionDays: w.logRetentionDays, ...(await websiteQuestions(db, websiteId, window)) }
  })
}

// --- integration ---------------------------------------------------------------------------------------------------

/** Keys as a client sees them: who on the platform created one is not shown. */
const toPortalKey = ({ createdBy, projectId: _p, ...k }: Credential) => ({ ...k, createdByTeam: createdBy.startsWith('client_user:') })

export async function portalKeys(ctx: ClientContext, websiteId: string) {
  return withClientWebsite(ctx, websiteId, async (db) => ({ items: (await listCredentials(db, websiteId)).map(toPortalKey) }))
}

export async function portalCreateKey(ctx: ClientContext, websiteId: string, input: { kind: CredentialKind; label: string | null; expiresAt: Date | null; scopes?: Scope[] }) {
  return withClientWebsite(ctx, websiteId, async (db) => {
    const issued = await issueCredential(db, { projectId: websiteId, ...input })
    return { credential: toPortalKey(issued.credential), secret: issued.token }
  })
}

/** The key must belong to this website; otherwise it is "not found", like a key that doesn't exist. */
async function ownKey(db: ProjectDb, websiteId: string, credentialId: string): Promise<Credential> {
  const key = await getCredential(db, credentialId)
  if (!key || key.projectId !== websiteId) throw new ApiError('not_found', 'Key not found')
  return key
}

export async function portalRotateKey(ctx: ClientContext, websiteId: string, credentialId: string, overlapHours: number) {
  return withClientWebsite(ctx, websiteId, async (db) => {
    await ownKey(db, websiteId, credentialId)
    const issued = await rotateCredential(db, credentialId, overlapHours)
    return { credential: toPortalKey(issued.credential), previous: toPortalKey(issued.previous), secret: issued.token }
  })
}

export async function portalRevokeKey(ctx: ClientContext, websiteId: string, credentialId: string) {
  return withClientWebsite(ctx, websiteId, async (db) => {
    await ownKey(db, websiteId, credentialId)
    return { credential: toPortalKey(await revoke(db, credentialId)) }
  })
}

export async function portalSetOrigins(ctx: ClientContext, websiteId: string, origins: string[]) {
  return withClientWebsite(ctx, websiteId, async (db) => ({ website: toPortalWebsite(await applyAllowedOrigins(db, websiteId, origins)) }))
}

export async function portalWidget(ctx: ClientContext, websiteId: string) {
  return withClientWebsite(ctx, websiteId, async (_db, w) => ({ widget: w.widgetConfig, embed: readWidgetManifest() }))
}

export async function portalSetWidget(ctx: ClientContext, websiteId: string, input: z.input<typeof widgetConfigSchema>) {
  return withClientWebsite(ctx, websiteId, (db) => applyWidget(db, websiteId, input))
}
