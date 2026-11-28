import { getClient } from '@/rag/db/repositories/clients'
import { clientUsage } from '@/rag/db/repositories/stats'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, projectIdParam } from '@/rag/http/params'

/** This month's searches, quota counters and AI usage for one client. */
export const GET = adminRoute<{ projectId: string }>('clients.usage', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, projectId))) throw new ApiError('not_found', 'Client not found')
    return clientUsage(db, projectId)
  })
})
