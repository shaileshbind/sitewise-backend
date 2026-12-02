import { portalRoute } from '@/rag/http/portalRoute'
import { endOtherSessions } from '@/rag/portal/auth'

/** Signs the user out everywhere else (other browsers and devices). */
export const POST = portalRoute('me.sessions.end-others', async ({ client }) => endOtherSessions(client))
