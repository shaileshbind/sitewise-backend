import config from '@payload-config'
import { getPayload } from 'payload'

import { PLATFORM_ADMIN_ROLE } from '../../collections/Users'
import { createAdminContext, type AdminContext } from '../tenancy/context'
import { ApiError } from './errors'
import { route, type RouteArgs } from './route'

/**
 * Surface A: platform admin API. Accepts only `Authorization: JWT <payload token>` from a user with the
 * platform-admin role. Cookies are ignored on purpose: the dashboard calls this server-to-server (BFF), so a browser
 * holding a Payload cookie for /admin can't be tricked into calling it cross-site.
 */

const ADMIN_IP_LIMIT = { limit: 300, windowSeconds: 60 }

export async function authenticateAdmin(headers: Headers, meta: { requestId: string; ip: string | null }): Promise<AdminContext> {
  const authorization = headers.get('authorization')
  if (!authorization || !/^JWT\s+\S+$/.test(authorization)) throw new ApiError('unauthorized', 'Authentication required')
  const payload = await getPayload({ config })
  const { user } = await payload.auth({ headers: new Headers({ authorization }) })
  if (!user || user.collection !== 'users') throw new ApiError('unauthorized', 'Authentication required')
  if ((user as { role?: string }).role !== PLATFORM_ADMIN_ROLE) throw new ApiError('forbidden', 'Platform administrator role required')
  return createAdminContext({ actor: { type: 'admin', userId: String(user.id), email: String(user.email ?? '') }, meta })
}

export function adminRoute<P = Record<string, never>>(name: string, handler: (args: RouteArgs<P> & { admin: AdminContext }) => Promise<unknown>) {
  return route<P>({ name: `admin:${name}`, ipLimit: ADMIN_IP_LIMIT }, async (args) => {
    const admin = await authenticateAdmin(args.req.headers, { requestId: args.requestId, ip: args.ip })
    return handler({ ...args, admin })
  })
}
