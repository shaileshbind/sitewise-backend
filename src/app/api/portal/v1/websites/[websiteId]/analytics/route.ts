import { rangeQuery, resolveRange } from '@/rag/analytics/service'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'
import { portalAnalytics } from '@/rag/portal/websites'

/** Daily searches, answers, feedback, latency and tokens for one website (no cost figures). */
export const GET = portalRoute<{ websiteId: string }>('websites.analytics', async ({ req, params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalAnalytics(client, projectId, resolveRange(parseOr400(rangeQuery, searchParamsObject(req))))
})
