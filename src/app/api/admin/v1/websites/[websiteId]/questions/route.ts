import { z } from 'zod'

import { questionsFor } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

const query = z.object({ days: z.coerce.number().int().min(1).max(365).optional() }).strict()

/** Most-asked and unanswered (or disliked) questions, redacted, within the website's search-log retention. */
export const GET = adminRoute<{ websiteId: string }>('websites.questions', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return questionsFor(admin, projectId, parseOr400(query, searchParamsObject(req)).days)
})
