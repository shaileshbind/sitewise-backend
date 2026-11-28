import { getIndexStatus } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'

/** Documents by status, chunk count, vectors per embedding space, active space and any model change in progress. */
export const GET = adminRoute<{ websiteId: string }>('index.status', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { index: await getIndexStatus(admin, projectId) }
})
