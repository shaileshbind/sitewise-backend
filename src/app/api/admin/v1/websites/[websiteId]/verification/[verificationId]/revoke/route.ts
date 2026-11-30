import { z } from 'zod'

import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { revokeVerification } from '@/rag/verification/service'

const paramsSchema = z
  .object({ websiteId: z.uuid(), verificationId: z.string().regex(/^\d{1,18}$/) })
  .transform((p) => ({ ...websiteIdParam.parse({ websiteId: p.websiteId }), verificationId: p.verificationId }))

/** Withdraws a verification. If nothing else covers the website, its crawling pauses until it is verified again. */
export const POST = adminRoute<{ websiteId: string; verificationId: string }>('verification.revoke', async ({ params, admin }) => {
  const { projectId, verificationId } = parseParams(paramsSchema, params)
  return { verification: await revokeVerification(admin, projectId, verificationId) }
})
