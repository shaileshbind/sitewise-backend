import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import pg from 'pg'
import type { TestProject } from 'vitest/node'

/**
 * Integration tests run against a real PostgreSQL + pgvector, never mocks.
 *
 * Default: a disposable container (same image as docker-compose). Set RAG_TEST_PG_ADMIN_URL to a superuser URL of an
 * existing server instead (e.g. the compose database) to skip the container.
 *
 * The tests connect as `rag_test_app`, an ordinary role: superusers skip row-level security, so testing as one
 * would hide isolation bugs.
 */

const IMAGE = 'pgvector/pgvector:0.8.1-pg18'
const APP_ROLE = 'rag_test_app'
const APP_PASSWORD = 'rag_test_app'
const DB = 'rag_it'

let container: StartedPostgreSqlContainer | undefined

declare module 'vitest' {
  export interface ProvidedContext {
    appDatabaseUrl: string
  }
}

export default async function setup(project: TestProject) {
  let adminUrl = process.env.RAG_TEST_PG_ADMIN_URL
  if (!adminUrl) {
    container = await new PostgreSqlContainer(IMAGE).withDatabase('postgres').withUsername('postgres').withPassword('postgres').start()
    adminUrl = container.getConnectionUri()
  }

  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`)
  await admin.query(`CREATE DATABASE ${DB} OWNER ${APP_ROLE}`)
  await admin.end()

  const inDb = new pg.Client({ connectionString: withDatabase(adminUrl, DB) })
  await inDb.connect()
  await inDb.query('CREATE EXTENSION IF NOT EXISTS vector')
  await inDb.end()

  const appUrl = new URL(withDatabase(adminUrl, DB))
  appUrl.username = APP_ROLE
  appUrl.password = APP_PASSWORD
  project.provide('appDatabaseUrl', appUrl.toString())

  return async () => {
    await container?.stop()
  }
}

function withDatabase(url: string, db: string): string {
  const u = new URL(url)
  u.pathname = `/${db}`
  return u.toString()
}
