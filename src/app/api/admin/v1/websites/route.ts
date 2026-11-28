import { z } from 'zod'

import { listWebsites } from '@/rag/db/repositories/websites'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

/** All websites, across clients. Websites are created under their client: POST /clients/:clientId/websites. */

const listQuery = z
  .object({
    clientId: z.uuid().optional(),
    status: z.enum(['active', 'inactive', 'pending_deletion']).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()

export const GET = adminRoute('websites.list', async ({ req, admin }) => {
  const q = parseOr400(listQuery, searchParamsObject(req))
  const { items, total } = await withPlatformTx(admin, (db) =>
    listWebsites(db, { clientId: q.clientId, status: q.status, q: q.q || undefined, limit: q.pageSize, offset: (q.page - 1) * q.pageSize }),
  )
  return { items, total, page: q.page, pageSize: q.pageSize }
})
