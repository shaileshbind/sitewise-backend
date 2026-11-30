import { platformAnalytics, rangeQuery, resolveRange } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

/** Platform analytics from the daily roll-ups: per day, totals, busiest clients and websites, tokens and cost by kind. */
export const GET = adminRoute('analytics.overview', async ({ req, admin }) =>
  platformAnalytics(admin, resolveRange(parseOr400(rangeQuery, searchParamsObject(req)))),
)
