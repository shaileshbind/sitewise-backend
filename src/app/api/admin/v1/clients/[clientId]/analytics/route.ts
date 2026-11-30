import { clientAnalytics, rangeQuery, resolveRange } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

/** One client's analytics: per day, totals, per website and per key, tokens and cost by kind. */
export const GET = adminRoute<{ clientId: string }>('clients.analytics', async ({ req, params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  return clientAnalytics(admin, clientId, resolveRange(parseOr400(rangeQuery, searchParamsObject(req))))
})
