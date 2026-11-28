import { z } from 'zod'

import { adminRoute } from '@/rag/http/adminRoute'
import { documentIdParam, parseParams } from '@/rag/http/params'
import { parseOr400, searchParamsObject } from '@/rag/http/route'
import { pageMarkdown } from '@/rag/markdown/service'

const query = z.object({ version: z.coerce.number().int().min(1).optional(), download: z.enum(['1']).optional() }).strict()

/** One page as a Markdown file with front matter: the current version, or `?version=N`. `?download=1` for a file. */
export const GET = adminRoute<{ documentId: string }>('documents.markdown', async ({ req, params, admin, requestId }) => {
  const { documentId } = parseParams(documentIdParam, params)
  const q = parseOr400(query, searchParamsObject(req))
  const { filename, content } = await pageMarkdown(admin, documentId, q.version ?? null)
  return new Response(content, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'x-request-id': requestId,
      ...(q.download ? { 'content-disposition': `attachment; filename="${filename}"` } : {}),
    },
  })
})
