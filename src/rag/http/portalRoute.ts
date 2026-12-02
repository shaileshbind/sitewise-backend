import { authenticateSession } from '../portal/auth'
import type { ClientContext } from '../tenancy/context'
import { ApiError } from './errors'
import { route, type RouteArgs } from './route'

/**
 * Surface C: the client dashboard API (ADR-066). Called only by the dashboard's server (BFF) with
 * `Authorization: Bearer rag_cs_…`, the session token it keeps in an httpOnly cookie; cookies are never read here,
 * so a browser can't be made to call it cross-site. Not a public API: production keeps /api/portal/* reachable only
 * from the dashboard, like /api/users/*.
 */

const PORTAL_IP_LIMIT = { limit: 300, windowSeconds: 60 }
/** Sign-in and link pages: generous for people, small for scripts (failed attempts have their own, lower limit). */
const PUBLIC_IP_LIMIT = { limit: 60, windowSeconds: 60 }

export async function authenticatePortal(headers: Headers, meta: { requestId: string; ip: string | null }): Promise<ClientContext> {
  const m = /^Bearer\s+(\S+)$/.exec(headers.get('authorization') ?? '')
  if (!m) throw new ApiError('unauthorized', 'Authentication required')
  return authenticateSession(m[1]!, meta)
}

export function portalRoute<P = Record<string, never>>(
  name: string,
  handler: (args: RouteArgs<P> & { client: ClientContext }) => Promise<unknown>,
  opts: { ownerOnly?: boolean } = {},
) {
  return route<P>({ name: `portal:${name}`, ipLimit: PORTAL_IP_LIMIT }, async (args) => {
    const client = await authenticatePortal(args.req.headers, { requestId: args.requestId, ip: args.ip })
    if (opts.ownerOnly && client.actor.role !== 'owner') throw new ApiError('forbidden', 'Only owners can manage the team')
    return handler({ ...args, client })
  })
}

/** Routes used before sign-in (sign-in itself, invitation and reset links). */
export function portalPublicRoute<P = Record<string, never>>(name: string, handler: (args: RouteArgs<P>) => Promise<unknown>) {
  return route<P>({ name: `portal:${name}`, ipLimit: PUBLIC_IP_LIMIT }, handler)
}
