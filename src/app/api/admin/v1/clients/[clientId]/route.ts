import { getClientOr404, updateClientDetails, updateClientSchema } from '@/rag/clients/service'
import { clientMonthUsage } from '@/rag/db/repositories/clients'
import { currentPeriod } from '@/rag/db/repositories/search'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

type Params = { clientId: string }

export const GET = adminRoute<Params>('clients.get', async ({ params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const client = await getClientOr404(admin, clientId)
  const monthUsage = await withPlatformTx(admin, (db) => clientMonthUsage(db, clientId, currentPeriod()))
  return { client: { ...client, monthUsage } }
})

export const PATCH = adminRoute<Params>('clients.update', async ({ req, params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const patch = await readJson(req, updateClientSchema, 16 * 1024)
  return { client: await updateClientDetails(admin, clientId, patch) }
})
