import { changeClientStatus, clientStatusSchema } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

/** Activate, deactivate or suspend a client. Suspending needs a reason (kept on the client and in the audit log). */
export const POST = adminRoute<{ clientId: string }>('clients.status', async ({ req, params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const { status, reason } = await readJson(req, clientStatusSchema, 4 * 1024)
  return { client: await changeClientStatus(admin, clientId, status, reason) }
})
