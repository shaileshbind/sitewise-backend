import { restoreDeletedClient } from '@/rag/clients/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'

export const POST = adminRoute<{ clientId: string }>('clients.restore', async ({ params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  return { client: await restoreDeletedClient(admin, clientId) }
})
