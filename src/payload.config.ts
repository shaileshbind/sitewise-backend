import { postgresAdapter } from '@payloadcms/db-postgres'
import path from 'path'
import { buildConfig } from 'payload'
import { fileURLToPath } from 'url'

import { Users } from './collections/Users'
import { getCoreEnv } from './rag/config/env'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

// Validates every platform variable at startup (web server, Payload CLI, migrations) and stops on the first problem.
const env = getCoreEnv()

export default buildConfig({
  admin: {
    user: Users.slug,
    importMap: { baseDir: path.resolve(dirname) },
    meta: { titleSuffix: ' · RAG platform' },
  },
  collections: [Users],
  secret: env.PAYLOAD_SECRET,
  // Schema changes only through migrations (never Drizzle push), so Payload never touches the rag_* tables.
  db: postgresAdapter({
    pool: { connectionString: env.DATABASE_URL },
    push: false,
    migrationDir: path.resolve(dirname, 'migrations'),
  }),
  typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
  // Not used by the platform; one less public surface.
  graphQL: { disable: true },
  // The dashboard talks to this server from its own server (BFF), never from a browser: no CORS origins needed.
  cors: [],
  // Payload's own admin panel uses a cookie: only accept it from this server's origin (CSRF).
  ...(env.PUBLIC_SERVER_URL ? { serverURL: env.PUBLIC_SERVER_URL, csrf: [env.PUBLIC_SERVER_URL] } : {}),
  telemetry: false,
})
