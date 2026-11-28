/**
 * v2 Phase 3 schema: clients own websites (PLAN_V2 §4.1, ADR-043/044).
 *
 * - v1's rag_clients held one website per client, so it becomes rag_websites: a rename that keeps every row,
 *   reference and policy. project_id stays the website's ID and the tenant key of every child table.
 * - rag_clients is created again with its new meaning, the company you serve, with a plan and a status.
 * - rag_plans and per-client overrides set the limits; rag_client_usage_counters holds the client's monthly quota.
 *
 * Client-level rows are visible only to their own client (app.client_id), to platform scope, and for reading to the
 * pre-authentication scope. app.client_id is set by ensureClientScope() from the context website's own row, never
 * from a request; a trigger keeps a website's client_id from ever changing, so it can't be pointed at another client.
 */

/** Renames the constraints, indexes, policies and identity sequence of table `to` from prefix `from_` to `to_`. */
const RENAME_PREFIX = (from: string, to: string) => /* sql */ `
DO $$ DECLARE r record; BEGIN
  IF to_regclass('${to}') IS NULL THEN RETURN; END IF;
  FOR r IN SELECT conname FROM pg_constraint WHERE conrelid = '${to}'::regclass AND conname LIKE '${from.replace(/_/g, '\\_')}\\_%' LOOP
    EXECUTE format('ALTER TABLE ${to} RENAME CONSTRAINT %I TO %I', r.conname, '${to}_' || substr(r.conname, ${from.length + 2}));
  END LOOP;
  FOR r IN SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${to}' AND indexname LIKE '${from.replace(/_/g, '\\_')}\\_%' LOOP
    EXECUTE format('ALTER INDEX %I RENAME TO %I', r.indexname, '${to}_' || substr(r.indexname, ${from.length + 2}));
  END LOOP;
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = current_schema() AND tablename = '${to}' AND policyname LIKE '${from.replace(/_/g, '\\_')}\\_%' LOOP
    EXECUTE format('ALTER POLICY %I ON ${to} RENAME TO %I', r.policyname, '${to}_' || substr(r.policyname, ${from.length + 2}));
  END LOOP;
  IF to_regclass('${from}_id_seq') IS NOT NULL THEN EXECUTE 'ALTER SEQUENCE ${from}_id_seq RENAME TO ${to}_id_seq'; END IF;
END $$;
`

export const V2_CLIENTS_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

-- 1. The per-website table keeps everything; only names change.
ALTER TABLE rag_clients RENAME TO rag_websites;
${RENAME_PREFIX('rag_clients', 'rag_websites')}

CREATE FUNCTION rag_current_client() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.client_id', true), '')::uuid $$;

-- 2. Plans. NULL limits mean unlimited.
CREATE TABLE rag_plans (
  id                    smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code                  text NOT NULL CHECK (code ~ '^[a-z0-9-]{2,40}$'),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  monthly_searches      integer CHECK (monthly_searches >= 0),
  monthly_tokens        bigint CHECK (monthly_tokens >= 0),
  max_websites          integer CHECK (max_websites >= 1),
  max_pages_per_website integer CHECK (max_pages_per_website >= 1),
  min_recrawl_hours     integer NOT NULL DEFAULT 24 CHECK (min_recrawl_hours BETWEEN 1 AND 8760),
  allowed_chat_models   text[] NOT NULL DEFAULT '{}' CHECK (cardinality(allowed_chat_models) <= 20),
  over_quota            text NOT NULL DEFAULT 'reject' CHECK (over_quota IN ('reject', 'throttle')),
  throttle_per_minute   smallint NOT NULL DEFAULT 2 CHECK (throttle_per_minute BETWEEN 1 AND 60),
  key_rpm_secret        integer NOT NULL DEFAULT 60 CHECK (key_rpm_secret BETWEEN 1 AND 100000),
  key_rpm_browser       integer NOT NULL DEFAULT 20 CHECK (key_rpm_browser BETWEEN 1 AND 100000),
  soft_alert_pct        smallint NOT NULL DEFAULT 80 CHECK (soft_alert_pct BETWEEN 1 AND 100),
  archived_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_plans_code_key UNIQUE (code)
);
-- Placeholders (PLAN_V2 Q3); edit them in the dashboard.
INSERT INTO rag_plans (code, name, monthly_searches, monthly_tokens, max_websites, max_pages_per_website, min_recrawl_hours) VALUES
  ('starter', 'Starter', 5000, 5000000, 2, 500, 24),
  ('growth', 'Growth', 25000, 25000000, 5, 2000, 12),
  ('enterprise', 'Enterprise', NULL, NULL, NULL, 10000, 6);

