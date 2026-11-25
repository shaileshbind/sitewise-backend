import config from '@payload-config'
import { REST_POST } from '@payloadcms/next/routes'

import { route } from '@/rag/http/route'

/**
 * Payload's sign-in, with a per-IP limit in front of it (Payload only locks the account after 5 failures).
 * This static route takes precedence over Payload's catch-all for exactly this path. The dashboard forwards the
 * visitor's IP in X-Forwarded-For; in production this path should be reachable only from the dashboard.
 */
const payloadPost = REST_POST(config)

export const POST = route({ name: 'users.login', ipLimit: { limit: 10, windowSeconds: 900 } }, ({ req }) =>
  payloadPost(req, { params: Promise.resolve({ slug: ['users', 'login'] }) }),
)
