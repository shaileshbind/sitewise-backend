import { z } from 'zod'

import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'
import { portalPages } from '@/rag/portal/websites'

const query = z
  .object({
    status: z.enum(['pending', 'indexed', 'superseded', 'tombstoned', 'failed']).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()

export const GET = portalRoute<{ websiteId: string }>('websites.pages', async ({ req, params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const q = parseOr400(query, searchParamsObject(req))
  const { items, total } = await portalPages(client, projectId, { status: q.status, q: q.q || undefined, limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
  return { items, total, page: q.page, pageSize: q.pageSize }
})
