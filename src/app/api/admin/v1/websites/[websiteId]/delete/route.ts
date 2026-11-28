import { deleteWebsiteSchema, softDeleteWebsite } from '@/rag/websites/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

/** Soft delete with a grace period and typed confirmation. Data is removed by the cleanup job afterwards. */
export const POST = adminRoute<{ websiteId: string }>('websites.delete', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, deleteWebsiteSchema, 4 * 1024)
  return { website: await softDeleteWebsite(admin, projectId, input) }
})
