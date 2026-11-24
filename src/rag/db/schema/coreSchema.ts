/**
 * Core rag_* schema (Phase 3): clients, credentials, audit log, rate-limit counters, plus row-level security.
 *
 * Plain SQL strings so the Payload migration (src/migrations) and the integration tests apply exactly the same
 * statements. Nothing here reads or alters a Payload table.
 *
 * Tenant isolation, layer 2 (ADR-005): every table with a project_id has RLS enabled AND forced (so the owning role is
 * subject to it too). A row is visible only when the transaction set app.project_id to its project, or set
 * app.scope = 'platform' (admin and worker code). Without either setting, no rows are visible.
 * Superusers and BYPASSRLS roles skip RLS entirely, so the app must connect as an ordinary role (checked by
 * /api/ready).
 */

export const CORE_UP = /* sql */ `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE FUNCTION rag_current_project() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.project_id', true), '')::uuid $$;

CREATE FUNCTION rag_current_scope() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(nullif(current_setting('app.scope', true), ''), 'none') $$;

CREATE TABLE rag_clients (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id             uuid NOT NULL DEFAULT gen_random_uuid(),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  contact_name           text CHECK (length(contact_name) <= 200),
  contact_email          text CHECK (length(contact_email) <= 320),
  website_url            text NOT NULL CHECK (length(website_url) <= 2048),
  website_host           text NOT NULL,
  include_subdomains     boolean NOT NULL DEFAULT false,
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'pending_deletion')),
  allowed_origins        text[] NOT NULL DEFAULT '{}' CHECK (cardinality(allowed_origins) <= 50),
  ai_config              jsonb NOT NULL DEFAULT '{}',
  byo_ai_key_enc         bytea,
  byo_ai_key_kv          smallint,
  indexing_config        jsonb NOT NULL DEFAULT '{}',
  retrieval_config       jsonb NOT NULL DEFAULT '{}',
  quota_monthly_requests integer CHECK (quota_monthly_requests >= 0),
  quota_monthly_tokens   bigint CHECK (quota_monthly_tokens >= 0),
  quota_soft_pct         smallint NOT NULL DEFAULT 80 CHECK (quota_soft_pct BETWEEN 1 AND 100),
  store_answers          boolean NOT NULL DEFAULT false,
  active_embedding_space smallint NOT NULL DEFAULT 1,
  status_before_deletion text CHECK (status_before_deletion IN ('active', 'inactive')),
  deleted_at             timestamptz,
  hard_delete_after      timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_clients_project_id_key UNIQUE (project_id),
  CONSTRAINT rag_clients_byo_key_pair CHECK ((byo_ai_key_enc IS NULL) = (byo_ai_key_kv IS NULL)),
  CONSTRAINT rag_clients_deletion_state CHECK ((status = 'pending_deletion') = (deleted_at IS NOT NULL))
);
-- One live client per website; a soft-deleted client frees its URL.
CREATE UNIQUE INDEX rag_clients_website_live_key ON rag_clients (website_url) WHERE deleted_at IS NULL;
CREATE INDEX rag_clients_status_idx ON rag_clients (status);
CREATE INDEX rag_clients_hard_delete_idx ON rag_clients (hard_delete_after) WHERE deleted_at IS NOT NULL;

CREATE TABLE rag_credentials (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      uuid NOT NULL REFERENCES rag_clients (project_id),
  kind            text NOT NULL CHECK (kind IN ('secret', 'publishable')),
  lookup_prefix   text NOT NULL CHECK (lookup_prefix ~ '^[a-z2-7]{12}$'),
  credential_hash bytea NOT NULL CHECK (length(credential_hash) = 32),
  pepper_version  smallint NOT NULL,
  scopes          text[] NOT NULL CHECK (cardinality(scopes) >= 1),
  label           text CHECK (length(label) <= 100),
  expires_at      timestamptz,
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  rotated_from    bigint REFERENCES rag_credentials (id),
  overlap_until   timestamptz,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_credentials_lookup_prefix_key UNIQUE (lookup_prefix),
  CONSTRAINT rag_credentials_project_id_key UNIQUE (project_id, id),
  -- A publishable key can only ever search.
  CONSTRAINT rag_credentials_publishable_scope CHECK (kind = 'secret' OR scopes = ARRAY['search:read'])
);
CREATE INDEX rag_credentials_project_idx ON rag_credentials (project_id, created_at DESC);
CREATE INDEX rag_credentials_rotated_from_idx ON rag_credentials (rotated_from);

-- Append-only. No foreign key to rag_clients: the record of a deletion must outlive the client.
CREATE TABLE rag_audit_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_type  text NOT NULL CHECK (actor_type IN ('admin', 'credential', 'system', 'anonymous')),
  actor_id    text,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  project_id  uuid,
  request_id  text,
  ip          inet,
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rag_audit_logs_created_idx ON rag_audit_logs (created_at DESC);
CREATE INDEX rag_audit_logs_project_idx ON rag_audit_logs (project_id, created_at DESC);
CREATE INDEX rag_audit_logs_action_idx ON rag_audit_logs (action, created_at DESC);

CREATE FUNCTION rag_audit_logs_immutable() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'rag_audit_logs is append-only'; END $$;
CREATE TRIGGER rag_audit_logs_no_update BEFORE UPDATE OR DELETE ON rag_audit_logs
  FOR EACH ROW EXECUTE FUNCTION rag_audit_logs_immutable();
CREATE TRIGGER rag_audit_logs_no_truncate BEFORE TRUNCATE ON rag_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION rag_audit_logs_immutable();

-- Fixed-window counters shared by every app instance. Unlogged: losing counters on a crash is acceptable.
CREATE UNLOGGED TABLE rag_rate_limits (
  bucket_key   text NOT NULL,
  window_start timestamptz NOT NULL,
  count        integer NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);

-- Row-level security ---------------------------------------------------------------------------------------------
ALTER TABLE rag_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_clients_tenant ON rag_clients
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
-- Pre-authentication: resolving a credential needs its client's status before a project context exists.
CREATE POLICY rag_clients_auth_read ON rag_clients FOR SELECT
  USING (rag_current_scope() = 'auth');

ALTER TABLE rag_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_credentials_tenant ON rag_credentials
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
CREATE POLICY rag_credentials_auth_read ON rag_credentials FOR SELECT
  USING (rag_current_scope() = 'auth');

-- Anyone may append an audit entry; only platform scope reads them.
ALTER TABLE rag_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_audit_logs_append ON rag_audit_logs FOR INSERT WITH CHECK (true);
CREATE POLICY rag_audit_logs_read ON rag_audit_logs FOR SELECT USING (rag_current_scope() = 'platform');
`

export const CORE_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_rate_limits;
DROP TABLE IF EXISTS rag_audit_logs;
DROP FUNCTION IF EXISTS rag_audit_logs_immutable();
DROP TABLE IF EXISTS rag_credentials;
DROP TABLE IF EXISTS rag_clients;
DROP FUNCTION IF EXISTS rag_current_scope();
DROP FUNCTION IF EXISTS rag_current_project();
-- The vector extension is left in place: other objects may use it and it holds no data.
`
