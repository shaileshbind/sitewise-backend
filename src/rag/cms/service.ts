import { z } from 'zod'

import { getCoreEnv } from '../config/env'
import { open as openSealed, seal } from '../crypto/aead'
import { getKeyRing } from '../crypto/keys'
import { audit } from '../db/repositories/audit'
import { canIndex, getWebsite, type Website } from '../db/repositories/websites'
import {
  countCmsDocuments,
  deleteCmsSourceRow,
  getCmsSource,
  insertCmsRun,
  listCmsRuns,
  removeAllCmsDocuments,
  setWebhookSecret,
  upsertCmsSource,
  type CmsRun,
  type CmsSourceRow,
} from '../db/repositories/cms'
import { withPlatformTx, type PlatformDb } from '../db/tx'
import { ApiError } from '../http/errors'
import { FetchBlockedError, FetchFailedError } from '../net/safeFetch'
import { systemResolver, validateWebsiteUrl } from '../net/websiteUrl'
import type { AdminContext } from '../tenancy/context'
import { checkUrlPatterns, cmsConfigSchema, type CmsConfig } from './config'
import { mapRecord } from './mapRecord'
import { createPayloadClient, type NetDeps } from './payloadClient'
import { generateWebhookSecret } from './webhookSignature'

/**
 * CMS connection management (section 7, platform admins only). The API key and webhook secret are encrypted at
 * rest (AES-256-GCM bound to the project and column); the key is write-only and the secret is shown once.
 */

export const configureCmsSchema = z
  .object({
    config: cmsConfigSchema,
    /** Required when connecting; omit to keep the stored key. Never returned. */
    apiKey: z.string().min(8).max(500).optional(),
    enabled: z.boolean().default(true),
  })
  .strict()

export type CmsSourceView = {
  publicId: string
  webhookPath: string
  enabled: boolean
  hasApiKey: boolean
  config: CmsConfig
  lastSyncedAt: string | null
  documents: Record<string, number>
  latestRun: CmsRun | null
}

const sealFor = (projectId: string, column: 'token_enc' | 'webhook_secret_enc', value: string) => {
  const s = seal(getKeyRing(), value, { projectId, table: 'rag_content_sources', column })
  return { enc: s.ciphertext, kv: s.keyVersion }
}

async function view(db: PlatformDb, source: CmsSourceRow): Promise<CmsSourceView> {
  const runs = await listCmsRuns(db, source.projectId, 1)
  return {
    publicId: source.publicId,
    webhookPath: `/api/v1/webhooks/payload/${source.publicId}`,
    enabled: source.enabled,
    hasApiKey: source.tokenEnc !== null,
    config: cmsConfigSchema.parse(source.config),
    lastSyncedAt: source.lastSyncedAt,
    documents: await countCmsDocuments(db, source.projectId, source.id),
    latestRun: runs[0] ?? null,
  }
}

async function requireWebsite(db: PlatformDb, projectId: string): Promise<Website> {
  const client = await getWebsite(db, projectId, { forUpdate: true })
  if (!client) throw new ApiError('not_found', 'Website not found')
  if (client.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion')
  return client
}

export async function getCmsSourceView(admin: AdminContext, projectId: string): Promise<CmsSourceView | null> {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    const source = await getCmsSource(db, projectId)
    return source ? view(db, source) : null
  })
}

/**
 * Connect or update the CMS. The base URL passes the same SSRF checks as a website URL; every collection's URL
 * pattern must point at the client's own website. Returns the webhook secret only when it is newly created.
 */
export async function configureCmsSource(
  admin: AdminContext,
  projectId: string,
  rawInput: z.input<typeof configureCmsSchema>,
  net: NetDeps = {},
): Promise<{ source: CmsSourceView; webhookSecret: string | null }> {
  const input = configureCmsSchema.parse(rawInput)
  const base = await validateWebsiteUrl(input.config.baseUrl, net.resolver ?? systemResolver, { allowedPorts: net.allowedPorts, checkAddress: net.checkAddress })
  if (!base.ok) throw new ApiError('invalid_request', `CMS base URL rejected: ${base.reason}`, [{ path: 'config.baseUrl', message: base.reason }])
  const config: CmsConfig = { ...input.config, baseUrl: base.url.replace(/\/+$/, '') }

  return withPlatformTx(admin, async (db) => {
    const client = await requireWebsite(db, projectId)
    const problems = checkUrlPatterns(config, { host: client.websiteHost, includeSubdomains: client.includeSubdomains })
    if (problems.length) throw new ApiError('invalid_request', 'URL patterns must point at the client website', problems.map((message) => ({ path: 'config.collections', message })))

    const existing = await getCmsSource(db, projectId, { forUpdate: true })
    if (!existing && !input.apiKey) throw new ApiError('invalid_request', 'apiKey is required when connecting a CMS')
    const webhookSecret = existing?.webhookSecretEnc ? null : generateWebhookSecret()
    const source = await upsertCmsSource(db, projectId, {
      config,
      enabled: input.enabled,
      token: input.apiKey ? sealFor(projectId, 'token_enc', input.apiKey) : undefined,
      webhookSecret: webhookSecret ? sealFor(projectId, 'webhook_secret_enc', webhookSecret) : undefined,
    })
    await audit(db, {
      action: existing ? 'cms.update' : 'cms.connect',
      targetType: 'cms_source',
      targetId: source.publicId,
      projectId,
      details: { baseUrl: config.baseUrl, collections: config.collections.map((c) => c.slug), enabled: input.enabled, apiKeyChanged: !!input.apiKey },
    })
    return { source: await view(db, source), webhookSecret }
  })
}

