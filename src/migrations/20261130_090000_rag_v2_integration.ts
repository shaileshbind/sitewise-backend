import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_INTEGRATION_DOWN, V2_INTEGRATION_UP } from '../rag/db/schema/v2IntegrationSchema'

/** v2: widget settings, search feedback (see src/rag/db/schema/v2IntegrationSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_INTEGRATION_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_INTEGRATION_DOWN))
}
