import { withClientTx } from '@/rag/db/tx'
import { portalRoute } from '@/rag/http/portalRoute'
import { jsonResponse, readJson } from '@/rag/http/route'
import { inviteBody } from '@/rag/http/teamParams'
import { inviteClientUser, listTeam } from '@/rag/portal/team'

/** The client's logins (every user may see the team). */
export const GET = portalRoute('team.list', async ({ client }) => ({ items: await withClientTx(client, (db) => listTeam(db, client.clientId)) }))

/** Owners invite a teammate; the invitation link is in this response only. */
export const POST = portalRoute(
  'team.invite',
  async ({ req, client, requestId }) => {
    const input = await readJson(req, inviteBody, 2 * 1024)
    const invited = await withClientTx(client, (db) => inviteClientUser(db, client.clientId, input))
    return jsonResponse(invited, { status: 201, requestId, headers: { 'cache-control': 'no-store' } })
  },
  { ownerOnly: true },
)
