import { z } from 'zod'

import { allowedOriginsSchema } from '@/rag/domain/websiteConfig'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { readJson } from '@/rag/http/route'
import { portalSetOrigins } from '@/rag/portal/websites'

const body = z.object({ origins: allowedOriginsSchema }).strict()

/** Browser origins allowed to use the website's publishable keys. Replaces the whole list. */
export const PUT = portalRoute<{ websiteId: string }>('websites.origins', async ({ req, params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { origins } = await readJson(req, body, 32 * 1024)
  return portalSetOrigins(client, projectId, origins)
})
