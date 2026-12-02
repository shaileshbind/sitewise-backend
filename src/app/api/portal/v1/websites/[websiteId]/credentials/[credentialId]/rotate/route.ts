import { z } from 'zod'

import { MAX_OVERLAP_HOURS } from '@/rag/credentials/service'
import { parseParams } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { portalRotateKey } from '@/rag/portal/websites'

const params = z.object({ websiteId: z.uuid(), credentialId: z.string().regex(/^\d{1,18}$/) })
const body = z.object({ overlapHours: z.number().int().min(0).max(MAX_OVERLAP_HOURS) }).strict()

/** A replacement key; the old one keeps working for the overlap. The new secret is in this response only. */
export const POST = portalRoute<{ websiteId: string; credentialId: string }>('credentials.rotate', async ({ req, params: raw, client, requestId }) => {
  const p = parseParams(params, raw)
  const { overlapHours } = await readJson(req, body, 1024)
  return jsonResponse(await portalRotateKey(client, p.websiteId, p.credentialId, overlapHours), { requestId, headers: { 'cache-control': 'no-store' } })
})
