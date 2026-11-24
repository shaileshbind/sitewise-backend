import { documentChunks } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { documentIdParam, parseParams } from '@/rag/http/params'

/** The stored chunks of a document (what retrieval will see). */
export const GET = adminRoute<{ documentId: string }>('index.chunks', async ({ params, admin }) => {
  const { documentId } = parseParams(documentIdParam, params)
  return { items: await documentChunks(admin, documentId) }
})
