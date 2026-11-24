import { getDocument } from '@/rag/db/repositories/documents'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { documentIdParam, parseParams } from '@/rag/http/params'

/** A stored document with its cleaned text (what will be chunked and embedded). */
export const GET = adminRoute<{ documentId: string }>('documents.get', async ({ params, admin }) => {
  const { documentId } = parseParams(documentIdParam, params)
  const document = await withPlatformTx(admin, (db) => getDocument(db, documentId))
  if (!document) throw new ApiError('not_found', 'Document not found')
  return { document }
})
