import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseParams } from '@/rag/http/params'
import { jsonResponse } from '@/rag/http/route'
import { readRole, teamActionParams } from '@/rag/http/teamParams'
import { changeClientUserRole, endClientUserSessions, issueClientUserLink, removeClientUser, setClientUserEnabledAs } from '@/rag/portal/team'

/** A client login: a new invitation or reset link, role, enable or disable, remove, or end its sessions. */
export const POST = adminRoute<{ userId: string; action: string }>('client-users.action', async ({ req, params, admin, requestId }) => {
  const { userId, action } = parseParams(teamActionParams, params)
  const role = action === 'role' ? await readRole(req) : null
  const result = await withPlatformTx(admin, async (db) => {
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
})