-- 3. Clients: the companies that own websites.
CREATE TABLE rag_clients (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  company_name           text CHECK (length(company_name) <= 200),
  contact_name           text CHECK (length(contact_name) <= 200),
  contact_email          text CHECK (length(contact_email) <= 320),
  contact_phone          text CHECK (length(contact_phone) <= 40),
  status                 text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'inactive', 'suspended', 'pending_deletion')),
  status_reason          text CHECK (length(status_reason) <= 500),
  plan_id                smallint NOT NULL REFERENCES rag_plans (id),
  monthly_searches       integer CHECK (monthly_searches >= 0),
  monthly_tokens         bigint CHECK (monthly_tokens >= 0),
  max_websites           integer CHECK (max_websites >= 1),
  max_pages_per_website  integer CHECK (max_pages_per_website >= 1),
  min_recrawl_hours      integer CHECK (min_recrawl_hours BETWEEN 1 AND 8760),
  allowed_chat_models    text[] CHECK (cardinality(allowed_chat_models) <= 20),
  status_before_deletion text CHECK (status_before_deletion IN ('pending', 'active', 'inactive', 'suspended')),
  deleted_at             timestamptz,
  hard_delete_after      timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_clients_client_id_key UNIQUE (client_id),
  CONSTRAINT rag_clients_deletion_state CHECK ((status = 'pending_deletion') = (deleted_at IS NOT NULL)),
  CONSTRAINT rag_clients_suspend_reason CHECK (status <> 'suspended' OR status_reason IS NOT NULL)
);
CREATE INDEX rag_clients_status_idx ON rag_clients (status);
CREATE INDEX rag_clients_plan_idx ON rag_clients (plan_id);
CREATE INDEX rag_clients_hard_delete_idx ON rag_clients (hard_delete_after) WHERE deleted_at IS NOT NULL;

-- 4. Every existing website gets its own client (same name and contact), on the Starter plan.
ALTER TABLE rag_websites ADD COLUMN client_id uuid, ADD COLUMN deleted_with_client boolean NOT NULL DEFAULT false;
UPDATE rag_websites SET client_id = gen_random_uuid();
INSERT INTO rag_clients (client_id, name, contact_name, contact_email, status, plan_id, created_at)
SELECT w.client_id, w.name, w.contact_name, w.contact_email,
       CASE WHEN w.status = 'pending_deletion' THEN coalesce(w.status_before_deletion, 'inactive') ELSE w.status END,
       (SELECT id FROM rag_plans WHERE code = 'starter'), w.created_at
FROM rag_websites w;
ALTER TABLE rag_websites ALTER COLUMN client_id SET NOT NULL;
ALTER TABLE rag_websites ADD CONSTRAINT rag_websites_client_fk FOREIGN KEY (client_id) REFERENCES rag_clients (client_id);
CREATE INDEX rag_websites_client_idx ON rag_websites (client_id);

CREATE FUNCTION rag_websites_client_immutable() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'rag_websites.client_id cannot change'; END $$;
CREATE TRIGGER rag_websites_client_fixed BEFORE UPDATE OF client_id ON rag_websites
  FOR EACH ROW WHEN (OLD.client_id IS DISTINCT FROM NEW.client_id) EXECUTE FUNCTION rag_websites_client_immutable();

-- 5. Client-level monthly quota counters.
CREATE TABLE rag_client_usage_counters (
  client_id       uuid NOT NULL REFERENCES rag_clients (client_id),
  period          date NOT NULL,
  searches        integer NOT NULL DEFAULT 0,
  tokens          bigint NOT NULL DEFAULT 0,
  soft_alerted_at timestamptz,
  PRIMARY KEY (client_id, period)
);

-- 6. Row-level security.
ALTER TABLE rag_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_plans_read ON rag_plans FOR SELECT USING (true);
CREATE POLICY rag_plans_write ON rag_plans USING (rag_current_scope() = 'platform') WITH CHECK (rag_current_scope() = 'platform');

ALTER TABLE rag_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_clients_read ON rag_clients FOR SELECT
  USING (client_id = rag_current_client() OR rag_current_scope() IN ('platform', 'auth'));
CREATE POLICY rag_clients_write ON rag_clients
  USING (rag_current_scope() = 'platform') WITH CHECK (rag_current_scope() = 'platform');

ALTER TABLE rag_client_usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_client_usage_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_client_usage_counters_tenant ON rag_client_usage_counters
  USING (client_id = rag_current_client() OR rag_current_scope() = 'platform')
  WITH CHECK (client_id = rag_current_client() OR rag_current_scope() = 'platform');
`

export const V2_CLIENTS_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DROP TABLE IF EXISTS rag_client_usage_counters;
-- Only when the v2 layout is present: otherwise rag_clients is still v1's table and must stay.
DO $$ BEGIN
  IF to_regclass('rag_websites') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS rag_websites_client_fixed ON rag_websites;
    ALTER TABLE rag_websites DROP CONSTRAINT IF EXISTS rag_websites_client_fk;
    DROP INDEX IF EXISTS rag_websites_client_idx;
    ALTER TABLE rag_websites DROP COLUMN IF EXISTS client_id, DROP COLUMN IF EXISTS deleted_with_client;
    DROP TABLE IF EXISTS rag_clients;
    ALTER TABLE rag_websites RENAME TO rag_clients;
  END IF;
END $$;
${RENAME_PREFIX('rag_websites', 'rag_clients')}
DROP FUNCTION IF EXISTS rag_websites_client_immutable();
DROP TABLE IF EXISTS rag_plans;
DROP FUNCTION IF EXISTS rag_current_client();
`
