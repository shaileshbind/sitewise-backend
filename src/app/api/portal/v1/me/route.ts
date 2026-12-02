import { portalRoute } from '@/rag/http/portalRoute'
import { portalMe } from '@/rag/portal/websites'

/** The signed-in user and their client; the dashboard uses it to check its session. */
export const GET = portalRoute('me', async ({ client }) => portalMe(client))
