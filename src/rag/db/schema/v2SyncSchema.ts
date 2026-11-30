/**
 * v2 Phase 5 schema: domain verification and page sync (PLAN_V2 §4.3, §9, §10; ADR-036, ADR-048, ADR-056).
 *
 * - rag_domain_verifications: proof that whoever set up a website controls its domain, one row per attempt and host.
 *   At most one live row (pending, verified or failed) per website and host; revoked rows stay as history.
 *   check_requested_at is the "check now" outbox: the worker claims it and runs the check.
 * - rag_page_refresh_requests: the site-webhook outbox, one row per URL so repeated events coalesce. Rows hold only
 *   a URL and an event name; nothing from a webhook body is ever stored as content.
 *
 * Every website that exists when this runs gets an admin override, so v1 websites keep crawling.
 */

const tenantPolicy = (table: string) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_tenant ON ${table}
  USING (project_id = rag_current_project() OR rag_current_scope() = 'platform')
  WITH CHECK (project_id = rag_current_project() OR rag_current_scope() = 'platform');
`

export const V1_OVERRIDE_REASON = 'Created before ownership verification existed (v1)'

export const V2_SYNC_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

CREATE TABLE rag_domain_verifications (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id           uuid NOT NULL REFERENCES rag_websites (project_id),
  host                 text NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  method               text NOT NULL CHECK (method IN ('dns_txt', 'http_file', 'meta_tag', 'admin_override')),
  token                text NOT NULL CHECK (token ~ '^[a-z2-7]{32}$'),
  status               text NOT NULL CHECK (status IN ('pending', 'verified', 'failed', 'revoked')),
  covers_subdomains    boolean NOT NULL DEFAULT false,
  matched_record       text CHECK (length(matched_record) <= 300),
  override_reason      text CHECK (length(override_reason) BETWEEN 10 AND 500),
  created_by           text NOT NULL CHECK (length(created_by) <= 200),
  check_requested_at   timestamptz,
  verified_at          timestamptz,
  last_checked_at      timestamptz,
  consecutive_failures smallint NOT NULL DEFAULT 0,
  last_error           text CHECK (length(last_error) <= 500),
  revoked_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_domain_verifications_project_id_key UNIQUE (project_id, id),
  CONSTRAINT rag_domain_verifications_override_reason CHECK ((method = 'admin_override') = (override_reason IS NOT NULL)),
  CONSTRAINT rag_domain_verifications_verified_at CHECK (status <> 'verified' OR verified_at IS NOT NULL),
  CONSTRAINT rag_domain_verifications_revoked_at CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE UNIQUE INDEX rag_domain_verifications_live_host ON rag_domain_verifications (project_id, host) WHERE status <> 'revoked';
CREATE INDEX rag_domain_verifications_check_idx ON rag_domain_verifications (check_requested_at) WHERE check_requested_at IS NOT NULL;
CREATE INDEX rag_domain_verifications_project_idx ON rag_domain_verifications (project_id, created_at DESC);
${tenantPolicy('rag_domain_verifications')}

CREATE TABLE rag_page_refresh_requests (
  project_id   uuid NOT NULL REFERENCES rag_websites (project_id),
  url          text NOT NULL CHECK (length(url) <= 2048),
  event        text NOT NULL CHECK (event IN ('page.created', 'page.updated', 'page.deleted')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, url)
);
CREATE INDEX rag_page_refresh_requests_time_idx ON rag_page_refresh_requests (requested_at);
${tenantPolicy('rag_page_refresh_requests')}

-- Websites created before verification existed keep crawling. The token is random but unused (overrides are never checked).
INSERT INTO rag_domain_verifications (project_id, host, method, token, status, covers_subdomains, override_reason, created_by, verified_at)
SELECT project_id, website_host, 'admin_override', translate(replace(gen_random_uuid()::text, '-', ''), '0189', 'wxyz'), 'verified', true,
       '${V1_OVERRIDE_REASON}', 'system:migration', now()
FROM rag_websites;
`

export const V2_SYNC_DOWN = /* sql */ `
DROP TABLE IF EXISTS rag_page_refresh_requests;
DROP TABLE IF EXISTS rag_domain_verifications;
`
