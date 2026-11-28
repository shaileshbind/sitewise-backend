import { changeWebsiteStatus } from '@/rag/websites/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'

export const POST = adminRoute<{ websiteId: string }>('websites.activate', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { website: await changeWebsiteStatus(admin, projectId, 'active') }
})
