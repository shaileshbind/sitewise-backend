import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { portalWebsite } from '@/rag/portal/websites'

/** One of the client's websites: status, verification, pages by status, failed and stale pages, crawls. */
export const GET = portalRoute<{ websiteId: string }>('websites.get', async ({ params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalWebsite(client, projectId)
})
