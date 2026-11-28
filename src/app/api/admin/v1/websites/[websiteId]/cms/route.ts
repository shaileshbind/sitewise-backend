import { configureCmsSchema, configureCmsSource, disconnectCmsSource, getCmsSourceView } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

type Params = { websiteId: string }

/** The client's CMS connection (never includes the API key or webhook secret). */
export const GET = adminRoute<Params>('cms.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { source: await getCmsSourceView(admin, projectId) }
})

/** Connect or update. The webhook secret is returned only when first created: store it in the client CMS now. */
export const PUT = adminRoute<Params>('cms.configure', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, configureCmsSchema, 64 * 1024)
  const { source, webhookSecret } = await configureCmsSource(admin, projectId, input)
  return { source, ...(webhookSecret ? { webhookSecret } : {}) }
})

/** Disconnect: CMS documents leave search; crawled copies they replaced come back. */
export const DELETE = adminRoute<Params>('cms.disconnect', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return disconnectCmsSource(admin, projectId)
})
