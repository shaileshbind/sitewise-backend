import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_CONVERSATIONS_DOWN, V2_CONVERSATIONS_UP } from '../rag/db/schema/v2ConversationsSchema'

/** v2 Phase 10: conversation and turn on search logs, and the rewrite usage kind (see src/rag/db/schema/v2ConversationsSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_CONVERSATIONS_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_CONVERSATIONS_DOWN))
}
