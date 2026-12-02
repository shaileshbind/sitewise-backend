import { z } from 'zod'

import { parseParams } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { portalRevokeKey } from '@/rag/portal/websites'

const params = z.object({ websiteId: z.uuid(), credentialId: z.string().regex(/^\d{1,18}$/) })

/** Requests with the key are refused from now on. */
export const POST = portalRoute<{ websiteId: string; credentialId: string }>('credentials.revoke', async ({ params: raw, client }) => {
  const p = parseParams(params, raw)
  return portalRevokeKey(client, p.websiteId, p.credentialId)
})
