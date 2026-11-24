/**
 * Phase 5 schema: indexing a client's own Payload CMS (Model B, ADR-002).
 *
 * - rag_cms_sync_runs: backfills and reconciliations, with progress and per-record errors.
 * - rag_cms_sync_requests: transactional outbox filled by the signed webhook; the worker turns rows into jobs.
 * - rag_webhook_nonces: replay protection for webhook signatures.
 * - rag_documents.last_seen_run_id: which sync run last confirmed a CMS record is published (for drift repair).
 *
 * Only rag_* objects are touched. Same tenant policy and composite foreign keys as the other rag tables.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const CMS_UP = /* sql */ `
ALTER TABLE rag_documents ADD COLUMN last_seen_run_id bigint;

-- One CMS connection per client.
CREATE UNIQUE INDEX rag_content_sources_one_cms ON rag_content_sources (project_id) WHERE kind = 'payload_remote';

-- The webhook looks its source up by public ID before any project is known (scope 'auth', read only).
CREATE POLICY rag_content_sources_auth_read ON rag_content_sources FOR SELECT USING (rag_current_scope() = 'auth');

CREATE TABLE rag_cms_sync_runs (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id            uuid NOT NULL,
  source_id             bigint NOT NULL,
  kind                  text NOT NULL CHECK (kind IN ('backfill', 'reconcile')),
  state                 text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'cancelled', 'completed', 'failed')),
  dispatch_requested_at timestamptz DEFAULT now(),
  collections           text[] NOT NULL,
  published_total       integer NOT NULL DEFAULT 0,
  processed             integer NOT NULL DEFAULT 0,
  indexed               integer NOT NULL DEFAULT 0,
  unchanged             integer NOT NULL DEFAULT 0,
  removed               integer NOT NULL DEFAULT 0,
  failed                integer NOT NULL DEFAULT 0,
  errors                jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_array_length(errors) <= 100),
  pages_pending         integer NOT NULL DEFAULT 0,
  started_at            timestamptz,
  finished_at           timestamptz,
  error                 text CHECK (length(error) <= 1000),
  created_by            text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_cms_sync_runs_project_id_key UNIQUE (project_id, id),
  CONSTRAINT rag_cms_sync_runs_source_fk FOREIGN KEY (project_id, source_id) REFERENCES rag_content_sources (project_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX rag_cms_sync_runs_one_active ON rag_cms_sync_runs (source_id) WHERE state IN ('queued', 'running');
CREATE INDEX rag_cms_sync_runs_project_idx ON rag_cms_sync_runs (project_id, created_at DESC);
CREATE INDEX rag_cms_sync_runs_dispatch_idx ON rag_cms_sync_runs (dispatch_requested_at) WHERE dispatch_requested_at IS NOT NULL;

CREATE TABLE rag_cms_sync_requests (
  project_id   uuid NOT NULL,
  source_id    bigint NOT NULL,
  collection   text NOT NULL CHECK (length(collection) <= 100),
  record_id    text NOT NULL CHECK (length(record_id) <= 100),
  requested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, source_id, collection, record_id),
  CONSTRAINT rag_cms_sync_requests_source_fk FOREIGN KEY (project_id, source_id) REFERENCES rag_content_sources (project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_cms_sync_requests_time_idx ON rag_cms_sync_requests (requested_at);

CREATE TABLE rag_webhook_nonces (
  project_id uuid NOT NULL,
  source_id  bigint NOT NULL,
  nonce      text NOT NULL CHECK (length(nonce) <= 128),
  seen_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, nonce),
  CONSTRAINT rag_webhook_nonces_source_fk FOREIGN KEY (project_id, source_id) REFERENCES rag_content_sources (project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_webhook_nonces_seen_idx ON rag_webhook_nonces (seen_at);
CREATE INDEX rag_webhook_nonces_project_idx ON rag_webhook_nonces (project_id);

${tenantPolicy('rag_cms_sync_runs')}
${tenantPolicy('rag_cms_sync_requests')}
${tenantPolicy('rag_webhook_nonces')}
`

export const CMS_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_webhook_nonces;
DROP TABLE IF EXISTS rag_cms_sync_requests;
DROP TABLE IF EXISTS rag_cms_sync_runs;
DROP INDEX IF EXISTS rag_content_sources_one_cms;
DO $$ BEGIN
  IF to_regclass('rag_content_sources') IS NOT NULL THEN
    DROP POLICY IF EXISTS rag_content_sources_auth_read ON rag_content_sources;
  END IF;
  IF to_regclass('rag_documents') IS NOT NULL THEN
    ALTER TABLE rag_documents DROP COLUMN IF EXISTS last_seen_run_id;
  END IF;
END $$;
`
