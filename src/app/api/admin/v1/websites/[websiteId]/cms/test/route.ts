import { testCmsSource } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'

/** Reachability, published counts and whether the first record of each collection maps to an indexable document. */
export const POST = adminRoute<{ websiteId: string }>('cms.test', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { collections: await testCmsSource(admin, projectId) }
})
