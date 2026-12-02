import { withClientTx } from '@/rag/db/tx'
import { parseParams } from '@/rag/http/params'
import { portalRoute } from '@/rag/http/portalRoute'
import { jsonResponse } from '@/rag/http/route'
import { readRole, teamActionParams } from '@/rag/http/teamParams'
import { changeClientUserRole, endClientUserSessions, issueClientUserLink, removeClientUser, setClientUserEnabledAs } from '@/rag/portal/team'

/** Owners manage a teammate's login: a new link, role, enable or disable, remove, or end their sessions. */
export const POST = portalRoute<{ userId: string; action: string }>(
  'team.action',
  async ({ req, params, client, requestId }) => {
    const { userId, action } = parseParams(teamActionParams, params)
    const role = action === 'role' ? await readRole(req) : null
    const result = await withClientTx(client, async (db) => {
      switch (action) {
        case 'link':
          return issueClientUserLink(db, userId)
        case 'role':
          return { user: await changeClientUserRole(db, userId, role!) }
        case 'enable':
        case 'disable':
          return { user: await setClientUserEnabledAs(db, userId, action === 'enable') }
        case 'remove':
          await removeClientUser(db, userId)
          return { removed: true }
        case 'end-sessions':
          return endClientUserSessions(db, userId)
      }
    })
    return jsonResponse(result, { requestId, headers: { 'cache-control': 'no-store' } })
  },
  { ownerOnly: true },
)
