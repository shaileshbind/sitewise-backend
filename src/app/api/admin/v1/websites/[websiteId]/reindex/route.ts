import { reindexClient } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'

/** Re-chunks every indexed, failed or pending document. Unchanged chunks keep their vectors (no provider calls). */
export const POST = adminRoute<{ websiteId: string }>('index.reindex-website', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { documents: await reindexClient(admin, projectId) }
})
