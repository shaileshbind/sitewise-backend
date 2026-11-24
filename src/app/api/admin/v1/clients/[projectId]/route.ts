import { getClientOr404, updateClientDetails, updateClientSchema } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'

type Params = { projectId: string }

export const GET = adminRoute<Params>('clients.get', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return { client: await getClientOr404(admin, projectId) }
})

export const PATCH = adminRoute<Params>('clients.update', async ({ req, params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  const patch = await readJson(req, updateClientSchema, 64 * 1024)
  return { client: await updateClientDetails(admin, projectId, patch) }
})
