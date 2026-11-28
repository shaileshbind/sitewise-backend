import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

import { BEDROCK_DOWN, BEDROCK_UP } from '../rag/db/schema/bedrockSchema'

/** AWS Bedrock: Cohere Embed v4 embedding space and the re-embed of existing websites (see src/rag/db/schema/bedrockSchema.ts). */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(BEDROCK_UP))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(BEDROCK_DOWN))
}
