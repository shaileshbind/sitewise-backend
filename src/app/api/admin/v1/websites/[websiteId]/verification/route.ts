import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { getVerificationView } from '@/rag/verification/service'

/** Domain verification state: records, what is still to prove, and what to install on the site (PLAN_V2 §9). */
export const GET = adminRoute<{ websiteId: string }>('verification.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return { verification: await getVerificationView(admin, projectId) }
})
