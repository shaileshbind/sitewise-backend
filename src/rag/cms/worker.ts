import { getCoreEnv } from '../config/env'
import { open as openSealed } from '../crypto/aead'
import { getKeyRing } from '../crypto/keys'
import { canIndex, getOwnWebsite, type Website } from '../db/repositories/websites'
import {
  addRunProgress,
  cmsDocumentsNotSeen,
  findCmsDocument,
  finishCmsRun,
  getCmsRun,
  getCmsSourceById,
  markSourceSynced,
  removeCmsDocument,
  upsertCmsDocument,
  type CmsRun,
  type CmsSourceRow,
} from '../db/repositories/cms'
import { withProjectTx } from '../db/tx'
import { backoffSeconds, type JobPayloads, type JobQueue } from '../jobs/queue'
import { log } from '../logging/logger'
import { FetchBlockedError, FetchFailedError } from '../net/safeFetch'
import { createProjectContext, type ProjectContext } from '../tenancy/context'
import { cmsConfigSchema, type CmsCollectionConfig, type CmsConfig } from './config'
import { mapRecord } from './mapRecord'
import { createPayloadClient, type NetDeps, type PayloadClient } from './payloadClient'

/**
 * CMS indexing jobs (section 7). Like the crawler, every task re-loads the client and the source, stops if either
 * is no longer active, and works only inside a project-scoped transaction. Webhook payloads never carry content:
 * each record is re-read from the CMS with the read-only key.
 */

export type CmsDeps = NetDeps & { queue: JobQueue; maxAttempts?: number }

const MAX_ATTEMPTS = 3
/** A run that would remove more than this share of a source's documents (and over the floor) holds removals back. */
const MASS_REMOVAL_SHARE = 0.5
const MASS_REMOVAL_FLOOR = 20

const systemContext = (projectId: string, job: string): ProjectContext =>
  createProjectContext({ projectId, actor: { type: 'system', job }, scopes: [], meta: { requestId: `job_${job}`, ip: null } })

type Loaded = { client: Website; source: CmsSourceRow; config: CmsConfig }

/** The website must be indexable and the source enabled, configured and holding a key. */
async function loadSource(ctx: ProjectContext, sourceId: string): Promise<Loaded | null> {
  return withProjectTx(ctx, async (db) => {
    const client = await getOwnWebsite(db)
    if (!client || !canIndex(client)) return null
    const source = await getCmsSourceById(db, sourceId)
    if (!source || !source.enabled || !source.tokenEnc || source.tokenKv === null) return null
    const config = cmsConfigSchema.safeParse(source.config)
    if (!config.success) return null
    return { client, source, config: config.data }
  })
}

export function cmsClientFor(l: Loaded, deps: NetDeps): PayloadClient {
  const apiKey = openSealed(getKeyRing(), { ciphertext: l.source.tokenEnc!, keyVersion: l.source.tokenKv! }, {
    projectId: l.client.projectId,
    table: 'rag_content_sources',
    column: 'token_enc',
  })
  return createPayloadClient({
    baseUrl: l.config.baseUrl,
    authCollection: l.config.authCollection,
    apiKey,
    userAgent: getCoreEnv().CRAWLER_USER_AGENT,
    resolver: deps.resolver,
    checkAddress: deps.checkAddress,
    allowedPorts: deps.allowedPorts,
  })
}

const siteOf = (c: Website) => ({ host: c.websiteHost, includeSubdomains: c.includeSubdomains, exclude: c.indexingConfig.excludePatterns })

// --- cms.sync-record (webhook) -------------------------------------------------------------------------------------

export async function handleCmsSyncRecord(data: JobPayloads['cms.sync-record'], deps: CmsDeps): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
  const ctx = systemContext(data.projectId, 'cms.sync-record')
  const loaded = await loadSource(ctx, data.sourceId)
  if (!loaded) return 'skipped'
  const collection = loaded.config.collections.find((c) => c.slug === data.collection)
  if (!collection) return 'skipped' // not a collection this client indexes

  const cms = cmsClientFor(loaded, deps)
  try {
    // Re-read from the CMS: deleted or unpublished records come back as null.
    const record = await cms.getPublished(collection, data.recordId)
    const mapped = record ? mapRecord(record, collection, siteOf(loaded.client)) : null
    return await withProjectTx(ctx, async (db) => {
      const existing = await findCmsDocument(db, collection.slug, data.recordId)
      if (!mapped || !mapped.ok) {
        if (existing) await removeCmsDocument(db, existing.id)
        return existing ? 'removed' : 'skipped'
      }
      const saved = await upsertCmsDocument(db, {
        sourceId: loaded.source.id,
        collection: collection.slug,
        recordId: mapped.recordId,
        url: mapped.url,
        title: mapped.title,
        language: mapped.language,
        body: mapped.body,
        metadata: mapped.metadata,
        contentHash: mapped.contentHash,
        runId: null,
      })
      return saved.changed ? 'indexed' : 'unchanged'
    })
  } finally {
    await cms.close()
  }
}

// --- cms.sync-page (backfill / reconcile) ----------------------------------------------------------------------------

export async function enqueueRunPages(queue: JobQueue, run: CmsRun): Promise<void> {
  await queue.sendMany(
    'cms.sync-page',
    run.collections.map((collection) => ({
      data: { projectId: run.projectId, runId: run.id, collection, page: 1, attempt: 0 },
      opts: { singletonKey: `cms:${run.id}:${collection}:1:0`, groupId: run.projectId },
    })),
  )
}

