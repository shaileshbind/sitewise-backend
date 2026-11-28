import type { OverQuota, Plan } from '../db/repositories/plans'

/**
 * A client's effective limits (PLAN_V2 §13): the client's own override where one is set, otherwise its plan's value.
 * A null limit means unlimited. Overrides can tighten or loosen a plan's number but can't turn a limit off; move the
 * client to a plan without that limit instead.
 */

export type LimitOverrides = {
  monthlySearches: number | null
  monthlyTokens: number | null
  maxWebsites: number | null
  maxPagesPerWebsite: number | null
  minRecrawlHours: number | null
  allowedChatModels: string[] | null
}

export type Limits = {
  monthlySearches: number | null
  monthlyTokens: number | null
  maxWebsites: number | null
  maxPagesPerWebsite: number | null
  minRecrawlHours: number
  /** Chat models a website may choose. Empty: only the platform default. */
  allowedChatModels: string[]
  overQuota: OverQuota
  throttlePerMinute: number
  keyRpmSecret: number
  keyRpmBrowser: number
  softAlertPct: number
}

export function effectiveLimits(plan: Plan, o: LimitOverrides): Limits {
  return {
    monthlySearches: o.monthlySearches ?? plan.monthlySearches,
    monthlyTokens: o.monthlyTokens ?? plan.monthlyTokens,
    maxWebsites: o.maxWebsites ?? plan.maxWebsites,
    maxPagesPerWebsite: o.maxPagesPerWebsite ?? plan.maxPagesPerWebsite,
    minRecrawlHours: o.minRecrawlHours ?? plan.minRecrawlHours,
    allowedChatModels: o.allowedChatModels ?? plan.allowedChatModels,
    overQuota: plan.overQuota,
    throttlePerMinute: plan.throttlePerMinute,
    keyRpmSecret: plan.keyRpmSecret,
    keyRpmBrowser: plan.keyRpmBrowser,
    softAlertPct: plan.softAlertPct,
  }
}

/** The platform default (no model chosen) is always allowed; any other model must be on the client's list. */
export const chatModelAllowed = (limits: Pick<Limits, 'allowedChatModels'>, model: string | undefined) => !model || limits.allowedChatModels.includes(model)

/** Recrawl interval allowed by the plan: 0 (off) or at least the plan's minimum. */
export const recrawlIntervalAllowed = (limits: Pick<Limits, 'minRecrawlHours'>, hours: number | undefined) =>
  hours === undefined || hours === 0 || hours >= limits.minRecrawlHours

/** Pages one crawl of this website may fetch: the tightest of the server cap, the plan and the website's own setting. */
export const pageCap = (serverMax: number, limits: Pick<Limits, 'maxPagesPerWebsite'>, websiteSetting: number | undefined) =>
  Math.min(serverMax, limits.maxPagesPerWebsite ?? serverMax, websiteSetting ?? serverMax)
