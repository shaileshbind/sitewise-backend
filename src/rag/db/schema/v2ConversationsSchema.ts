/**
 * v2 Phase 10 schema (conversations, ADR-065). The conversation itself travels with the visitor as a sealed token;
 * the database only records which conversation and turn each search belonged to.
 *
 * - rag_search_logs.conversation_id / turn: a random ID per conversation (not linked to a person) and the question's
 *   turn, 1 for a first question.
 * - rag_search_logs.standalone_query_redacted: a follow-up's question as rewritten for the search, redacted like the
 *   question; analytics group follow-ups by it.
 * - rag_usage_events.kind gains 'rewrite_query' (the follow-up rewrite call).
 */

export const V2_CONVERSATIONS_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
ALTER TABLE rag_search_logs
  ADD COLUMN conversation_id uuid,
  ADD COLUMN turn smallint CHECK (turn >= 1),
  ADD COLUMN standalone_query_redacted text CHECK (length(standalone_query_redacted) <= 1000);
ALTER TABLE rag_usage_events DROP CONSTRAINT rag_usage_events_kind_check;
ALTER TABLE rag_usage_events ADD CONSTRAINT rag_usage_events_kind_check CHECK (kind IN ('embed_document', 'embed_query', 'generate', 'rewrite_query'));
`

export const V2_CONVERSATIONS_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_usage_events') IS NOT NULL THEN
    -- Rewrite calls were answer-model calls: the older schema counts them as generation.
    UPDATE rag_usage_events SET kind = 'generate' WHERE kind = 'rewrite_query';
    ALTER TABLE rag_usage_events DROP CONSTRAINT IF EXISTS rag_usage_events_kind_check;
    ALTER TABLE rag_usage_events ADD CONSTRAINT rag_usage_events_kind_check CHECK (kind IN ('embed_document', 'embed_query', 'generate'));
  END IF;
  IF to_regclass('rag_search_logs') IS NOT NULL THEN
    ALTER TABLE rag_search_logs DROP COLUMN IF EXISTS conversation_id, DROP COLUMN IF EXISTS turn, DROP COLUMN IF EXISTS standalone_query_redacted;
  END IF;
END $$;
`
