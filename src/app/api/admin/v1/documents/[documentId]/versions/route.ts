import { adminRoute } from '@/rag/http/adminRoute'
import { documentIdParam, parseParams } from '@/rag/http/params'
import { pageVersions } from '@/rag/markdown/service'

/** A page's Markdown versions, newest first, with which one is current and which one search answers from. */
export const GET = adminRoute<{ documentId: string }>('documents.versions', async ({ params, admin }) => {
  const { documentId } = parseParams(documentIdParam, params)
  return pageVersions(admin, documentId)
})
