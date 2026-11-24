import pg from 'pg'

import { getCoreEnv } from '../config/env'

/**
 * The platform's own connection pool for rag_* data (Payload keeps its own). One per process; kept on globalThis so
 * Next.js dev reloads don't open a new pool each time.
 */

const globalForPool = globalThis as unknown as { ragPool?: pg.Pool }

export function getPool(): pg.Pool {
  if (!globalForPool.ragPool) {
    const pool = new pg.Pool({
      connectionString: getCoreEnv().DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      // A runaway query must not hold a connection forever.
      statement_timeout: 30_000,
      application_name: 'rag-ai-search',
    })
    // Idle-client errors (e.g. the server restarted) must not crash the process; the next checkout reconnects.
    pool.on('error', () => {})
    globalForPool.ragPool = pool
  }
  return globalForPool.ragPool
}

/** Tests point the platform at a disposable database. */
export function setPool(pool: pg.Pool): void {
  globalForPool.ragPool = pool
}
