import { reserveEmbedBudget, reserveIndexShare } from '../ai/budget'
import { embedDocumentsWithUsage, EmbeddingError, toVectorLiteral, type EmbeddingProvider } from '../ai/embeddings'
import { embeddingProviderFor, ProviderUnavailableError, type SpaceInfo } from '../ai/registry'
import { chunkDocument } from '../chunking/chunker'
import { canIndex, getOwnWebsite, type Website } from '../db/repositories/websites'
import {
  buildChunkHashes,
  chunksMissingVectors,
  completeBuild,
  completeReembedIfReady,
  getSpace,
  insertVectors,
  loadDocumentForIndex,
  markIndexFailure,
  recordUsage,
  releaseIndexClaim,
  reuseVectorsByHash,
  startBuild,
  type ChunkToEmbed,
} from '../db/repositories/chunks'
import { withProjectTx } from '../db/tx'
import type { JobPayloads, JobQueue } from '../jobs/queue'
import { log } from '../logging/logger'
import { createProjectContext, type ProjectContext } from '../tenancy/context'

/**
 * Indexing jobs (section 8, PLAN_V2 §8): pending document → a new generation of chunks → vectors → live. Each step
 * is resumable:
 *
 * 1. Chunk the document's current version into a new generation (or resume an unfinished build of that version).
 * 2. Embed the chunks still missing a vector, one batch at a time, within the platform-wide provider budget. Vectors
 *    of identical text already stored in this project are reused first, so unchanged chunks cost nothing. Each batch
 *    is saved as it completes, so a budget pause or a crash never repeats paid work.
 * 3. When every chunk has a vector in the project's active space (and the re-embed target, during a model change),
 *    the generation goes live in one transaction and the previous one is deleted.
 *
 * Until step 3 the previous generation keeps answering searches, so a changed page never drops out of search.
 */

export type IndexDeps = { queue: JobQueue; maxAttempts?: number; batchesPerTask?: number }

const MAX_ATTEMPTS = 5
const BATCHES_PER_TASK = 4

const systemContext = (projectId: string, job: string): ProjectContext =>
  createProjectContext({ projectId, actor: { type: 'system', job }, scopes: [], meta: { requestId: `job_${job}`, ip: null } })

const TS_CONFIG_BY_LANGUAGE: Record<string, string> = {
  en: 'english',
  fr: 'french',
  de: 'german',
  es: 'spanish',
  it: 'italian',
  pt: 'portuguese',
  nl: 'dutch',
}

/** Full-text configuration: the client's setting, else the document language, else language-neutral 'simple'. */
export function textSearchConfigFor(client: Website, language: string | null): string {
  if (client.indexingConfig.textSearchConfig) return client.indexingConfig.textSearchConfig
  const primary = language?.toLowerCase().split(/[-_]/)[0]
  return (primary && TS_CONFIG_BY_LANGUAGE[primary]) || 'simple'
}

/** Batches that respect both the provider's item and token limits. */
function batchesOf(chunks: ChunkToEmbed[], provider: EmbeddingProvider): ChunkToEmbed[][] {
  const out: ChunkToEmbed[][] = []
  let cur: ChunkToEmbed[] = []
  let tokens = 0
  for (const c of chunks) {
    if (cur.length && (cur.length >= provider.maxBatch || tokens + c.tokens > provider.maxBatchTokens)) {
      out.push(cur)
      cur = []
      tokens = 0
    }
    cur.push(c)
    tokens += c.tokens
  }
  if (cur.length) out.push(cur)
  return out
}

type EmbedOutcome = { done: true } | { done: false; retryAfterSeconds: number }

/**
 * Embeds up to `maxBatches` batches of missing vectors (for one document, or the whole project when null). With a
 * client ID, each request also counts against that client's daily indexing share.
 */
async function embedMissing(ctx: ProjectContext, space: SpaceInfo, documentId: string | null, maxBatches: number, clientId: string | null): Promise<EmbedOutcome> {
  const provider = embeddingProviderFor(space)
  await withProjectTx(ctx, (db) => reuseVectorsByHash(db, space, documentId))
  for (let b = 0; b < maxBatches; b++) {
    const missing = await withProjectTx(ctx, (db) => chunksMissingVectors(db, space, documentId, provider.maxBatch))
    if (missing.length === 0) return { done: true }
    const batch = batchesOf(missing, provider)[0]!
    const tokens = batch.reduce((s, c) => s + c.tokens, 0)
    if (clientId) {
      const share = await reserveIndexShare(clientId)
      if (!share.ok) return { done: false, retryAfterSeconds: share.retryAfterSeconds }
    }
    const budget = await reserveEmbedBudget(tokens)
    if (!budget.ok) return { done: false, retryAfterSeconds: budget.retryAfterSeconds }
    const { vectors, inputTokens } = await embedDocumentsWithUsage(provider, batch.map((c) => ({ text: c.text })))
    await withProjectTx(ctx, async (db) => {
      await insertVectors(db, space, batch.map((c, i) => ({ chunkId: c.id, vector: toVectorLiteral(vectors[i]!) })))
      await recordUsage(db, {
        kind: 'embed_document',
        provider: provider.provider,
        model: provider.model,
        requests: 1,
        inputTokens,
        estimatedInputTokens: inputTokens === null ? tokens : null,
        via: 'indexing',
      })
    })
  }
  const left = await withProjectTx(ctx, (db) => chunksMissingVectors(db, space, documentId, 1))
  return left.length ? { done: false, retryAfterSeconds: 0 } : { done: true }
}

