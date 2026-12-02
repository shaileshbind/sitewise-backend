/**
 * v2 Phase 11 schema (client logins, ADR-066). People at a client sign in to their own dashboard.
 *
 * - rag_client_users: one login per email address, belonging to one client, as `owner` or `member`. A login starts
 *   `invited` with no password and becomes `active` when the invitation link is used.
 * - rag_client_sessions: opaque session tokens, stored only as a keyed hash, with an idle and an absolute expiry.
 * - rag_client_user_links: single-use invitation and password-reset links, also stored only as a keyed hash.
 *
 * Two new database scopes:
 * - `client`: a signed-in client user. app.client_id is set from the verified session, never from a request. It sees
 *   its own client's websites (read only), users, sessions and links. Website data is still read per website, in that
 *   website's own project scope.
 * - `login`: sign-in, invitation and reset handling before anyone is known. It may read logins and clients and
 *   update logins, sessions and links, but never delete or see website data.
 *
 * rag_audit_logs.actor_type gains 'client_user'.
 *
 * Like the other client-level tables, rag_client_users has no foreign key to rag_clients (whose down path must be able
 * to drop it); the client's hard delete removes its logins (CLIENT_TABLES_DELETE_ORDER), and sessions and links go
 * with their login.
 */

const CLIENT_OWN = `rag_current_scope() = 'client' AND client_id = rag_current_client()`

const policies = (table: string, login: ('SELECT' | 'INSERT' | 'UPDATE')[]) => /* sql */ `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${table}_platform ON ${table} USING (rag_current_scope() = 'platform') WITH CHECK (rag_current_scope() = 'platform');
CREATE POLICY ${table}_client ON ${table} USING (${CLIENT_OWN}) WITH CHECK (${CLIENT_OWN});
${login
  .map((cmd) =>
    cmd === 'INSERT'
      ? `CREATE POLICY ${table}_login_insert ON ${table} FOR INSERT WITH CHECK (rag_current_scope() = 'login');`
      : cmd === 'UPDATE'
        ? `CREATE POLICY ${table}_login_update ON ${table} FOR UPDATE USING (rag_current_scope() = 'login') WITH CHECK (rag_current_scope() = 'login');`
        : `CREATE POLICY ${table}_login_read ON ${table} FOR SELECT USING (rag_current_scope() = 'login');`,
  )
  .join('\n')}
`

const ACTOR_TYPES_V1 = `'admin', 'credential', 'system', 'anonymous'`

export const V2_CLIENT_LOGINS_UP = /* sql */ `
SELECT set_config('app.scope', 'platform', true);

CREATE TABLE rag_client_users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id           uuid NOT NULL,
  email               text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  name                text CHECK (length(name) <= 200),
  role                text NOT NULL CHECK (role IN ('owner', 'member')),
  status              text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  password_hash       text CHECK (length(password_hash) <= 300),
  password_changed_at timestamptz,
  failed_logins       integer NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  locked_until        timestamptz,
  last_login_at       timestamptz,
  created_by          text NOT NULL CHECK (length(created_by) <= 100),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_client_users_id_client_key UNIQUE (id, client_id),
  CONSTRAINT rag_client_users_active_password CHECK (status <> 'active' OR password_hash IS NOT NULL)
);
CREATE UNIQUE INDEX rag_client_users_email_idx ON rag_client_users (email);
CREATE INDEX rag_client_users_client_idx ON rag_client_users (client_id);

-- client_id repeats the login's client so row-level security needs no join; the composite key keeps them equal.
CREATE TABLE rag_client_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  client_id    uuid NOT NULL,
  token_hash   bytea NOT NULL CHECK (length(token_hash) = 32),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  CONSTRAINT rag_client_sessions_token_key UNIQUE (token_hash),
  CONSTRAINT rag_client_sessions_user_fk FOREIGN KEY (user_id, client_id) REFERENCES rag_client_users (id, client_id) ON DELETE CASCADE
);
CREATE INDEX rag_client_sessions_user_idx ON rag_client_sessions (user_id);

CREATE TABLE rag_client_user_links (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL,
  client_id  uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('invite', 'reset')),
  token_hash bytea NOT NULL CHECK (length(token_hash) = 32),
  created_by text NOT NULL CHECK (length(created_by) <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  CONSTRAINT rag_client_user_links_token_key UNIQUE (token_hash),
  CONSTRAINT rag_client_user_links_user_fk FOREIGN KEY (user_id, client_id) REFERENCES rag_client_users (id, client_id) ON DELETE CASCADE
);
CREATE INDEX rag_client_user_links_user_idx ON rag_client_user_links (user_id);

${policies('rag_client_users', ['SELECT', 'UPDATE'])}
${policies('rag_client_sessions', ['SELECT', 'INSERT', 'UPDATE'])}
${policies('rag_client_user_links', ['SELECT', 'UPDATE'])}

-- A signed-in client user lists its own client's websites; sign-in checks the client's status.
CREATE POLICY rag_websites_client_read ON rag_websites FOR SELECT USING (${CLIENT_OWN});
CREATE POLICY rag_clients_login_read ON rag_clients FOR SELECT USING (rag_current_scope() = 'login');

ALTER TABLE rag_audit_logs DROP CONSTRAINT rag_audit_logs_actor_type_check;
ALTER TABLE rag_audit_logs ADD CONSTRAINT rag_audit_logs_actor_type_check CHECK (actor_type IN (${ACTOR_TYPES_V1}, 'client_user'));
`

export const V2_CLIENT_LOGINS_DOWN = /* sql */ `
SELECT set_config('app.scope', 'platform', true);
DROP TABLE IF EXISTS rag_client_user_links;
DROP TABLE IF EXISTS rag_client_sessions;
DROP TABLE IF EXISTS rag_client_users;
DO $$ BEGIN
  IF to_regclass('rag_websites') IS NOT NULL THEN
    DROP POLICY IF EXISTS rag_websites_client_read ON rag_websites;
  END IF;
  IF to_regclass('rag_clients') IS NOT NULL THEN
    DROP POLICY IF EXISTS rag_clients_login_read ON rag_clients;
  END IF;
  IF to_regclass('rag_audit_logs') IS NOT NULL THEN
    ALTER TABLE rag_audit_logs DROP CONSTRAINT IF EXISTS rag_audit_logs_actor_type_check;
    -- The audit log is append-only, so rows written by client users stay; the older check then covers new rows only.
    IF EXISTS (SELECT 1 FROM rag_audit_logs WHERE actor_type = 'client_user') THEN
      ALTER TABLE rag_audit_logs ADD CONSTRAINT rag_audit_logs_actor_type_check CHECK (actor_type IN (${ACTOR_TYPES_V1})) NOT VALID;
    ELSE
      ALTER TABLE rag_audit_logs ADD CONSTRAINT rag_audit_logs_actor_type_check CHECK (actor_type IN (${ACTOR_TYPES_V1}));
    END IF;
  END IF;
END $$;
`
