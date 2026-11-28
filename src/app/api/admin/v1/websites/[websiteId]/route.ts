import { getWebsiteOr404, updateWebsiteDetails, updateWebsiteSchema } from '@/rag/websites/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

type Params = { websiteId: string }

export const GET = adminRoute<Params>('websites.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { website: await getWebsiteOr404(admin, projectId) }
})

export const PATCH = adminRoute<Params>('websites.update', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const patch = await readJson(req, updateWebsiteSchema, 64 * 1024)
  return { website: await updateWebsiteDetails(admin, projectId, patch) }
})
