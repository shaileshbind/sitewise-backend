import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_CLIENTS_DOWN, V2_CLIENTS_UP } from '../rag/db/schema/v2ClientsSchema'

/** v2: clients own websites; plans and client-level quotas (see src/rag/db/schema/v2ClientsSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_CLIENTS_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_CLIENTS_DOWN))
}
