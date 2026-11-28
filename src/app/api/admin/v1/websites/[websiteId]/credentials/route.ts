import { z } from 'zod'

import { issueCredential, SCOPES } from '@/rag/credentials/service'
import { getWebsite } from '@/rag/db/repositories/websites'
import { listCredentials } from '@/rag/db/repositories/credentials'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'

type Params = { websiteId: string }

const createBody = z
  .object({
    kind: z.enum(['secret', 'publishable']),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    label: z.string().trim().max(100).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()

export const GET = adminRoute<Params>('credentials.list', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getWebsite(db, projectId))) throw new ApiError('not_found', 'Website not found')
    return { items: await listCredentials(db, projectId) }
  })
})

export const POST = adminRoute<Params>('credentials.create', async ({ req, params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, createBody, 4 * 1024)
  const issued = await withPlatformTx(admin, async (db) => {
    const client = await getWebsite(db, projectId, { forUpdate: true })
    if (!client) throw new ApiError('not_found', 'Website not found')
    if (client.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion')
    return issueCredential(db, {
      projectId,
      kind: input.kind,
      scopes: input.scopes,
      label: input.label ?? null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    })
  })
  // The secret is in this response only.
  return jsonResponse({ credential: issued.credential, secret: issued.token }, { status: 201, requestId })
})
