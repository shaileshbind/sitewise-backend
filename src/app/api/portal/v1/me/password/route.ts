import { z } from 'zod'

import { portalRoute } from '@/rag/http/portalRoute'
import { readJson } from '@/rag/http/route'
import { changePassword } from '@/rag/portal/auth'

const body = z.object({ currentPassword: z.string().min(1).max(1000), newPassword: z.string().min(1).max(1000) }).strict()

/** Changes the password; the user's other sessions end. */
export const POST = portalRoute('me.password', async ({ req, client }) => changePassword(client, await readJson(req, body, 4 * 1024)))
