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

/** Preflight requests carry no credential, so they are answered for origins that any servable website allows. */
export async function originAllowedByAnyClient(origin: string): Promise<boolean> {
  const { rows } = await withAuthTx((db) =>
    db.query(
      `SELECT 1 FROM rag_websites w JOIN rag_clients c ON c.client_id = w.client_id
       WHERE w.status = 'active' AND c.status = 'active' AND $1 = ANY(w.allowed_origins) LIMIT 1`,
      [origin],
    ),
  )
  return rows.length > 0
}
