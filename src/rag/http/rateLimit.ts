import { getPool } from '../db/pool'

/**
 * Fixed-window rate limiting shared by every app instance through Postgres (ADR-009). One upsert per check.
 * Bucket keys are opaque strings such as `ip:203.0.113.7:admin` or `cred:42:search`.
 */

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterSeconds: number }

export async function consumeRateLimit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
  const { rows } = await getPool().query<{ count: number; reset_in: number }>(
    `WITH w AS (SELECT to_timestamp(floor(extract(epoch FROM now()) / $2::int) * $2::int) AS start)
     INSERT INTO rag_rate_limits (bucket_key, window_start, count)
     SELECT $1, w.start, 1 FROM w
     ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = rag_rate_limits.count + 1
     RETURNING count, ceil(extract(epoch FROM (window_start + make_interval(secs => $2::int)) - now()))::int AS reset_in`,
    [key, windowSeconds],
  )
  const row = rows[0]!
  return {
    allowed: row.count <= limit,
    remaining: Math.max(0, limit - row.count),
    retryAfterSeconds: Math.max(1, row.reset_in),
  }
}

/** The current window's count for `key`, without adding to it. */
export async function peekRateLimit(key: string, windowSeconds: number): Promise<{ count: number; retryAfterSeconds: number }> {
  const { rows } = await getPool().query<{ count: number | null; reset_in: number }>(
    `WITH w AS (SELECT to_timestamp(floor(extract(epoch FROM now()) / $2::int) * $2::int) AS start)
     SELECT (SELECT count FROM rag_rate_limits r WHERE r.bucket_key = $1 AND r.window_start = w.start) AS count,
            ceil(extract(epoch FROM (w.start + make_interval(secs => $2::int)) - now()))::int AS reset_in
     FROM w`,
    [key, windowSeconds],
  )
  return { count: rows[0]?.count ?? 0, retryAfterSeconds: Math.max(1, rows[0]?.reset_in ?? 1) }
}

/**
 * Audit rows written for unauthenticated requests (a wrong key secret, a bad webhook signature) can never be
 * deleted, so each credential or source adds at most `limit` of them a minute; the rest only go to the log.
 */
export async function auditAllowed(key: string, limit = 10): Promise<boolean> {
  return (await consumeRateLimit(`audit:${key}`, limit, 60)).allowed
}

/** Drops finished windows: minute-scale ones after an hour, daily ones (keys ending ":day") after two days. */
export async function pruneRateLimits(): Promise<number> {
  const r = await getPool().query(
    `DELETE FROM rag_rate_limits
     WHERE window_start < now() - CASE WHEN bucket_key LIKE '%:day' THEN interval '2 days' ELSE interval '1 hour' END`,
  )
  return r.rowCount ?? 0
}
