import { testCmsSource } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'

/** Reachability, published counts and whether the first record of each collection maps to an indexable document. */
export const POST = adminRoute<{ projectId: string }>('cms.test', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return { collections: await testCmsSource(admin, projectId) }
})
