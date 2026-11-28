import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, planIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { changePlan, planPatchSchema } from '@/rag/plans/service'

export const PATCH = adminRoute<{ planId: string }>('plans.update', async ({ req, params, admin }) => {
  const { planId } = parseParams(planIdParam, params)
  const patch = await readJson(req, planPatchSchema, 8 * 1024)
  return { plan: await changePlan(admin, Number(planId), patch) }
})
