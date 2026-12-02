import { widgetConfigSchema } from '@/rag/domain/websiteConfig'
import { parseParams, websiteIdParam } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { readJson } from '@/rag/http/route'
import { portalSetWidget, portalWidget } from '@/rag/portal/websites'

type Params = { websiteId: string }

/** The widget settings and how to embed the built widget (script path and SRI hash). */
export const GET = portalRoute<Params>('widget.get', async ({ params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalWidget(client, projectId)
})

/** Replaces the widget settings; every text is plain text and is rendered as text by the widget. */
export const PUT = portalRoute<Params>('widget.set', async ({ req, params, client }) => {
  const { projectId } = parseParams(websiteIdParam, params)
  return portalSetWidget(client, projectId, await readJson(req, widgetConfigSchema, 16 * 1024))
})
