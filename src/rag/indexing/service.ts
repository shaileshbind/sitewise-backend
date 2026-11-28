import { audit } from '../db/repositories/audit'
import { canIndex, getWebsite } from '../db/repositories/websites'
import { getDocument } from '../db/repositories/documents'
import { getSpace, indexStatus, listChunksOfDocument, listSpaces, requestReindex } from '../db/repositories/chunks'
import { withPlatformTx } from '../db/tx'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'

/** Admin operations for indexing and embedding spaces (platform admins only, audited). */

export async function getIndexStatus(admin: AdminContext, projectId: string) {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    return indexStatus(db, projectId)
  })
}

export async function reindexClient(admin: AdminContext, projectId: string): Promise<number> {
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    const n = await requestReindex(db, projectId)
    await audit(db, { action: 'index.reindex_client', targetType: 'client', targetId: projectId, projectId, details: { documents: n } })
    return n
  })
}

export async function reindexDocument(admin: AdminContext, documentId: string): Promise<number> {
  return withPlatformTx(admin, async (db) => {
    const doc = await getDocument(db, documentId)
    if (!doc) throw new ApiError('not_found', 'Document not found')
    const n = await requestReindex(db, doc.projectId, documentId)
    if (n === 0) throw new ApiError('conflict', `A ${doc.status} document is not indexed (only indexed, failed or pending documents can be re-indexed)`)
    await audit(db, { action: 'index.reindex_document', targetType: 'document', targetId: documentId, projectId: doc.projectId })
    return n
  })
}

export async function documentChunks(admin: AdminContext, documentId: string) {
  return withPlatformTx(admin, async (db) => {
    if (!(await getDocument(db, documentId))) throw new ApiError('not_found', 'Document not found')
    return listChunksOfDocument(db, documentId)
  })
}

export async function embeddingSpaces(admin: AdminContext) {
  return withPlatformTx(admin, (db) => listSpaces(db))
}

/**
 * Starts a model change for one client: every chunk is embedded into the target space in the background, then the
 * client switches to it atomically once counts match. Searches keep using the current space until then.
 */
export async function startReembed(admin: AdminContext, projectId: string, spaceId: number) {
  return withPlatformTx(admin, async (db) => {
    const client = await getWebsite(db, projectId, { forUpdate: true })
    if (!client) throw new ApiError('not_found', 'Website not found')
    if (!canIndex(client)) throw new ApiError('conflict', 'Only an active website of an active or pending client can be re-embedded')
    const space = await getSpace(db, spaceId)
    if (!space || space.status === 'retired') throw new ApiError('invalid_request', 'Unknown or retired embedding space')
    if (client.activeEmbeddingSpace === spaceId) throw new ApiError('conflict', 'The client already uses this embedding space')
    await db.query(`UPDATE rag_websites SET reembed_target_space = $2, updated_at = now() WHERE project_id = $1`, [projectId, spaceId])
    await audit(db, {
      action: 'index.reembed_start',
      targetType: 'client',
      targetId: projectId,
      projectId,
      details: { from: client.activeEmbeddingSpace, to: spaceId, model: space.model, dimensions: space.dimensions },
    })
    return { activeEmbeddingSpace: client.activeEmbeddingSpace, reembedTargetSpace: spaceId }
  })
}
