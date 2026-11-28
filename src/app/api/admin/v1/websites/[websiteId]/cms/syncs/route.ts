import { listCmsSyncRuns, startCmsSync } from '@/rag/cms/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, projectIdParam } from '@/rag/http/params'
import { jsonResponse } from '@/rag/http/route'

type Params = { projectId: string }

/** Recent backfill and reconciliation runs with progress and per-record errors. */
export const GET = adminRoute<Params>('cms.syncs.list', async ({ params, admin }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return { items: await listCmsSyncRuns(admin, projectId) }
})

/** Full index of all published records (backfill); also repairs drift. */
export const POST = adminRoute<Params>('cms.syncs.start', async ({ params, admin, requestId }) => {
  const { projectId } = parseParams(projectIdParam, params)
  return jsonResponse({ run: await startCmsSync(admin, projectId) }, { status: 201, requestId })
})
