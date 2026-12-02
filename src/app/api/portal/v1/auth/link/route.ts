import { z } from 'zod'

import { portalPublicRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { describeLink } from '@/rag/portal/auth'

const body = z.object({ token: z.string().max(200) }).strict()

/** What an invitation or reset link is for (POST, so the token never appears in a URL or access log). */
export const POST = portalPublicRoute('auth.link', async ({ req, requestId, ip }) => {
  const { token } = await readJson(req, body, 2 * 1024)
  return jsonResponse({ link: await describeLink(token, { requestId, ip }) }, { requestId, headers: { 'cache-control': 'no-store' } })
})
