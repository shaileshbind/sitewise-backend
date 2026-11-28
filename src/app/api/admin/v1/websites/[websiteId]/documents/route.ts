import { z } from 'zod'

import { getClient } from '@/rag/db/repositories/clients'
import { listDocuments } from '@/rag/db/repositories/documents'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

const query = z
  .object({
    status: z.enum(['pending', 'indexed', 'superseded', 'tombstoned', 'failed']).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()

export const GET = adminRoute<{ projectId: string }>('documents.list', async ({ req, params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const q = parseOr400(query, searchParamsObject(req))
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, projectId))) throw new ApiError('not_found', 'Client not found')
    const { items, total } = await listDocuments(db, projectId, { status: q.status, q: q.q || undefined, limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
    return { items, total, page: q.page, pageSize: q.pageSize }
  })
})
