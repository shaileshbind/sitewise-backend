import { z } from 'zod'

import { portalPublicRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { login } from '@/rag/portal/auth'

const body = z.object({ email: z.string().trim().min(3).max(320), password: z.string().min(1).max(1000) }).strict()

/** Email and password → a session token for the dashboard's cookie. */
export const POST = portalPublicRoute('auth.login', async ({ req, requestId, ip }) => {
  const input = await readJson(req, body, 4 * 1024)
  return jsonResponse(await login(input, { requestId, ip }), { requestId, headers: { 'cache-control': 'no-store' } })
})
