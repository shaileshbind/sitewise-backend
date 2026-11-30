/**
 * v2 Phase 7 schema: usage records and analytics (PLAN_V2 §4.4, §13; ADR-050).
 *
 * - rag_usage_events gains the credential and the channel (`via`). input_tokens / output_tokens hold only what the
 *   provider reported (NULL = not reported); our own estimate goes in estimated_input_tokens. Rows written before
 *   held estimates for embeddings, so those move to the new column.
 * - rag_usage_daily / rag_search_daily: daily roll-ups (UTC days), recomputed hourly for today and yesterday, so
 *   charts outlive the search-log retention. Cost is stored in micro-dollars using the price in force that day.
 * - rag_model_prices: USD per million tokens per provider and model from a date; the AI_PRICE_* environment values
 *   are the fallback when no row applies.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const V2_ANALYTICS_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

ALTER TABLE rag_usage_events
  ADD COLUMN credential_id bigint,
  ADD COLUMN via text CHECK (via IN ('secret', 'publishable', 'token', 'playground', 'indexing')),
  ADD COLUMN estimated_input_tokens integer CHECK (estimated_input_tokens >= 0),
  ALTER COLUMN input_tokens DROP NOT NULL,
  ALTER COLUMN input_tokens DROP DEFAULT,
  ALTER COLUMN output_tokens DROP NOT NULL,
  ALTER COLUMN output_tokens DROP DEFAULT;
-- Embedding rows so far held our estimates, not provider counts.
UPDATE rag_usage_events SET estimated_input_tokens = input_tokens, input_tokens = NULL, output_tokens = NULL WHERE kind IN ('embed_document', 'embed_query');
UPDATE rag_usage_events SET via = 'indexing' WHERE kind = 'embed_document';
CREATE INDEX rag_usage_events_time_idx ON rag_usage_events (created_at);

CREATE TABLE rag_usage_daily (
  project_id             uuid NOT NULL REFERENCES rag_websites (project_id),
  client_id              uuid NOT NULL,
  day                    date NOT NULL,
  kind                   text NOT NULL,
  provider               text NOT NULL,
  model                  text NOT NULL,
  credential_id          bigint NOT NULL DEFAULT 0,
  via                    text NOT NULL,
  requests               integer NOT NULL,
  input_tokens           bigint NOT NULL,
  output_tokens          bigint NOT NULL,
  estimated_input_tokens bigint NOT NULL,
  unreported_requests    integer NOT NULL,
  cost_micros            bigint NOT NULL,
  PRIMARY KEY (project_id, day, kind, provider, model, credential_id, via)
);
CREATE INDEX rag_usage_daily_client_idx ON rag_usage_daily (client_id, day);
CREATE INDEX rag_usage_daily_day_idx ON rag_usage_daily (day);
${tenantPolicy('rag_usage_daily')}

CREATE TABLE rag_search_daily (
  project_id     uuid NOT NULL REFERENCES rag_websites (project_id),
  client_id      uuid NOT NULL,
  day            date NOT NULL,
  credential_id  bigint NOT NULL DEFAULT 0,
  channel        text NOT NULL,
  answered       integer NOT NULL DEFAULT 0,
  no_answer      integer NOT NULL DEFAULT 0,
  errors         integer NOT NULL DEFAULT 0,
  feedback_up    integer NOT NULL DEFAULT 0,
  feedback_down  integer NOT NULL DEFAULT 0,
  latency_p50_ms integer,
  latency_p95_ms integer,
  PRIMARY KEY (project_id, day, credential_id, channel)
);
CREATE INDEX rag_search_daily_client_idx ON rag_search_daily (client_id, day);
CREATE INDEX rag_search_daily_day_idx ON rag_search_daily (day);
${tenantPolicy('rag_search_daily')}

CREATE TABLE rag_model_prices (
  provider          text NOT NULL CHECK (length(provider) BETWEEN 1 AND 50),
  model             text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  effective_from    date NOT NULL,
  input_usd_per_1m  numeric(12, 6) NOT NULL CHECK (input_usd_per_1m >= 0),
  output_usd_per_1m numeric(12, 6) NOT NULL CHECK (output_usd_per_1m >= 0),
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model, effective_from)
);
ALTER TABLE rag_model_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_model_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_model_prices_platform ON rag_model_prices
  USING (rag_current_scope() = 'platform') WITH CHECK (rag_current_scope() = 'platform');
`

export const V2_ANALYTICS_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DROP TABLE IF EXISTS rag_model_prices;
DROP TABLE IF EXISTS rag_search_daily;
DROP TABLE IF EXISTS rag_usage_daily;
DO $$ BEGIN
  IF to_regclass('rag_usage_events') IS NOT NULL AND EXISTS (
    SELECT 1 FROM information_schema.columns WHERE table_name = 'rag_usage_events' AND column_name = 'estimated_input_tokens' AND table_schema = current_schema()
  ) THEN
    -- Estimates go back into input_tokens; unreported counts become 0, as before.
    UPDATE rag_usage_events SET input_tokens = coalesce(input_tokens, estimated_input_tokens, 0), output_tokens = coalesce(output_tokens, 0);
    DROP INDEX IF EXISTS rag_usage_events_time_idx;
    ALTER TABLE rag_usage_events
      DROP COLUMN credential_id, DROP COLUMN via, DROP COLUMN estimated_input_tokens,
      ALTER COLUMN input_tokens SET DEFAULT 0, ALTER COLUMN input_tokens SET NOT NULL,
      ALTER COLUMN output_tokens SET DEFAULT 0, ALTER COLUMN output_tokens SET NOT NULL;
  END IF;
END $$;
`
