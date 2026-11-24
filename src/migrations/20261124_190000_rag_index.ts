import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { INDEX_DOWN, INDEX_UP } from '../rag/db/schema/indexSchema'

/** Chunks, embedding spaces (space 1 = gemini-embedding-001 @ 768), vectors and usage events (see indexSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(INDEX_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(INDEX_DOWN))
}
