import { widgetConfigSchema } from '@/rag/domain/websiteConfig'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { readJson } from '@/rag/http/route'
import { getWidget, setWidget } from '@/rag/websites/widget'

type Params = { websiteId: string }

/** The website's widget settings and how to embed the built widget (script path and SRI hash). */
export const GET = adminRoute<Params>('widget.get', async ({ params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return getWidget(admin, projectId)
})

/** Replaces the widget settings; every text is plain text and is rendered as text by the widget. */
export const PUT = adminRoute<Params>('widget.set', async ({ req, params, admin }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  const input = await readJson(req, widgetConfigSchema, 16 * 1024)
  return setWidget(admin, projectId, input)
})
