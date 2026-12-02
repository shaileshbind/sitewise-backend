import { z } from 'zod'

import { SCOPES } from '@/rag/credentials/service'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { portalCreateKey, portalKeys } from '@/rag/portal/websites'

const createBody = z
  .object({
    kind: z.enum(['secret', 'publishable']),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    label: z.string().trim().max(100).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()

export const GET = portalRoute<{ websiteId: string }>('credentials.list', async ({ params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalKeys(client, projectId)
})

/** A new key; the secret is in this response only. */
export const POST = portalRoute<{ websiteId: string }>('credentials.create', async ({ req, params, client, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, createBody, 4 * 1024)
  const created = await portalCreateKey(client, projectId, {
    kind: input.kind,
    scopes: input.scopes,
    label: input.label || null,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
  })
  return jsonResponse(created, { status: 201, requestId, headers: { 'cache-control': 'no-store' } })
})
