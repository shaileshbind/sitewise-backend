import { changeClientStatus } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'

export const POST = adminRoute<{ projectId: string }>('clients.activate', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return { client: await changeClientStatus(admin, projectId, 'active') }
})
