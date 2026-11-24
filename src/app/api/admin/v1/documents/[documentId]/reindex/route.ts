import { reindexDocument } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { documentIdParam, parseParams } from '@/rag/http/params'

export const POST = adminRoute<{ documentId: string }>('index.reindex-document', async ({ params, admin }) => {
  const { documentId } = parseParams(documentIdParam, params)
  return { documents: await reindexDocument(admin, documentId) }
})
