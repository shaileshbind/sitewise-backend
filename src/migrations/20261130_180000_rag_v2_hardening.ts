import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_HARDENING_DOWN, V2_HARDENING_UP } from '../rag/db/schema/v2HardeningSchema'

/** v2 Phase 8: the page-refresh outbox keeps URLs until their job finishes (see src/rag/db/schema/v2HardeningSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_HARDENING_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_HARDENING_DOWN))
}
