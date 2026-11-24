import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { CORE_DOWN, CORE_UP } from '../rag/db/schema/coreSchema'

/**
 * rag_* core tables and row-level security (see src/rag/db/schema/coreSchema.ts). Hand-written: Payload's schema has
 * no notion of these tables. Adds only new objects; no Payload table is read or altered.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(CORE_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(CORE_DOWN))
}
