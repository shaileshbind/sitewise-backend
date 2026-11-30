import { z } from 'zod'

import { audit, changedValues } from '../db/repositories/audit'
import { getPlan, insertPlan, updatePlan, type Plan } from '../db/repositories/plans'
import { withPlatformTx } from '../db/tx'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'

/** Plan tiers (PLAN_V2 §13). Platform administrators only; every change is audited. */

const limit = (max: number) => z.number().int().min(0).max(max).nullable()

export const planSchema = z
  .object({
    code: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().trim().min(1).max(100),
    monthlySearches: limit(1_000_000_000),
    monthlyTokens: limit(1_000_000_000_000),
    maxWebsites: z.number().int().min(1).max(10_000).nullable(),
    maxPagesPerWebsite: z.number().int().min(1).max(1_000_000).nullable(),
    minRecrawlHours: z.number().int().min(1).max(8760),
    allowedChatModels: z.array(z.string().trim().min(1).max(100)).max(20),
    overQuota: z.enum(['reject', 'throttle']),
    throttlePerMinute: z.number().int().min(1).max(60),
    keyRpmSecret: z.number().int().min(1).max(100_000),
    keyRpmBrowser: z.number().int().min(1).max(100_000),
    softAlertPct: z.number().int().min(1).max(100),
  })
  .strict()

export const planPatchSchema = planSchema.partial().extend({ archived: z.boolean().optional() }).strict()

const isUniqueViolation = (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

export async function createPlan(admin: AdminContext, input: z.infer<typeof planSchema>): Promise<Plan> {
  return withPlatformTx(admin, async (db) => {
    const plan = await insertPlan(db, input).catch((err: unknown) => {
      if (isUniqueViolation(err)) throw new ApiError('conflict', 'A plan with this code already exists')
      throw err
    })
    await audit(db, { action: 'plan.create', targetType: 'plan', targetId: String(plan.id), details: { code: plan.code } })
    return plan
  })
}

/** Changes apply to every client on the plan from their next check (limits are read live, not copied). */
export async function changePlan(admin: AdminContext, planId: number, patch: z.infer<typeof planPatchSchema>): Promise<Plan> {
  return withPlatformTx(admin, async (db) => {
    const before = await getPlan(db, planId)
    if (!before) throw new ApiError('not_found', 'Plan not found')
    const plan = await updatePlan(db, planId, patch).catch((err: unknown) => {
      if (isUniqueViolation(err)) throw new ApiError('conflict', 'A plan with this code already exists')
      throw err
    })
    const changes = changedValues(before, plan!, Object.keys(patch).filter((k) => k !== 'name') as (keyof Plan)[])
    await audit(db, { action: 'plan.update', targetType: 'plan', targetId: String(planId), details: { fields: Object.keys(patch), changes } })
    return plan!
  })
}
