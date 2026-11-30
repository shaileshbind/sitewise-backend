import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_ANALYTICS_DOWN, V2_ANALYTICS_UP } from '../rag/db/schema/v2AnalyticsSchema'

/** v2: usage records, daily roll-ups and model prices (see src/rag/db/schema/v2AnalyticsSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_ANALYTICS_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_ANALYTICS_DOWN))
}
