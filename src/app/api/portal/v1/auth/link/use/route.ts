import { z } from 'zod'

import { portalPublicRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { useLink } from '@/rag/portal/auth'

const body = z
  .object({
    token: z.string().max(200),
    password: z.string().min(1).max(1000),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

/** Sets the password from an invitation or reset link and signs the person in. The link can't be used again. */
export const POST = portalPublicRoute('auth.link.use', async ({ req, requestId, ip }) => {
  const input = await readJson(req, body, 4 * 1024)
  return jsonResponse(await useLink(input, { requestId, ip }), { requestId, headers: { 'cache-control': 'no-store' } })
})
