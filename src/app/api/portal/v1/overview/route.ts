import { portalRoute } from '@/rag/http/portalRoute'
import { portalOverview } from '@/rag/portal/websites'

/** The client, this month's use against its plan, and its websites. */
export const GET = portalRoute('overview', async ({ client }) => portalOverview(client))
