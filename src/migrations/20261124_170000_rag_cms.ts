import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { CMS_DOWN, CMS_UP } from '../rag/db/schema/cmsSchema'

/** CMS sync runs, webhook outbox and nonces (see src/rag/db/schema/cmsSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(CMS_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(CMS_DOWN))
}
