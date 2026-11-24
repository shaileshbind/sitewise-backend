import { reserveEmbedBudget } from '../ai/budget'
import { EmbeddingError, toVectorLiteral, type EmbeddingProvider } from '../ai/embeddings'
import { embeddingProviderFor, ProviderUnavailableError, type SpaceInfo } from '../ai/registry'
import { chunkDocument } from '../chunking/chunker'
import { getOwnClient, type Client } from '../db/repositories/clients'
import {
  chunkHashes,
  chunksMissingVectors,
  completeReembedIfReady,
  getSpace,
  insertVectors,
  loadDocumentForIndex,
  markIndexed,
  markIndexFailure,
  recordUsage,
  releaseIndexClaim,
  replaceChunks,
  reuseVectorsByHash,
  vectorsOfDocument,
  type ChunkToEmbed,
} from '../db/repositories/chunks'
import { withProjectTx } from '../db/tx'
import type { JobPayloads, JobQueue } from '../jobs/queue'
import { log } from '../logging/logger'
import { createProjectContext, type ProjectContext } from '../tenancy/context'

/**
 * Indexing jobs (section 8): pending document → chunks → vectors → indexed. Each step is resumable:
 *
 * 1. Chunk the document and store the chunks (vectors of unchanged chunks are carried over by content hash, and
 *    exact duplicates elsewhere in the project are reused instead of re-embedded).
 * 2. Embed the chunks still missing a vector, one batch at a time, within the platform-wide provider budget. Each
 *    batch is saved as it completes, so a budget pause or a crash never repeats paid work.
 * 3. When every chunk has a vector in the project's active space (and the re-embed target, during a model change),
 *    mark the document indexed, but only if it still has the content that was chunked.
 *
 * The document stays out of search (status 'pending') until step 3.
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
export function textSearchConfigFor(client: Client, language: string | null): string {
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

/** Embeds up to `maxBatches` batches of missing vectors (for one document, or the whole project when null). */
async function embedMissing(ctx: ProjectContext, space: SpaceInfo, documentId: string | null, maxBatches: number): Promise<EmbedOutcome> {
  const provider = embeddingProviderFor(space)
  await withProjectTx(ctx, (db) => reuseVectorsByHash(db, space, documentId))
  for (let b = 0; b < maxBatches; b++) {
    const missing = await withProjectTx(ctx, (db) => chunksMissingVectors(db, space, documentId, provider.maxBatch))
    if (missing.length === 0) return { done: true }
    const batch = batchesOf(missing, provider)[0]!
    const tokens = batch.reduce((s, c) => s + c.tokens, 0)
    const budget = await reserveEmbedBudget(tokens)
    if (!budget.ok) return { done: false, retryAfterSeconds: budget.retryAfterSeconds }
    const vectors = await provider.embedDocuments(batch.map((c) => ({ text: c.text })))
    await withProjectTx(ctx, async (db) => {
      await insertVectors(db, space, batch.map((c, i) => ({ chunkId: c.id, vector: toVectorLiteral(vectors[i]!) })))
      await recordUsage(db, { kind: 'embed_document', provider: provider.provider, model: provider.model, requests: 1, inputTokens: tokens })
    })
  }
  const left = await withProjectTx(ctx, (db) => chunksMissingVectors(db, space, documentId, 1))
  return left.length ? { done: false, retryAfterSeconds: 0 } : { done: true }
}

async function spacesFor(ctx: ProjectContext, client: Client): Promise<SpaceInfo[]> {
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

  // 1. Re-check, chunk, store chunks (carrying over unchanged vectors).
  const prepared = await withProjectTx(ctx, async (db) => {
    const client = await getOwnClient(db)
    const doc = await loadDocumentForIndex(db, data.documentId, { forUpdate: true })
    if (!client || client.status !== 'active' || !doc || doc.status !== 'pending') {
      if (doc) await releaseIndexClaim(db, doc.id)
      return null
    }
    return { client, doc }
  })
  if (!prepared) return 'skipped'
  const { client, doc } = prepared

  try {
    const spaces = await spacesFor(ctx, client)
    const chunks = chunkDocument({ title: doc.title, body: doc.body })
    await withProjectTx(ctx, async (db) => {
      const current = await chunkHashes(db, doc.id)
      const next = chunks.map((c) => c.contentHash.toString('hex'))
      if (current.length === next.length && current.every((h, i) => h === next[i])) return // already chunked (resumed task)
      const carried = new Map<number, Map<string, string>>()
      for (const s of spaces) carried.set(s.id, await vectorsOfDocument(db, s, doc.id))
      const ids = await replaceChunks(db, doc, chunks, textSearchConfigFor(client, doc.language))
      for (const s of spaces) {
        const old = carried.get(s.id)!
        await insertVectors(
          db,
          s,
          ids.flatMap((id, i) => {
            const v = old.get(chunks[i]!.contentHash.toString('hex'))
            return v ? [{ chunkId: id, vector: v }] : []
          }),
        )
      }
    })

    // 2. Embed what is missing, per space.
    for (const space of spaces) {
      const r = await embedMissing(ctx, space, doc.id, deps.batchesPerTask ?? BATCHES_PER_TASK)
      if (!r.done) {
        // Budget exhausted or more batches to go: continue later, keeping the claim so nobody else picks it up.
        await deps.queue.send('doc.index', data, { singletonKey: `index:${doc.id}:${Date.now()}`, groupId: data.projectId, startAfterSeconds: r.retryAfterSeconds })
        return 'waiting'
      }
    }

    // 3. Done, if the document didn't change meanwhile (if it did, it is still pending and will be re-run).
    const ok = await withProjectTx(ctx, async (db) => {
      const indexed = await markIndexed(db, doc.id, doc.contentHash)
      if (!indexed) await releaseIndexClaim(db, doc.id)
      return indexed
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
    const client = await getOwnClient(db)
    if (!client || client.status !== 'active' || client.reembedTargetSpace !== data.spaceId) return null
    return getSpace(db, data.spaceId)
  })
  if (!target) return 'skipped'
  try {
    const r = await embedMissing(ctx, target, null, deps.batchesPerTask ?? BATCHES_PER_TASK)
    if (!r.done) return 'progress'
  } catch (err) {
    if (err instanceof ProviderUnavailableError) return 'skipped'
    throw err
  }
  const switched = await withProjectTx(ctx, (db) => completeReembedIfReady(db, target))
  if (switched) log.info('embedding space switched', { projectId: data.projectId, spaceId: target.id })
  return switched ? 'switched' : 'progress'
}
