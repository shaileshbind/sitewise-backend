import { deleteClientSchema, softDeleteClient } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

/** Soft delete with a grace period and typed confirmation. Data is removed by the cleanup job afterwards. */
export const POST = adminRoute<{ projectId: string }>('clients.delete', async ({ req, params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const input = await readJson(req, deleteClientSchema, 4 * 1024)
  return { client: await softDeleteClient(admin, projectId, input) }
})
