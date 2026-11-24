import { randomBytes } from 'node:crypto'
import { inject } from 'vitest'

// Runs before each integration test file: point the platform at the disposable database with throwaway secrets.
process.env.DATABASE_URL = inject('appDatabaseUrl')
process.env.PAYLOAD_SECRET = randomBytes(32).toString('hex')
process.env.RAG_MASTER_SECRET = randomBytes(32).toString('base64')
process.env.RAG_ENCRYPTION_KEY = `v1:${randomBytes(32).toString('base64')}`
process.env.LOG_LEVEL = 'error'
