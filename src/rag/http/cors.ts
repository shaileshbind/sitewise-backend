import { withAuthTx } from '../db/tx'

/**
 * CORS for the client search API (section 4): an allow-list per client, stored in the database, echoed back
 * exactly, never `*`. Only publishable keys get CORS headers; a secret key belongs on a server, so a browser that
 * holds one gets no CORS headers and can't read the response.
 */

const ALLOW_HEADERS = 'authorization, content-type'

export function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': ALLOW_HEADERS,
    'access-control-max-age': '600',
    vary: 'Origin',
  }
}

/** Preflight requests carry no credential, so they are answered for origins that any active client allows. */
export async function originAllowedByAnyClient(origin: string): Promise<boolean> {
  const { rows } = await withAuthTx((db) =>
    db.query(`SELECT 1 FROM rag_clients WHERE status = 'active' AND $1 = ANY(allowed_origins) LIMIT 1`, [origin]),
  )
  return rows.length > 0
}
