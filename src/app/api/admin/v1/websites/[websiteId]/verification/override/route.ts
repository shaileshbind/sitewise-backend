import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { overrideSchema, overrideVerification } from '@/rag/verification/service'

/** An administrator vouches for the website's whole scope (reason required, audited). Starts the first crawl. */
export const POST = adminRoute<{ websiteId: string }>('verification.override', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { reason } = await readJson(req, overrideSchema, 4 * 1024)
  return overrideVerification(admin, projectId, reason)
})
