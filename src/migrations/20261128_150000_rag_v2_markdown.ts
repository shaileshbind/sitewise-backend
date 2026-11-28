import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { V2_MARKDOWN_DOWN, V2_MARKDOWN_UP } from '../rag/db/schema/v2MarkdownSchema'

/** v2: Markdown versions and index generations (see src/rag/db/schema/v2MarkdownSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(V2_MARKDOWN_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(V2_MARKDOWN_DOWN))
}
