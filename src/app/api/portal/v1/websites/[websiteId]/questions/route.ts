import { z } from 'zod'

import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'
import { portalQuestions } from '@/rag/portal/websites'

const query = z.object({ days: z.coerce.number().int().min(1).max(365).optional() }).strict()

/** Most-asked and unanswered (or disliked) questions, redacted, within the website's search-log retention. */
export const GET = portalRoute<{ websiteId: string }>('websites.questions', async ({ req, params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalQuestions(client, projectId, parseOr400(query, searchParamsObject(req)).days)
})
