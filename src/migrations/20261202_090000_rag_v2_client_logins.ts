import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_CLIENT_LOGINS_DOWN, V2_CLIENT_LOGINS_UP } from '../rag/db/schema/v2ClientLoginsSchema'

/** v2 Phase 11: client logins, sessions and one-time links (see src/rag/db/schema/v2ClientLoginsSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_CLIENT_LOGINS_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_CLIENT_LOGINS_DOWN))
}
