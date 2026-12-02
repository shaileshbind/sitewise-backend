import { z } from 'zod'

import { MAX_CONVERSATION_TOKEN_CHARS, openConversation } from '@/rag/conversation/state'
import { audit } from '@/rag/db/repositories/audit'
import { getWebsite } from '@/rag/db/repositories/websites'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { redactQuery } from '@/rag/retrieval/redact'
import { MAX_QUERY_CHARS, runSearch } from '@/rag/retrieval/search'
import { createProjectContext } from '@/rag/tenancy/context'

const body = z.object({ query: z.string().max(MAX_QUERY_CHARS * 4), conversation: z.string().max(MAX_CONVERSATION_TOKEN_CHARS).optional() }).strict()

/**
 * AI search playground (section 11): the full search pipeline for one client under the admin session, plus the
 * retrieved chunks and scores. No client key is needed or used. A follow-up sends the previous answer's conversation
 * token, as the widget does.
 */
export const POST = adminRoute<{ websiteId: string }>('playground', async ({ req, params, admin, requestId, ip }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { query, conversation } = await readJson(req, body, 16 * 1024)
  const client = await withPlatformTx(admin, async (db) => {
    const w = await getWebsite(db, projectId)
    // The search runs as the system, so the audit row records which admin asked (redacted, like search logs).
    if (w) await audit(db, { action: 'website.playground_search', targetType: 'website', targetId: projectId, projectId, details: { requestId, query: redactQuery(query) } })
    return w
  })
  if (!client) throw new ApiError('not_found', 'Website not found')
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'playground' }, scopes: ['search:read'], meta: { requestId, ip } })
  return runSearch(ctx, query, { channel: 'playground', requestId, includeDebug: true, conversation: conversation === undefined ? undefined : openConversation(projectId, conversation) })
})