export async function handleCmsSyncPage(data: JobPayloads['cms.sync-page'], deps: CmsDeps): Promise<void> {
  const ctx = systemContext(data.projectId, 'cms.sync-page')
  const run = await withProjectTx(ctx, (db) => getCmsRun(db, data.runId))
  if (!run || run.state !== 'running') return
  const loaded = await loadSource(ctx, run.sourceId)
  if (!loaded) {
    await withProjectTx(ctx, (db) => finishCmsRun(db, run.id, 'cancelled', { error: 'Website or client inactive, or CMS source disabled' }))
    return
  }
  const collection = loaded.config.collections.find((c) => c.slug === data.collection)
  if (!collection) {
    await withProjectTx(ctx, (db) => finishCmsRun(db, run.id, 'failed', { error: `Collection ${data.collection} is no longer configured` }))
    return
  }

  const cms = cmsClientFor(loaded, deps)
  let page: Awaited<ReturnType<PayloadClient['listPublished']>>
  try {
    page = await cms.listPublished(collection, data.page)
  } catch (err) {
    await cms.close()
    const retryable = err instanceof FetchFailedError && err.retryable
    if (retryable && data.attempt + 1 < (deps.maxAttempts ?? MAX_ATTEMPTS)) {
      await deps.queue.send(
        'cms.sync-page',
        { ...data, attempt: data.attempt + 1 },
        { singletonKey: `cms:${run.id}:${data.collection}:${data.page}:${data.attempt + 1}`, groupId: data.projectId, startAfterSeconds: backoffSeconds(data.attempt + 1) },
      )
      return
    }
    // A failed page means the run did not see everything: fail it and remove nothing.
    const reason = err instanceof FetchFailedError || err instanceof FetchBlockedError ? err.reason : (err as Error).message
    await withProjectTx(ctx, (db) => finishCmsRun(db, run.id, 'failed', { error: `${data.collection} page ${data.page}: ${reason}`.slice(0, 1000) }))
    return
  }
  await cms.close()

  const nextPage = page.hasNextPage
  const after = await withProjectTx(ctx, async (db) => {
    const locked = await getCmsRun(db, run.id, { forUpdate: true })
    if (!locked || locked.state !== 'running') return null
    let indexed = 0
    let unchanged = 0
    let failed = 0
    const errors: CmsRun['errors'] = []
    for (const record of page.docs) {
      const mapped = mapRecord(record, collection, siteOf(loaded.client))
      if (!mapped.ok) {
        // Listed as published but not indexable: surface it so an admin can fix the field map or URL pattern.
        if (mapped.reason !== 'unpublished' && mapped.reason !== 'excluded') {
          failed++
          errors.push({ collection: collection.slug, recordId: mapped.recordId, reason: mapped.reason })
        }
        continue
      }
      const saved = await upsertCmsDocument(db, {
        sourceId: loaded.source.id,
        collection: collection.slug,
        recordId: mapped.recordId,
        url: mapped.url,
        title: mapped.title,
        language: mapped.language,
        body: mapped.body,
        metadata: mapped.metadata,
        contentHash: mapped.contentHash,
        runId: run.id,
      })
      if (saved.changed) indexed++
      else unchanged++
    }
    const updated = await addRunProgress(db, run.id, {
      publishedTotal: data.page === 1 ? page.totalDocs : 0,
      processed: page.docs.length,
      indexed,
      unchanged,
      failed,
      errors,
      pagesPendingDelta: nextPage ? 0 : -1,
    })
    if (updated.pagesPending === 0) await completeRun(db, updated, loaded)
    return updated
  })
  if (after && nextPage) {
    await deps.queue.send(
      'cms.sync-page',
      { ...data, page: data.page + 1, attempt: 0 },
      { singletonKey: `cms:${run.id}:${data.collection}:${data.page + 1}:0`, groupId: data.projectId },
    )
  }
}

/** Every page read: remove CMS documents the run didn't confirm, unless that would remove a suspicious amount. */
async function completeRun(db: Parameters<typeof cmsDocumentsNotSeen>[0], run: CmsRun, loaded: Loaded): Promise<void> {
  const unseen = await cmsDocumentsNotSeen(db, loaded.source.id, run.id, loaded.config.collections.map((c) => c.slug))
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rag_documents WHERE project_id = $1 AND source_id = $2`, [
    db.ctx.projectId,
    loaded.source.id,
  ])
  const existing = rows[0]!.n
  if (unseen.length > MASS_REMOVAL_FLOOR && unseen.length > existing * MASS_REMOVAL_SHARE) {
    log.warn('cms run held back mass removal', { projectId: run.projectId, runId: run.id, unseen: unseen.length, existing })
    await finishCmsRun(db, run.id, 'completed', {
      error: `${unseen.length} of ${existing} documents were not found on the CMS; removal held back. Check the API key's access, then run a backfill.`,
    })
    return
  }
  for (const id of unseen) await removeCmsDocument(db, id)
  await finishCmsRun(db, run.id, 'completed', { removed: unseen.length })
  await markSourceSynced(db, loaded.source.id)
}

export type { CmsCollectionConfig }
