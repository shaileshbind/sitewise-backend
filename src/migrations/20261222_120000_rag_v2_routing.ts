import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_ROUTING_DOWN, V2_ROUTING_UP } from '../rag/db/schema/v2RoutingSchema'

/** Phase 13: intent and answer type on search logs (see src/rag/db/schema/v2RoutingSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_ROUTING_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_ROUTING_DOWN))
}
