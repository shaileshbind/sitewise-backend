/**
 * v2 Phase 6 schema: client integration (PLAN_V2 §4.4, §11, §12).
 *
 * - rag_websites.widget_config: the widget's public settings (validated by widgetConfigSchema on every read).
 * - rag_search_logs (project_id, request_id) unique, so feedback can point at exactly one search of its website.
 * - rag_search_feedback: one rating per search (the last one wins), with a redacted comment. It goes with its
 *   search log (cascade), so log retention removes feedback too.
 *
 * Access tokens need no table: they are signed and checked against their parent key on every request.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const V2_INTEGRATION_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

ALTER TABLE rag_websites ADD COLUMN widget_config jsonb NOT NULL DEFAULT '{}';

CREATE UNIQUE INDEX rag_search_logs_request_key ON rag_search_logs (project_id, request_id);

CREATE TABLE rag_search_feedback (
  project_id       uuid NOT NULL,
  request_id       text NOT NULL,
  rating           smallint NOT NULL CHECK (rating IN (-1, 1)),
  comment_redacted text CHECK (length(comment_redacted) <= 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, request_id),
  CONSTRAINT rag_search_feedback_log_fk FOREIGN KEY (project_id, request_id) REFERENCES rag_search_logs (project_id, request_id) ON DELETE CASCADE
);
${tenantPolicy('rag_search_feedback')}
`

export const V2_INTEGRATION_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_search_feedback;
DROP INDEX IF EXISTS rag_search_logs_request_key;
DO $$ BEGIN
  IF to_regclass('rag_websites') IS NOT NULL THEN
    ALTER TABLE rag_websites DROP COLUMN IF EXISTS widget_config;
  END IF;
END $$;
`
