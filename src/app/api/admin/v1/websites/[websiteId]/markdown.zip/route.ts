import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { websiteMarkdownZip } from '@/rag/markdown/service'

/** Every page of the website as `.md` files in a zip (current versions, with front matter), streamed. */
export const GET = adminRoute<{ websiteId: string }>('websites.markdown-zip', async ({ params, admin, requestId }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const { filename, stream } = await websiteMarkdownZip(admin, projectId)
  return new Response(stream, {
    headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${filename}"`, 'x-request-id': requestId },
  })
})
