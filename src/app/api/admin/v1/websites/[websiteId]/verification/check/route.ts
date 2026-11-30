import { z } from 'zod'

import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'
import { requestVerificationCheck } from '@/rag/verification/service'

const body = z.object({ verificationId: z.string().regex(/^\d{1,18}$/).optional() }).strict()

/** "Check now": the worker runs the check within seconds; poll GET …/verification for the result. */
export const POST = adminRoute<{ websiteId: string }>('verification.check', async ({ req, params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { verificationId } = await readJson(req, body, 1024)
  return jsonResponse({ verification: await requestVerificationCheck(admin, projectId, verificationId) }, { status: 202, requestId })
})
