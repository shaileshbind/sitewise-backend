import { z } from 'zod'

import { rangeQuery, resolveRange, websiteAnalytics } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

const query = rangeQuery.extend({ keyId: z.string().regex(/^\d{1,18}$/).optional() })

/** One website's analytics; `?keyId=` narrows to one key (tokens minted from it included). */
export const GET = adminRoute<{ websiteId: string }>('websites.analytics', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { keyId, ...range } = parseOr400(query, searchParamsObject(req))
  return websiteAnalytics(admin, projectId, resolveRange(range), keyId)
})
