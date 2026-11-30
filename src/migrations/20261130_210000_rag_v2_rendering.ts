import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_RENDERING_DOWN, V2_RENDERING_UP } from '../rag/db/schema/v2RenderingSchema'

/** v2 Phase 9: which crawled pages were rendered with JavaScript (see src/rag/db/schema/v2RenderingSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_RENDERING_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_RENDERING_DOWN))
}
