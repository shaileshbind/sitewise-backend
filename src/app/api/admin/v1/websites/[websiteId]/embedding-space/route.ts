import { z } from 'zod'

import { startReembed } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

const body = z.object({ spaceId: z.number().int().min(1).max(999) }).strict()

/** Model change: re-embed into another space in the background, then switch atomically when complete. */
export const POST = adminRoute<{ websiteId: string }>('index.reembed', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { spaceId } = await readJson(req, body, 1024)
  return startReembed(admin, projectId, spaceId)
})
