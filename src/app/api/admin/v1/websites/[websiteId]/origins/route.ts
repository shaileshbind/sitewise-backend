import { z } from 'zod'

import { setAllowedOrigins } from '@/rag/websites/service'
import { allowedOriginsSchema } from '@/rag/domain/websiteConfig'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

const body = z.object({ origins: allowedOriginsSchema }).strict()

/** Browser origins allowed to use this client's publishable keys. Replaces the whole list. */
export const PUT = adminRoute<{ websiteId: string }>('websites.origins', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { origins } = await readJson(req, body, 32 * 1024)
  return { website: await setAllowedOrigins(admin, projectId, origins) }
})