async function spacesFor(ctx: ProjectContext, client: Website): Promise<SpaceInfo[]> {
  return withProjectTx(ctx, async (db) => {
    const ids = [client.activeEmbeddingSpace, client.reembedTargetSpace].filter((x): x is number => typeof x === 'number')
    const spaces: SpaceInfo[] = []
    for (const id of [...new Set(ids)]) {
      const s = await getSpace(db, id)
      if (s) spaces.push(s)
    }
    return spaces
  })
}

// --- doc.index -----------------------------------------------------------------------------------------------------

export async function handleDocIndex(data: JobPayloads['doc.index'], deps: IndexDeps): Promise<'indexed' | 'waiting' | 'skipped' | 'failed'> {
  const ctx = systemContext(data.projectId, 'doc.index')
  const maxAttempts = deps.maxAttempts ?? MAX_ATTEMPTS

  // 1. Re-check, then resume this version's unfinished build or start a new generation.
  const prepared = await withProjectTx(ctx, async (db) => {
    const client = await getOwnWebsite(db)
    const doc = await loadDocumentForIndex(db, data.documentId, { forUpdate: true })
    if (!client || !canIndex(client) || !doc || doc.status !== 'pending') {
      if (doc) await releaseIndexClaim(db, doc.id)
      return null
    }
    const chunks = chunkDocument({ title: doc.title, body: doc.body })
    const want = chunks.map((c) => c.contentHash.toString('hex'))
    const have = doc.buildVersion === doc.currentVersion ? await buildChunkHashes(db, doc) : []
    const resumable = doc.buildGeneration !== null && have.length === want.length && have.every((h, i) => h === want[i])
    const generation = resumable ? doc.buildGeneration! : await startBuild(db, doc, chunks, textSearchConfigFor(client, doc.language))
    return { client, doc, generation }
  })
  if (!prepared) return 'skipped'
  const { client, doc, generation } = prepared

  try {
    const spaces = await spacesFor(ctx, client)

    // 2. Embed what is missing, per space.
    for (const space of spaces) {
      const r = await embedMissing(ctx, space, doc.id, deps.batchesPerTask ?? BATCHES_PER_TASK, client.clientId)
      if (!r.done) {
        // Budget exhausted or more batches to go: continue later, keeping the claim so nobody else picks it up.
        await deps.queue.send('doc.index', data, { singletonKey: `index:${doc.id}:${Date.now()}`, groupId: data.projectId, startAfterSeconds: r.retryAfterSeconds })
        return 'waiting'
      }
    }

    // 3. The new generation goes live, if the document didn't change meanwhile (if it did, it stays pending and the
    //    next run builds the newer version; unchanged chunks keep their vectors).
    const ok = await withProjectTx(ctx, async (db) => {
      const live = await completeBuild(db, doc.id, generation)
      if (!live) await releaseIndexClaim(db, doc.id)
      return live
    })
    return ok ? 'indexed' : 'skipped'
  } catch (err) {
    if (err instanceof ProviderUnavailableError) {
      // Not the document's fault: leave it pending for when the provider is configured.
      await withProjectTx(ctx, (db) => releaseIndexClaim(db, doc.id))
      log.warn('indexing paused: provider unavailable', { projectId: data.projectId, reason: err.message })
      return 'skipped'
    }
    const permanent = err instanceof EmbeddingError && !err.retryable
    const message = err instanceof EmbeddingError ? err.message : 'unexpected indexing error'
    if (!(err instanceof EmbeddingError)) log.error('indexing error', { projectId: data.projectId, documentId: doc.id, err })
    const outcome = await withProjectTx(ctx, (db) => markIndexFailure(db, doc.id, message, { permanent, maxAttempts }))
    return outcome === 'failed' ? 'failed' : 'waiting'
  }
}

// --- embed.reembed (model change) ----------------------------------------------------------------------------------

/** Fills the target space for a project's chunks, then switches the project to it atomically (ADR-006). */
export async function handleReembed(data: JobPayloads['embed.reembed'], deps: IndexDeps): Promise<'switched' | 'progress' | 'skipped'> {
  const ctx = systemContext(data.projectId, 'embed.reembed')
  const target = await withProjectTx(ctx, async (db) => {
    const client = await getOwnWebsite(db)
    if (!client || !canIndex(client) || client.reembedTargetSpace !== data.spaceId) return null
    return getSpace(db, data.spaceId)
  })
  if (!target) return 'skipped'
  try {
    const r = await embedMissing(ctx, target, null, deps.batchesPerTask ?? BATCHES_PER_TASK, null)
    if (!r.done) return 'progress'
  } catch (err) {
    if (err instanceof ProviderUnavailableError) return 'skipped'
    throw err
  }
  const switched = await withProjectTx(ctx, (db) => completeReembedIfReady(db, target))
  if (switched) log.info('embedding space switched', { projectId: data.projectId, spaceId: target.id })
  return switched ? 'switched' : 'progress'
}
