import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'
import { inviteBody } from '@/rag/http/teamParams'
import { getClient } from '@/rag/db/repositories/clients'
import { ApiError } from '@/rag/http/errors'
import { inviteClientUser, listTeam } from '@/rag/portal/team'

type Params = { clientId: string }

/** The client's dashboard logins (ADR-066). */
export const GET = adminRoute<Params>('client-users.list', async ({ params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, clientId))) throw new ApiError('not_found', 'Client not found')
    return { items: await listTeam(db, clientId) }
  })
})

/** Invites someone at the client; the invitation link is in this response only. */
export const POST = adminRoute<Params>('client-users.invite', async ({ req, params, admin, requestId }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const input = await readJson(req, inviteBody, 2 * 1024)
  const invited = await withPlatformTx(admin, (db) => inviteClientUser(db, clientId, input))
  return jsonResponse(invited, { status: 201, requestId, headers: { 'cache-control': 'no-store' } })
})
