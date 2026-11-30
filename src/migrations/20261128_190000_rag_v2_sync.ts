import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_SYNC_DOWN, V2_SYNC_UP } from '../rag/db/schema/v2SyncSchema'

/** v2: domain verification and site webhooks (see src/rag/db/schema/v2SyncSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_SYNC_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_SYNC_DOWN))
}
