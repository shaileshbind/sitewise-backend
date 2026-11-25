/**
 * Phase 7 schema: search logs and monthly usage counters.
 *
 * - rag_search_logs: one row per search (latency, tokens, retrieved chunk IDs and scores, grounded flag, error code).
 *   Queries are stored redacted (emails, phone and card numbers removed) and answers only when the client opted in;
 *   rows older than the client's retention period are deleted by a daily job.
 * - rag_usage_counters: per project and calendar month, incremented with each search, so quota checks are one
 *   primary-key read instead of a sum over events.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const SEARCH_UP = /* sql */ `
ALTER TABLE rag_clients ADD COLUMN log_retention_days smallint NOT NULL DEFAULT 30 CHECK (log_retention_days BETWEEN 1 AND 365);

CREATE TABLE rag_search_logs (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id        uuid NOT NULL REFERENCES rag_clients (project_id),
  request_id        text NOT NULL,
  credential_id     bigint,
  channel           text NOT NULL CHECK (channel IN ('api', 'playground')),
  status            text NOT NULL CHECK (status IN ('answered', 'no_answer', 'error')),
  error_code        text,
  query_redacted    text CHECK (length(query_redacted) <= 1000),
  answer            text CHECK (length(answer) <= 10000),
  retrieved         jsonb NOT NULL DEFAULT '[]',
  grounded          boolean,
  model             text,
  prompt_tokens     integer,
  completion_tokens integer,
  latency_ms        integer,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rag_search_logs_project_time_idx ON rag_search_logs (project_id, created_at DESC);
CREATE INDEX rag_search_logs_time_idx ON rag_search_logs (created_at);
${tenantPolicy('rag_search_logs')}

CREATE TABLE rag_usage_counters (
  project_id      uuid NOT NULL REFERENCES rag_clients (project_id),
  period          date NOT NULL,
  requests        integer NOT NULL DEFAULT 0,
  tokens          bigint NOT NULL DEFAULT 0,
  soft_alerted_at timestamptz,
  PRIMARY KEY (project_id, period)
);
${tenantPolicy('rag_usage_counters')}
`

export const SEARCH_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_usage_counters;
DROP TABLE IF EXISTS rag_search_logs;
DO $$ BEGIN
  IF to_regclass('rag_clients') IS NOT NULL THEN
    ALTER TABLE rag_clients DROP COLUMN IF EXISTS log_retention_days;
  END IF;
END $$;
`
