import { z } from 'zod'

import { getWebsite } from '@/rag/db/repositories/websites'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { MAX_QUERY_CHARS, runSearch } from '@/rag/retrieval/search'
import { createProjectContext } from '@/rag/tenancy/context'

const body = z.object({ query: z.string().max(MAX_QUERY_CHARS * 4) }).strict()

/**
 * AI search playground (section 11): the full search pipeline for one client under the admin session, plus the
 * retrieved chunks and scores. No client key is needed or used.
 */
export const POST = adminRoute<{ websiteId: string }>('playground', async ({ req, params, admin, requestId, ip }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { query } = await readJson(req, body, 16 * 1024)
  const client = await withPlatformTx(admin, (db) => getWebsite(db, projectId))
  if (!client) throw new ApiError('not_found', 'Website not found')
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'playground' }, scopes: ['search:read'], meta: { requestId, ip } })
  return runSearch(ctx, query, { channel: 'playground', requestId, includeDebug: true })
})
