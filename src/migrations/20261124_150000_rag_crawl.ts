import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { CRAWL_DOWN, CRAWL_UP } from '../rag/db/schema/crawlSchema'

/** Content sources, documents, crawl jobs and the crawl frontier (see src/rag/db/schema/crawlSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(CRAWL_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(CRAWL_DOWN))
}
