import { spaceTableName, spaceTableSql } from './indexSchema'

/**
 * AWS Bedrock (ADR-055): embedding space 2 = Cohere Embed v4 on Bedrock at 1536 dimensions, reached through the
 * global cross-region inference profile.
 *
 * - New websites start on space 2.
 * - Existing websites re-embed into space 2 in the background (ADR-021): search keeps using space 1 until every chunk
 *   has a space-2 vector, then the website switches in one transaction. The worker's AI_EMBED_* budget spreads the
 *   work under the account's Cohere quota.
 * - Website answer settings that name Gemini are cleared, so they use the platform default (Claude on Bedrock).
 */

export const BEDROCK_SPACE = { id: 2, provider: 'bedrock', model: 'global.cohere.embed-v4:0', dimensions: 1536 } as const

const S = BEDROCK_SPACE

export const BEDROCK_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

INSERT INTO rag_embedding_spaces (id, provider, model, dimensions, model_version, table_name, status)
VALUES (${S.id}, '${S.provider}', '${S.model}', ${S.dimensions}, '${S.model}@${S.dimensions}', '${spaceTableName(S.id)}', 'active');

${spaceTableSql(S.id, S.dimensions)}

ALTER TABLE rag_websites ALTER COLUMN active_embedding_space SET DEFAULT ${S.id};
UPDATE rag_websites SET reembed_target_space = ${S.id}, updated_at = now()
 WHERE active_embedding_space <> ${S.id} AND reembed_target_space IS NULL AND deleted_at IS NULL;

UPDATE rag_websites SET ai_config = ai_config - 'provider' - 'chatModel', updated_at = now()
 WHERE ai_config->>'provider' = 'gemini' OR ai_config->>'chatModel' LIKE 'gemini%';
UPDATE rag_plans SET allowed_chat_models = array(SELECT m FROM unnest(allowed_chat_models) m WHERE m NOT LIKE 'gemini%')
 WHERE EXISTS (SELECT 1 FROM unnest(allowed_chat_models) m WHERE m LIKE 'gemini%');
`

// Websites go back to space 1. Its vectors are kept by a switch, so search answers again once the Gemini key is set.
export const BEDROCK_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_websites') IS NOT NULL THEN
    UPDATE rag_websites SET active_embedding_space = 1, reembed_target_space = NULL WHERE active_embedding_space = ${S.id} OR reembed_target_space = ${S.id};
    ALTER TABLE rag_websites ALTER COLUMN active_embedding_space SET DEFAULT 1;
  END IF;
END $$;
DROP TABLE IF EXISTS ${spaceTableName(S.id)};
DO $$ BEGIN
  IF to_regclass('rag_embedding_spaces') IS NOT NULL THEN
    DELETE FROM rag_embedding_spaces WHERE id = ${S.id};
  END IF;
END $$;
`
