import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { SEARCH_DOWN, SEARCH_UP } from '../rag/db/schema/searchSchema'

/** Search logs and monthly usage counters (see src/rag/db/schema/searchSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(SEARCH_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(SEARCH_DOWN))
}