export async function rotateWebhookSecret(admin: AdminContext, projectId: string): Promise<string> {
  return withPlatformTx(admin, async (db) => {
    await requireWebsite(db, projectId)
    const source = await getCmsSource(db, projectId, { forUpdate: true })
    if (!source) throw new ApiError('not_found', 'No CMS is connected for this website')
    const secret = generateWebhookSecret()
    await setWebhookSecret(db, source.id, sealFor(projectId, 'webhook_secret_enc', secret))
    await audit(db, { action: 'cms.webhook_secret_rotate', targetType: 'cms_source', targetId: source.publicId, projectId })
    return secret
  })
}

export async function startCmsSync(admin: AdminContext, projectId: string): Promise<CmsRun> {
  return withPlatformTx(admin, async (db) => {
    const client = await requireWebsite(db, projectId)
    if (!canIndex(client)) throw new ApiError('conflict', 'Only an active website of an active or pending client can be indexed')
    const source = await getCmsSource(db, projectId)
    if (!source) throw new ApiError('not_found', 'No CMS is connected for this website')
    if (!source.enabled) throw new ApiError('conflict', 'The CMS connection is disabled')
    const config = cmsConfigSchema.parse(source.config)
    try {
      const run = await insertCmsRun(db, {
        projectId,
        sourceId: source.id,
        kind: 'backfill',
        collections: config.collections.map((c) => c.slug),
        createdBy: admin.actor.type === 'admin' ? `admin:${admin.actor.userId}` : `system:${admin.actor.job}`,
      })
      await audit(db, { action: 'cms.backfill', targetType: 'cms_run', targetId: run.id, projectId })
      return run
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ApiError('conflict', 'A CMS sync is already running for this website')
      throw err
    }
  })
}

export async function listCmsSyncRuns(admin: AdminContext, projectId: string): Promise<CmsRun[]> {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    return listCmsRuns(db, projectId, 20)
  })
}

/** Disconnect: CMS documents leave search, crawled copies they superseded come back, runs and secrets are deleted. */
export async function disconnectCmsSource(admin: AdminContext, projectId: string): Promise<{ removedDocuments: number }> {
  return withPlatformTx(admin, async (db) => {
    await requireWebsite(db, projectId)
    const source = await getCmsSource(db, projectId, { forUpdate: true })
    if (!source) throw new ApiError('not_found', 'No CMS is connected for this website')
    const removed = await removeAllCmsDocuments(db, projectId, source.id)
    await deleteCmsSourceRow(db, source.id)
    await audit(db, { action: 'cms.disconnect', targetType: 'cms_source', targetId: source.publicId, projectId, details: { removedDocuments: removed } })
    return { removedDocuments: removed }
  })
}

export type CollectionTest = {
  collection: string
  ok: boolean
  publishedCount?: number
  sample?: { recordId: string; indexable: boolean; reason?: string; title?: string | null; url?: string; bodyChars?: number }
  error?: string
}

/**
 * Checks the connection with the stored key: each collection is reachable, how many records are published, and
 * whether the first one maps to an indexable document. Returns counts and a title/URL only, no content.
 */
export async function testCmsSource(admin: AdminContext, projectId: string, net: NetDeps = {}): Promise<CollectionTest[]> {
  const { client, source } = await withPlatformTx(admin, async (db) => {
    const c = await getWebsite(db, projectId)
    if (!c) throw new ApiError('not_found', 'Website not found')
    const s = await getCmsSource(db, projectId)
    if (!s?.tokenEnc || s.tokenKv === null) throw new ApiError('not_found', 'No CMS is connected for this website')
    return { client: c, source: s }
  })
  const config = cmsConfigSchema.parse(source.config)
  const apiKey = openSealed(getKeyRing(), { ciphertext: source.tokenEnc!, keyVersion: source.tokenKv! }, { projectId, table: 'rag_content_sources', column: 'token_enc' })
  const cms = createPayloadClient({ baseUrl: config.baseUrl, authCollection: config.authCollection, apiKey, userAgent: getCoreEnv().CRAWLER_USER_AGENT, ...net })
  const results: CollectionTest[] = []
  try {
    for (const c of config.collections) {
      try {
        const page = await cms.listPublished(c, 1, 1)
        const first = page.docs[0]
        const mapped = first ? mapRecord(first, c, { host: client.websiteHost, includeSubdomains: client.includeSubdomains }) : null
        results.push({
          collection: c.slug,
          ok: true,
          publishedCount: page.totalDocs,
          sample: mapped
            ? mapped.ok
              ? { recordId: mapped.recordId, indexable: true, title: mapped.title, url: mapped.url, bodyChars: mapped.body.length }
              : { recordId: mapped.recordId, indexable: false, reason: mapped.reason }
            : undefined,
        })
      } catch (err) {
        const reason = err instanceof FetchFailedError || err instanceof FetchBlockedError ? err.reason : (err as Error).message
        results.push({ collection: c.slug, ok: false, error: reason })
      }
    }
  } finally {
    await cms.close()
  }
  return results
}
