import { z } from 'zod'

import { createClientAccount, createClientSchema } from '@/rag/clients/service'
import { clientMonthUsage, listClients } from '@/rag/db/repositories/clients'
import { currentPeriod } from '@/rag/db/repositories/search'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { jsonResponse, parseOr400, readJson, searchParamsObject } from '@/rag/http/route'

const listQuery = z
  .object({
    status: z.enum(['pending', 'active', 'inactive', 'suspended', 'pending_deletion']).optional(),
    planId: z.coerce.number().int().min(1).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()

export const GET = adminRoute('clients.list', async ({ req, admin }) => {
  const q = parseOr400(listQuery, searchParamsObject(req))
  return withPlatformTx(admin, async (db) => {
    const { items, total } = await listClients(db, { status: q.status, planId: q.planId, q: q.q || undefined, limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
    const period = currentPeriod()
    const withUsage = []
    for (const c of items) withUsage.push({ ...c, monthUsage: await clientMonthUsage(db, c.clientId, period) })
    return { items: withUsage, total, page: q.page, pageSize: q.pageSize }
  })
})

export const POST = adminRoute('clients.create', async ({ req, admin, requestId }) => {
  const input = await readJson(req, createClientSchema, 16 * 1024)
  return jsonResponse({ client: await createClientAccount(admin, input) }, { status: 201, requestId })
})
