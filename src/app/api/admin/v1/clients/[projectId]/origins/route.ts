import { z } from 'zod'

import { setAllowedOrigins } from '@/rag/clients/service'
import { allowedOriginsSchema } from '@/rag/domain/clientConfig'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

const body = z.object({ origins: allowedOriginsSchema }).strict()

/** Browser origins allowed to use this client's publishable keys. Replaces the whole list. */
export const PUT = adminRoute<{ projectId: string }>('clients.origins', async ({ req, params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const { origins } = await readJson(req, body, 32 * 1024)
  return { client: await setAllowedOrigins(admin, projectId, origins) }
})
