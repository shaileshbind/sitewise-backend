/**
 * Phase 13 schema (intent routing and answer types). Each search log records what the router read the message as and
 * what kind of reply it got, so the dashboard can list unanswered questions by intent and tell small talk, partial
 * answers and declines apart.
 *
 * - rag_search_logs.intent: smalltalk, identity, site_question, list_or_compare, buyer_need, off_topic or unsafe;
 *   null for searches before routing, errors before it, and when the router wasn't asked.
 * - rag_search_logs.answer_type: chat, answer, partial, not_found or off_topic; null for errors and older searches.
 */

export const V2_ROUTING_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
ALTER TABLE rag_search_logs
  ADD COLUMN intent text CHECK (intent IN ('smalltalk', 'identity', 'site_question', 'list_or_compare', 'buyer_need', 'off_topic', 'unsafe')),
  ADD COLUMN answer_type text CHECK (answer_type IN ('chat', 'answer', 'partial', 'not_found', 'off_topic'));
`

export const V2_ROUTING_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DO $$ BEGIN
  IF to_regclass('rag_search_logs') IS NOT NULL THEN
    ALTER TABLE rag_search_logs DROP COLUMN IF EXISTS intent, DROP COLUMN IF EXISTS answer_type;
  END IF;
END $$;
`
