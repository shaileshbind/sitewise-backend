import { z } from 'zod'

import { issueCredential, SCOPES } from '@/rag/credentials/service'
import { getClient } from '@/rag/db/repositories/clients'
import { listCredentials } from '@/rag/db/repositories/credentials'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'

type Params = { projectId: string }

const createBody = z
  .object({
    kind: z.enum(['secret', 'publishable']),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    label: z.string().trim().max(100).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()

export const GET = adminRoute<Params>('credentials.list', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, projectId))) throw new ApiError('not_found', 'Client not found')
    return { items: await listCredentials(db, projectId) }
  })
})

export const POST = adminRoute<Params>('credentials.create', async ({ req, params, admin, requestId }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const input = await readJson(req, createBody, 4 * 1024)
  const issued = await withPlatformTx(admin, async (db) => {
    const client = await getClient(db, projectId, { forUpdate: true })
    if (!client) throw new ApiError('not_found', 'Client not found')
    if (client.status === 'pending_deletion') throw new ApiError('conflict', 'Client is scheduled for deletion')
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
