import { reindexClient } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'

/** Re-chunks every indexed, failed or pending document. Unchanged chunks keep their vectors (no provider calls). */
export const POST = adminRoute<{ projectId: string }>('index.reindex-client', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return { documents: await reindexClient(admin, projectId) }
})
