import { z } from 'zod'

import { listPlans } from '@/rag/db/repositories/plans'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { jsonResponse, parseOr400, readJson, searchParamsObject } from '@/rag/http/route'
import { createPlan, planSchema } from '@/rag/plans/service'

const listQuery = z.object({ archived: z.enum(['true', 'false']).optional() }).strict()

export const GET = adminRoute('plans.list', async ({ req, admin }) => {
  const q = parseOr400(listQuery, searchParamsObject(req))
  return { items: await withPlatformTx(admin, (db) => listPlans(db, { includeArchived: q.archived === 'true' })) }
})

export const POST = adminRoute('plans.create', async ({ req, admin, requestId }) => {
  const input = await readJson(req, planSchema, 8 * 1024)
  return jsonResponse({ plan: await createPlan(admin, input) }, { status: 201, requestId })
})
