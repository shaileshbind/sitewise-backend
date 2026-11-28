import { deleteClientSchema, softDeleteClient } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

/** Soft delete with typed confirmation; the client's websites are deleted with it and restored with it. */
export const POST = adminRoute<{ clientId: string }>('clients.delete', async ({ req, params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const input = await readJson(req, deleteClientSchema, 4 * 1024)
  return { client: await softDeleteClient(admin, clientId, input) }
})
