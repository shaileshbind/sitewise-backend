import { z } from 'zod'

import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { setExclusions } from '@/rag/markdown/service'

const body = z.object({ patterns: z.array(z.string().max(2048)).max(100) }).strict()

/** Replaces the exclusion rules and removes the pages they match from search at once. */
export const PUT = adminRoute<{ websiteId: string }>('websites.exclusions', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { patterns } = await readJson(req, body, 64 * 1024)
  return setExclusions(admin, projectId, patterns)
})
