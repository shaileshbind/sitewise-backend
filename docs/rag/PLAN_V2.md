# Plan v2: multi-client, multi-website AI Search

Status: **approved** (Nov 28, 2026, "continue your work"). Phase 3 is implemented; see PROGRESS.md. Where Phase 3 changed something below, it is marked **[Phase 3]**.

This builds on [PLAN.md](PLAN.md) (v1, phases 1–9 done) and describes only what changes. Everything not mentioned here stays as in v1:
- the three isolation layers,
- the SSRF-pinned fetcher,
- hybrid retrieval,
- the grounding and injection controls,
- the Payload CMS connector,
- the pg-boss jobs and the transactional outbox.

**Inputs:**
- the v2 master prompt (Nov 28, 2026),
- the Phase 1 analysis,
- your reply "continue", read as accepting the 10 recommended defaults (§1).

---

## 0. Facts, verified externals, assumptions

**Repository facts (observed Nov 28)**
- **Branch:** `feat/multi-website`, created from `feat/rag-platform` (53 commits, no remote). The folder `RAG_AI/` is empty and stays unused.
- **Baseline on this machine:**
  - backend `tsc` clean, backend unit tests **235/235 pass** (8 files), frontend `tsc` clean;
  - integration tests (Testcontainers) not run, because Docker Desktop is stopped;
  - PROGRESS.md records 361 backend and 9 browser tests passing on Nov 25.
- **Reach of the rename in §4.1:**
  - `rag_clients` appears in 17 backend source files and 7 test files;
  - 33 files import the clients repository or service;
  - 18 admin route handlers sit under `clients/[projectId]`;
  - 16 frontend files use `projectId`.
- **Local tools:** Node 26.12.1, npm 11.20.0, Docker 29.9.2 (daemon stopped).

**Verified externally (npm registry and the installed SDK's type definitions, Nov 28)**

| Item | Finding | Consequence |
| --- | --- | --- |
| `payload` 3.94.2 | engines `^22.23.5 \|\| ^24.22.3 \|\| >=26.13.1` | Stay on 3.93.0 (ADR-003) unless Node is upgraded |
| `crawlee` 3.18.2 | Keeps its own request queue and storage; its default HTTP client resolves DNS itself and doesn't pin the checked IP | Not adopted (ADR-034) |
| `playwright` 1.65.1 | Node ≥ 20 | Only for optional JS rendering (Phase 9) |
| `pg-boss` 12.40.0 | Minor release | Stay on 12.39.0 |
| `esbuild` 0.28.2 | MIT, no dependencies | Builds the widget and SDK (dev only) |
| `fflate` 0.8.3 | MIT, no dependencies | Zip export of a website's Markdown |
| `@google/genai` 3.6.1 | `EmbedContentResponse` declares `usageMetadata`. The per-embedding `tokenCount` and `billableCharacterCount` are marked "Agent Platform only" | Record provider-reported embedding tokens when present; otherwise a labelled estimate (A3) |

**Assumptions (to confirm in the named phase)**
- **A1 (Ph3):** no production data exists (demo and test clients only), so the rename migration needs no maintenance window.
- **A2 (Ph5):** client DNS providers accept TXT records on the site host or a parent domain.
- **A3 (Ph7):** whether the Gemini API fills `usageMetadata` for `embedContent`. Checked live before relying on it; until then embedding tokens are stored as estimates.
- **A4 (Ph6):** `fetch` streaming and CORS behave as specified in current Chrome, Safari and Firefox (checked in browser tests).
- **A5 (Ph6):** client sites with a strict CSP can add our origin to `script-src` and `connect-src`. This is documented and tested with a strict-CSP fixture page.

## 1. Decisions accepted Nov 28 ("continue")

| # | Decision | ADR |
| --- | --- | --- |
| 1 | Build v2 in `rag-ai-search` on `feat/multi-website` | 033 |
| 2 | Keep the v1 crawler; JS rendering with Playwright is the optional Phase 9 | 034 |
| 3 | Client and website records stay in SQL tables with row-level security; Payload only handles logins | 035 |
| 4 | Domain verification before the first crawl; admin override with a reason, audited | 036 |
| 5 | Browsers use a publishable site key or a short-lived access token | 037 |
| 6 | Chunk defaults stay 350/512/50 (ADR-019); per-website override | 038 |
| 7 | Streaming sends only checked answers (SSE with progress events) | 039 |
| 8 | Markdown versions in Postgres, last 10 per page | 040 |
| 9 | Dashboard keeps its plain CSS; charts are server-rendered SVG | 041 |
| 10 | Three editable placeholder plans | 042 |

These go into DECISIONS.md when Phase 3 starts. The design choices made below (§17) do too.

## 2. Vocabulary and identifiers

| Term | Meaning | Identifier |
| --- | --- | --- |
| Client | A company you serve. It owns websites and has a plan and a status | `client_id` uuid (`rag_clients`, new meaning) |
| Website | One site, which is one isolated search index (called "client" in v1) | `website_id` = the existing `project_id` uuid |
| Page | One document: a crawled page or a CMS record | `page_id` = `rag_documents.id` |
| Version | One Markdown revision of a page | (`page_id`, `version`) |
| Generation | One build of a page's chunks and vectors | (`page_id`, `generation`) |

`project_id` keeps its column name in SQL, because 17 tables, their RLS policies and their composite foreign keys use it. APIs and the dashboard call it `websiteId`. Sibling websites of one client are as isolated from each other as websites of different clients.

## 3. Architecture changes

```
Visitor ── ai-search.js widget ──(publishable site key or access token)──┐
Client backend ── secret key ──(mint token, search, usage)──────────────┤
Client CMS / WordPress / any stack ── signed page webhook ───────────────┤
Platform admin ── dashboard (frontend/, server-side BFF) ────────────────┤
                                                                         ▼
                      backend/  Next.js 16 + Payload 3.93 (admin logins only)
                      /api/v1/* client-facing · /api/admin/v1/* admins only · /widget/* static script
                                          │
             PostgreSQL + pgvector, row-level security on every tenant table
             plans ─< clients ─< websites ─< pages ─< Markdown versions
                                         websites ─< credentials, verifications, crawls, usage, logs
                                         pages ─< chunks (by generation) ─< vectors
                                          ▲
                      worker/ (pg-boss): crawls, page refreshes, domain checks, indexing with
                      generation swap, re-embedding, CMS sync, usage roll-ups, maintenance
```

| Module | Change |
| --- | --- |
| `rag/clients` | Now means companies. Create, plan, lifecycle: pending, active, inactive, suspended, delete, restore |
| `rag/websites` | v1's `rag/clients`, now under a client; checks the client's website limit |
| `rag/plans` | Plans and `effectiveLimits(client, plan)` |
| `rag/tenancy` | `ensureClientScope(db)` (§4.1). Credential resolution also checks the client's status and accepts access tokens |
| `rag/verification` | DNS TXT, file and meta-tag checks, override, weekly re-checks |
| `rag/markdown` | `rag-md/1` renderer, front matter, file names, zip export |
| `rag/indexing` | Index generations and the atomic per-page swap |
| `rag/retrieval` | `SearchProvider` interface; SQL reads only the live generation; SSE |
| `rag/sync` | Site webhooks, refresh outbox, single-page refresh |
| `rag/usage` | Roll-ups, prices, quota modes |
| `sdk/` (new package) | Browser SDK, server SDK, widget |

## 4. Data model

Every new table that holds `project_id` gets:
- the forced tenant policy;
- composite `(project_id, …)` foreign keys to its parent;
- a place in `PROJECT_TABLES_DELETE_ORDER`.

Client-level tables go in a new `CLIENT_TABLES_DELETE_ORDER`, deleted after all of that client's websites. Integration tests fail if a table is missing from either list (v1 rule).

### 4.1 Plans, clients, websites (Phase 3)

```sql
-- v1's per-client table already is the per-website table: rename it, keeping every row and reference.
ALTER TABLE rag_clients RENAME TO rag_websites;
-- + rename its constraints, indexes and policies from rag_clients_* to rag_websites_*

CREATE TABLE rag_plans (
  id                    smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code                  text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]{2,40}$'),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  monthly_searches      integer CHECK (monthly_searches >= 0),            -- NULL = unlimited
  monthly_tokens        bigint  CHECK (monthly_tokens >= 0),
  max_websites          integer CHECK (max_websites >= 1),
  max_pages_per_website integer CHECK (max_pages_per_website >= 1),
  min_recrawl_hours     integer NOT NULL DEFAULT 24 CHECK (min_recrawl_hours BETWEEN 1 AND 8760),
  allowed_chat_models   text[]  NOT NULL DEFAULT '{}',                      -- empty = platform default only
  over_quota            text    NOT NULL DEFAULT 'reject' CHECK (over_quota IN ('reject', 'throttle')),
  throttle_per_minute   smallint NOT NULL DEFAULT 2 CHECK (throttle_per_minute BETWEEN 1 AND 60),
  key_rpm_secret        integer NOT NULL DEFAULT 60,                        -- v1 constants become plan values
  key_rpm_browser       integer NOT NULL DEFAULT 20,
  soft_alert_pct        smallint NOT NULL DEFAULT 80 CHECK (soft_alert_pct BETWEEN 1 AND 100),
  archived_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rag_clients (                                                  -- companies
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id              uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  company_name           text CHECK (length(company_name) <= 200),
  contact_name           text CHECK (length(contact_name) <= 200),
  contact_email          text CHECK (length(contact_email) <= 320),
  contact_phone          text CHECK (length(contact_phone) <= 40),
  status                 text NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'active', 'inactive', 'suspended', 'pending_deletion')),
  status_reason          text CHECK (length(status_reason) <= 500),        -- required for 'suspended'
  plan_id                smallint NOT NULL REFERENCES rag_plans (id),
  -- Overrides of the plan; NULL = use the plan's value.
  monthly_searches       integer, monthly_tokens bigint, max_websites integer, max_pages_per_website integer,
  min_recrawl_hours      integer, allowed_chat_models text[],
  status_before_deletion text, deleted_at timestamptz, hard_delete_after timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_clients_deletion_state CHECK ((status = 'pending_deletion') = (deleted_at IS NOT NULL))
);

ALTER TABLE rag_websites
  ADD COLUMN client_id uuid REFERENCES rag_clients (client_id),             -- backfilled, then SET NOT NULL
  ADD COLUMN deleted_with_client boolean NOT NULL DEFAULT false;            -- restored together with the client

CREATE TABLE rag_client_usage_counters (                                    -- client-level monthly quota
  client_id       uuid NOT NULL REFERENCES rag_clients (client_id),
  period          date NOT NULL,
  searches        integer NOT NULL DEFAULT 0,
  tokens          bigint  NOT NULL DEFAULT 0,
  soft_alerted_at timestamptz,
  PRIMARY KEY (client_id, period)
);
```

**Backfill**
- Three placeholder plans: `starter`, `growth`, `enterprise` (Q3).
- One client per existing website: name and contacts copied, plan `starter`, status copied from the website.
- Each website gets its `client_id`, which is then made `NOT NULL`.
- Website contact columns stay as the site's technical contact, so no column is dropped and the down path is simple.

**Row-level security**
- `rag_current_client()` = `nullif(current_setting('app.client_id', true), '')::uuid`.
- `rag_clients`:
  - SELECT when `client_id = rag_current_client()`, or scope is `platform` or `auth`;
  - writes only in `platform` scope.
- `rag_client_usage_counters`: all operations when `client_id = rag_current_client()`, or in `platform` scope.
- `rag_plans` and `rag_model_prices` (§4.4): SELECT for all scopes, writes only in `platform` scope.
- `ensureClientScope(db: ProjectDb)` runs `SELECT set_config('app.client_id', client_id::text, true) FROM rag_websites WHERE project_id = $1` inside the project transaction.
  - The value comes from the verified website row, never from a request.
  - Only client-level repository functions call it. Without it, client-level rows are invisible (safe failure).
  - The website policy is unchanged.
- Client logins (optional Phase 11) would set `app.client_id` directly and add a website policy for it. Not part of this plan. **[Phase 11 built: ADR-066. Client scope sets `app.client_id` from the verified session; website data is still read per website, in project scope.]**

### 4.2 Markdown versions and index generations (Phase 4)

```sql
CREATE TABLE rag_document_versions (
  project_id   uuid    NOT NULL,
  document_id  bigint  NOT NULL,
  version      integer NOT NULL CHECK (version >= 1),
  format       text    NOT NULL DEFAULT 'rag-md/1',
  title        text CHECK (length(title) <= 1000),
  markdown     text NOT NULL CHECK (length(markdown) <= 1000000),
  content_hash bytea NOT NULL CHECK (length(content_hash) = 32),
  source_url   text NOT NULL CHECK (length(source_url) <= 2048),
  fetched_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, document_id, version),
  FOREIGN KEY (project_id, document_id) REFERENCES rag_documents (project_id, id) ON DELETE CASCADE
);

ALTER TABLE rag_documents
  ADD COLUMN current_version  integer NOT NULL DEFAULT 1,  -- what the page says now (= body)
  ADD COLUMN live_version     integer,                     -- the version search answers from
  ADD COLUMN live_generation  integer,                     -- the chunk generation search reads
  ADD COLUMN build_version    integer,                     -- the version being indexed
  ADD COLUMN build_generation integer;

ALTER TABLE rag_document_chunks ADD COLUMN generation integer NOT NULL DEFAULT 1;
-- unique (project_id, document_id, chunk_index) becomes (project_id, document_id, generation, chunk_index)
```

**Backfill**
- Every document gets version 1 from its current body.
- Indexed documents get `live_version = 1` and `live_generation = 1`.
- Existing chunks become generation 1.
- `rag_documents.body` stays and always equals the current version.

### 4.3 Verification and sync (Phase 5)

```sql
CREATE TABLE rag_domain_verifications (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id           uuid NOT NULL REFERENCES rag_websites (project_id),
  host                 text NOT NULL CHECK (length(host) <= 253),
  method               text NOT NULL CHECK (method IN ('dns_txt', 'http_file', 'meta_tag', 'admin_override')),
  token                text NOT NULL CHECK (token ~ '^[a-z2-7]{32}$'),         -- random, not a secret
  status               text NOT NULL CHECK (status IN ('pending', 'verified', 'failed', 'revoked')),
  covers_subdomains    boolean NOT NULL DEFAULT false,
  matched_record       text CHECK (length(matched_record) <= 300),             -- e.g. the TXT name that matched
  override_reason      text CHECK (length(override_reason) BETWEEN 10 AND 500),
  created_by           text NOT NULL,
  check_requested_at   timestamptz DEFAULT now(),                              -- outbox for "check now"
  verified_at          timestamptz, last_checked_at timestamptz,
  consecutive_failures smallint NOT NULL DEFAULT 0,
  last_error           text CHECK (length(last_error) <= 500),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rag_domain_verifications_project_id_key UNIQUE (project_id, id),
  CHECK ((method = 'admin_override') = (override_reason IS NOT NULL))
);

CREATE TABLE rag_page_refresh_requests (                                       -- webhook outbox; one row per URL
  project_id   uuid NOT NULL REFERENCES rag_websites (project_id),
  url          text NOT NULL CHECK (length(url) <= 2048),
  event        text NOT NULL CHECK (event IN ('page.created', 'page.updated', 'page.deleted')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, url)
);
```

The website webhook secret uses the v1 columns `rag_content_sources.webhook_secret_enc/kv` on the website's own source row (kind `website`). Replay protection reuses `rag_webhook_nonces`.

### 4.4 Integration and analytics (Phases 6–7)

```sql
-- Phase 6
ALTER TABLE rag_websites ADD COLUMN widget_config jsonb NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX rag_search_logs_request_key ON rag_search_logs (project_id, request_id);
CREATE TABLE rag_search_feedback (
  project_id       uuid NOT NULL,
  request_id       text NOT NULL,
  rating           smallint NOT NULL CHECK (rating IN (-1, 1)),
  comment_redacted text CHECK (length(comment_redacted) <= 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, request_id),
  FOREIGN KEY (project_id, request_id) REFERENCES rag_search_logs (project_id, request_id) ON DELETE CASCADE
);

-- Phase 7
ALTER TABLE rag_usage_events
  ADD COLUMN credential_id bigint,
  ADD COLUMN via text CHECK (via IN ('secret', 'publishable', 'token', 'playground', 'indexing')),
  ADD COLUMN estimated_input_tokens integer CHECK (estimated_input_tokens >= 0),
  ALTER COLUMN input_tokens DROP NOT NULL,                  -- NULL = the provider didn't report it
  ALTER COLUMN output_tokens DROP NOT NULL;
-- v1 embedding rows hold estimates: move them to estimated_input_tokens (the down path moves them back).

CREATE TABLE rag_usage_daily (
  project_id uuid NOT NULL, client_id uuid NOT NULL, day date NOT NULL,
  kind text NOT NULL, provider text NOT NULL, model text NOT NULL,
  credential_id bigint NOT NULL DEFAULT 0, via text NOT NULL,
  requests integer NOT NULL, input_tokens bigint NOT NULL, output_tokens bigint NOT NULL,
  estimated_input_tokens bigint NOT NULL, unreported_requests integer NOT NULL, cost_micros bigint NOT NULL,
  PRIMARY KEY (project_id, day, kind, provider, model, credential_id, via)
);

CREATE TABLE rag_search_daily (
  project_id uuid NOT NULL, client_id uuid NOT NULL, day date NOT NULL,
  credential_id bigint NOT NULL DEFAULT 0, channel text NOT NULL,
  answered integer NOT NULL DEFAULT 0, no_answer integer NOT NULL DEFAULT 0, errors integer NOT NULL DEFAULT 0,
  feedback_up integer NOT NULL DEFAULT 0, feedback_down integer NOT NULL DEFAULT 0,
  latency_p50_ms integer, latency_p95_ms integer,
  PRIMARY KEY (project_id, day, credential_id, channel)
);

CREATE TABLE rag_model_prices (                                           -- replaces the env prices (kept as fallback)
  provider          text NOT NULL,
  model             text NOT NULL,
  effective_from    date NOT NULL,
  input_usd_per_1m  numeric(12, 6) NOT NULL CHECK (input_usd_per_1m >= 0),
  output_usd_per_1m numeric(12, 6) NOT NULL CHECK (output_usd_per_1m >= 0),
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model, effective_from)
);
```

## 5. Migrations and rollback

| Migration | Phase | Up | Down |
| --- | --- | --- | --- |
| `rag_v2_clients` | 3 | Rename; plans, clients, counters; backfill; policies | Drop the new objects, rename back. Guarded by `to_regclass('rag_websites')`, so it is safe to run twice |
| `rag_v2_markdown` | 4 | Versions table, generation columns, backfill, unique-key swap | Drop the columns and table, restore the v1 unique key |
| `rag_v2_sync` | 5 | Verifications (override rows for existing websites), refresh outbox | Drop both |
| `rag_v2_integration` | 6 | `widget_config`, request-ID index, feedback | Drop them |
| `rag_v2_analytics` | 7 | Usage columns (estimates moved), roll-ups, prices | Move estimates back, restore `NOT NULL` with zeros, drop the tables |

**Same rules as v1:**
- Payload migrations wrap the SQL in `rag/db/schema/*`, and tests apply the identical SQL.
- `push: false`; no Payload table is touched.
- `migrate → migrate:down → migrate` leaves the schema byte-identical (`pg_dump --schema-only`).
- Every migration runs against a database holding v1 data, not only an empty one.

The rename and the code that uses the new names ship in one commit, and web and worker restart together.

## 6. Tenancy, statuses and authentication

**What each status allows**

| State | Search API, token minting | Crawling and indexing | Admin playground |
| --- | --- | --- | --- |
| Client `active` and website `active` | allowed | allowed, once the domain is verified | allowed |
| Client `pending` (new clients start here) | refused | allowed, once verified (so the index is ready at launch) | allowed |
| Client `inactive` or `suspended`, or website `inactive` | refused | paused | allowed |
| Client or website `pending_deletion` | refused | cancelled | refused |

- Callers always see the same refusal (`client_inactive`); the audit log keeps the real reason.
- Suspending needs a reason.
- Soft-deleting a client soft-deletes its live websites with the same grace period (`deleted_with_client`); restoring the client restores exactly those.

**Credential resolution** accepts three forms:
- `rag_sk_…` (secret key) and `rag_pk_…` (publishable key): v1 format, unchanged.
- `rag_at_…` (access token): new.

The auth-scope lookup joins credential → website → client and checks both statuses.

### 6.1 Access tokens

- **Mint:** `POST /api/v1/auth/token` with a secret key.
  - Body: `{ ttlSeconds?: 60–3600 (default 600), origin?: "https://…", subject?: string ≤ 200 }`.
  - Response: `{ accessToken, tokenType: "Bearer", expiresAt }`.
- **Format:** `rag_at_<base64url(payload)>.<base64url(HMAC-SHA-256(K, "rag_at_" + payload64))>`.
  - `K` = HKDF-SHA-256(`RAG_MASTER_SECRET`, info `rag-access-token-v1`).
  - There is no header and no algorithm field, so nothing can be downgraded.
- **Payload:** `{ v: 1, wid, cid, kid, scp: ["search:read"], iat, exp, jti, org?, sub? }`. `sub` is an HMAC of the caller's subject; raw end-user IDs are never stored.
- **Verify**, in this order:
  1. Strict pattern.
  2. Constant-time signature check.
  3. Parse, then zod.
  4. `exp`, allowing 60 s of clock skew.
  5. Database check: the parent key is not revoked or expired, and the website and client are active.
  6. Origin: if `org` is set, the request `Origin` must equal it. CORS still needs the origin in the website's allow-list.
- **Revocation:** revoke the parent secret key, or deactivate the website or client. It takes effect at the next request. Rotating `RAG_MASTER_SECRET` voids every token.
- **Limits:**
  - Minting: 120 per minute per key.
  - Token searches use the parent key's browser bucket (`key_rpm_browser`), plus per-IP limits, plus 10 per minute per `sub` when present.
- **Logging:** the token itself is never logged; its `jti` is.

## 7. Markdown format `rag-md/1`

- **One renderer** for the crawler's DOM walk and the CMS rich-text flattener (Lexical, Slate, HTML).
- **Rules:**
  - Headings `#`…`######`, with blocks separated by one blank line.
  - Lists `-` / `1.`, nested lists indented two spaces.
  - GFM tables with a header row and `| --- |` separator, pipes escaped, at most 300 rows.
  - Fenced code, with the fence longer than any backtick run inside.
  - Blockquotes `>`.
  - Links `[text](https://…)`, absolute http(s) only.
  - Images, emphasis and scripts dropped.
  - Paragraph text that starts with `#`, `-`, `>` or `1.` is escaped.
  - NFC normalised, `\n` line endings, one trailing newline.
- **Determinism:** the same input always gives the same bytes (golden-file tests).
- **Hash and versions:** content hash = SHA-256 of `title + "\n" + markdown` (as v1). A new version is written only when the hash changes.
- **Front matter** is added on export only; it is never stored or hashed, so timestamps can't create versions:

  ```yaml
  ---
  client_id: "6b0c…"
  website_id: "1f2e…"
  page_id: "123"
  url: "https://example.com/about"
  title: "About Us"
  language: "en"
  version: 3
  content_hash: "sha256:9f86…"
  format: "rag-md/1"
  last_crawled_at: "2026-11-28T10:00:00Z"
  source: "website"
  ---
  ```

  Values are JSON strings (valid YAML 1.2), so a title with colons or quotes can't break it.
- **What the model sees:** chunks are built from the Markdown with link targets removed (`[text](url)` → `text`) and escapes undone. URLs never enter prompts, and the v1 sanitiser still strips them from answers.
- **File names** come from the canonical URL path:
  - `/` → `index.md`, `/about/` → `about.md`, `/blog/a-b` → `blog/a-b.md`.
  - A query string adds a `__q-<8 hex>` suffix.
  - Characters outside `[A-Za-z0-9._-]` are replaced, Windows reserved names are prefixed, and collisions get `--<page_id>`.
  - Zip entries never contain `..` or absolute paths.
- **Retention:**
  - The last 10 versions per page are kept (website setting, 1–50); the live and current versions always stay.
  - Pruned hourly by `maint.prune`.
- **Storage:** Postgres (TOAST-compressed).
- **A renderer change** (a future `rag-md/2`) makes new versions on the next crawl; history is not rewritten.
- **Dependency:** zip export uses `fflate`.
- **[Phase 6]** Differences from the plan, recorded in ADR-047/049/051/058:
  - The widget's token route is called with `POST`.
  - The SDK files are served next to the widget (`/widget/<version>/sdk/`) rather than published to npm (Q2).
  - The widget exposes `window.AISearch.open/close/ask`.
  - Search `usage` reports the answer model's tokens.
  - Feedback rows cascade with their search log.
  - The widget's labels come in en/fr/de/es.
- **[Phase 5]** Differences from the plan, recorded in ADR-056/057:
  - Verification names use the product name "Sitewise" (`sitewise-site-verification`, `/.well-known/sitewise-verification.txt`).
  - "Every subdomain" is its own `*.<site>` record, which only DNS can prove.
  - A file or meta tag also covers the host's `www.`/bare twin.
  - `maint.verify-domains` runs hourly and also checks new pending records for a week.
  - A page refresh counts as seen by an unfinished crawl.
  - The webhook secret is created explicitly from the dashboard.
  - Crawl rules have their own endpoint, and general settings keep them (this fixes a Phase 4 defect).
  - Subdomain pages are checked against their own robots.txt.
- **[Phase 4]** The stored text has no trailing newline (exports add one). Versions are written by database triggers rather than application code (ADR-046), and generation numbers never repeat (ADR-045).

## 8. Index generations: a page stays searchable while it re-indexes

```
crawl sees new content    → version N+1 stored; status 'pending'; the live generation keeps serving
doc.index                 → build_generation = max + 1 for version N+1; chunks written; vectors reused by
                            content hash; the rest embedded batch by batch (resumable, as v1)
all vectors present       → ONE transaction: live_* = build_*, status 'indexed', chunks of other generations deleted
newer content mid-build   → the build is dropped at its next run and restarted for the newest version
                            (unchanged chunks reuse their vectors, so little is paid twice)
build fails permanently   → status 'failed'; the previous generation keeps serving; Pages tab marks it stale
page gone or noindex      → tombstoned at once (out of search), as in v1
```

- **Retrieval change:** the final join in `hybridSql` becomes:

  ```sql
  JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id
   AND c.generation = d.live_generation AND d.status IN ('indexed', 'pending', 'failed')
  ```

  The two candidate scans don't change, so the HNSW, project and GIN behaviour measured in v1 holds. Plans are re-checked with `EXPLAIN` in Phase 4.
- **During a build** some candidates belong to the build generation and are dropped at the join. This is measured in Phase 4; the fallback is a `live` flag on vector rows.
- **Simpler indexing code:** vector carry-over (`vectorsOfDocument`) is no longer needed, because the live generation's chunks stay in place and `reuseVectorsByHash` finds their vectors.
- **`SearchProvider` interface** (`retrieval/provider.ts`): `search(db, { queryVector, queryText, candidates, limit })` and `deleteDocument(db, documentId)`. `PgHybridSearchProvider` wraps today's SQL. A RushDB provider would be evaluated in optional Phase 12. **[Phase 12: evaluated, not adopted (ADR-067, RUSHDB_EVALUATION.md)]**
- **Removing a page from search now:**
  - an exclusion rule (exact URL or path prefix, `indexing_config.excludePatterns`, at most 100) plus deletion of the page's rows;
  - crawls and webhooks skip excluded URLs;
  - removing the rule brings the page back on the next crawl.

## 9. Domain verification

| Method | What the site owner does | Covers |
| --- | --- | --- |
| DNS TXT | TXT record `rag-site-verification=<token>` on the site host or any parent domain | That domain and its subdomains |
| HTML file | `https://<host>/.well-known/rag-site-verification.txt` containing the token | That host |
| Meta tag | `<meta name="rag-site-verification" content="<token>">` on the website's start page | That host |
| Admin override | A platform admin records a reason (10–500 characters) | The website's configured scope (audited) |

- **DNS lookups:** `node:dns` with a 5 s timeout. They walk from the host up to its last two labels. No public-suffix list is needed: the token is random per verification, so it can't appear on a shared parent such as `co.uk`.
- **File and meta checks:** through the v1 SSRF-pinned fetcher, limited to that host, with no cross-host redirects.
- **What needs a verified record:** crawls, page refreshes and scheduled recrawls. The record must cover the website host and every allowed subdomain; `include_subdomains` needs a DNS record or an override.
- **Re-checks:** weekly (not overrides). Two failures in a row:
  - set the record to `failed` and pause crawling (search keeps working);
  - add an audit entry and a dashboard badge.
- **Existing websites** get an override record: "Created before ownership verification existed (v1)".
- **A new website's first crawl** starts by itself when its first verification succeeds.

## 10. Sync

**Site webhooks:** `POST /api/v1/webhooks/sites/:sourceId`, where `sourceId` is the public ID of the website's content source.
- **Signing** is the same as the v1 CMS webhook:
  - `X-Rag-Timestamp`;
  - `X-Rag-Signature: v1=<hex HMAC-SHA-256(secret, timestamp + "." + body)>`;
  - ±300 s window, each signature accepted once.
- **Body:** `{ "event": "page.created" | "page.updated" | "page.deleted", "url": "https://…", "nonce": "…" }`, or `{ "events": [ … up to 50 ] }`. 8 KB cap.
- **Checks:** the URL is canonicalised, inside the verified host scope and not excluded.
- **Effect:** an accepted event upserts `rag_page_refresh_requests`, so repeats for one URL coalesce, and returns 202. Nothing in the body is ever stored as content.

**The `page.refresh` task** handles one URL, outside crawl jobs (a full crawl can run at the same time):
- robots.txt, cached for 10 minutes per site;
- the politeness limiter shared with crawls;
- a conditional fetch;
- then the same extract → Markdown → upsert path as the crawler.

`page.deleted` is checked, not trusted: 404, 410 or noindex tombstones the page at once, and a 200 is treated as an update. New URLs count against the website's page limit.

**Webhook limits:**
- per IP before the signature check;
- per source after it (120 per minute);
- at most 1,000 queued URLs per website;
- a per-client daily share of the indexing embedding budget (`AI_INDEX_CLIENT_RPD`, default half of `AI_EMBED_RPD`, as ADR-030 does for queries), so one client's flood can't stall others.

**Reference senders:**
- a Node helper in the server SDK (Next.js, Payload, any Node backend);
- a WordPress PHP snippet (mu-plugin hooking publish, update and trash);
- a cURL + OpenSSL example.

**Schedules:** presets of 6 h, 12 h, 24 h and 7 days, or custom hours. Never below the plan's `min_recrawl_hours`; 0 turns scheduling off. The dashboard shows the next run.

**Crawl rules** (in `indexing_config`):
- `sitemapUrls`: at most 10, in scope;
- `allowedSubdomains`: exact hosts, each covered by verification;
- `excludePatterns`.

## 11. Client-facing API v1 (Surface B)

All endpoints:
- use the uniform errors, `X-Request-Id`, body caps and per-IP limits;
- send CORS headers only to allowed origins, and only for publishable keys and access tokens;
- add `Access-Control-Expose-Headers: x-request-id, retry-after`.

| Method and path | Credential | Purpose |
| --- | --- | --- |
| `POST /api/v1/auth/token` | secret key | Mint an access token (§6.1) |
| `GET /api/v1/config` | publishable key, token | Public widget settings |
| `POST /api/v1/search` | any | Answer and sources; `"stream": true` for SSE |
| `POST /api/v1/feedback` | any | Rate an answer |
| `GET /api/v1/usage` | secret key | This website's month: searches, tokens, quota left |
| `POST /api/v1/webhooks/sites/:sourceId` | signature | A page changed (§10) |
| `POST /api/v1/webhooks/payload/:sourceId` | signature | v1 CMS webhook, unchanged |

Search response (replaces the v1 shape; no external callers exist yet):

```json
{
  "requestId": "req_…",
  "answer": "Returns are free within 30 days [c1].",
  "insufficientContext": false,
  "sources": [
    { "id": "c1", "pageId": "123", "title": "Returns", "url": "https://shop.example/returns", "snippet": "…", "similarity": 0.82 }
  ],
  "usage": { "inputTokens": 1210, "outputTokens": 64, "estimated": false }
}
```

`insufficientContext: true` comes with the fixed "not enough information" answer and an empty `sources`.

SSE (`"stream": true`); every event's data is JSON:

```
event: status   {"stage":"retrieving"}
event: status   {"stage":"generating"}
event: answer   {"delta":"Returns are free within 30 days "}        ← pieces of the already-checked answer
event: sources  {"sources":[…]}
event: done     {"requestId":"…","insufficientContext":false,"usage":{…}}
event: error    {"error":{"code":"…","message":"…","requestId":"…"}}
```

- Authentication, rate-limit and quota errors return normal JSON before the stream opens.
- A heartbeat comment goes out every 15 s, with `X-Accel-Buffering: no`, and the stream closes after 60 s.
- Nothing reaches the stream before the v1 checks pass, so the first word isn't faster; the progress events are the gain.

**Widget config** (`GET /api/v1/config`):

```
{ website: { name },
  widget: { assistantName, welcomeMessage, placeholder, suggestedQuestions (≤ 6), language,
            theme: light | dark | auto, primaryColor: #RRGGBB, logoUrl: https only | null,
            position: bottom-right | bottom-left | inline, showSources, feedback, poweredBy },
  limits: { maxQueryChars }, streaming }
```

It's stored in `rag_websites.widget_config` under a strict zod schema, and every text is rendered as text.

**Feedback:** `{ requestId, rating: "up" | "down", comment?: ≤ 500 }`.
- The request must belong to this website and be at most 7 days old.
- The comment is redacted like queries.
- One rating per request; the last one wins.
- Returns 204.

## 12. Widget and SDK

The new package `sdk/` is TypeScript with no runtime dependencies, built with esbuild. It has three parts:
- **Browser SDK:** `new AISearch({ siteKey })` or `new AISearch({ getToken })`, with `search()`, `searchStream()`, `feedback()` and `config()`. It throws if given a `rag_sk_…` key.
- **Server SDK** (Node ≥ 18): `new AISearchServer({ secretKey })`, with `createAccessToken()`, `search()`, `usage()` and `notifyPageChanged({ event, url })`, which signs site webhooks.
- **Widget:** `ai-search.js`, bundled from the browser SDK. Size budget 25 KB gzipped, checked in CI.

```html
<!-- Mode A: publishable site key (any site, no backend needed) -->
<script src="https://<platform>/widget/v1/ai-search.js" data-site-key="rag_pk_…" async></script>

<!-- Mode B: short-lived tokens from the client's own backend -->
<script src="https://<platform>/widget/v1/ai-search.js" data-token-url="/api/ai-search-token" async></script>

<!-- Options: data-mode="inline" data-target="#search" data-language="en" -->
```

**Rendering and security**
- Shadow DOM, so page CSS can't leak in or out.
- Answers are inserted as text.
- `[cN]` markers become numbered links, only to `sources[].url`, only with an http(s) scheme, with `rel="noopener noreferrer nofollow"`.
- No cookies, no localStorage, no third-party requests. Tokens live in memory only.

**UX**
- A floating button or an inline box, with a welcome message and suggested questions.
- Streaming text, plus sources with snippets.
- Copy button and thumbs up/down.
- Keyboard and screen-reader support, a full-screen sheet on phones, and light, dark or auto theme.
- In token mode the widget refreshes its token 60 s before expiry, calling `data-token-url` with `credentials: 'same-origin'`.

**Serving**
- The backend serves the widget from `public/widget/<version>/` with `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`. It is a script, not data.
- `/widget/1.0.0/…` is immutable and published with SRI hashes; `/widget/v1/…` is a 5-minute alias to the newest 1.x.
- `PRODUCTION_CHECKLIST` adds `/widget/*` to the public paths.

**CSP:** sites need our origin in `script-src` and `connect-src`. Styles use constructable stylesheets where the browser supports them.

**Integration guides** (`docs/integration/`): Next.js (token route + `<Script>`), React (small wrapper), plain HTML, WordPress (script snippet + webhook snippet), REST/cURL, webhooks, and choosing between a site key and tokens.

## 13. Plans, quotas, usage and analytics

**Limits**
- Effective limit = client override, else plan value, else unlimited.
- Pages are also capped by `CRAWLER_MAX_PAGES`; raise it on the server for plans above its value (default 500).

**Where limits are checked**
- Website creation: the client row is locked, then websites are counted.
- Crawl start: page limit.
- Settings save: minimum recrawl interval and allowed models. A model later removed from a plan falls back to the default, with a warning.
- Search: client month and website month (v1).

**Over quota**
- `reject`: 429 `quota_exceeded`.
- `throttle`: the client is served at `throttle_per_minute`, then `quota_exceeded`.
- A soft alert fires once a month at `soft_alert_pct` (audit entry and dashboard badge).

**Usage records**
- Each event records the credential and the channel (`via`).
- Provider-reported tokens go in `input_tokens` and `output_tokens`. When the provider doesn't report them, `estimated_input_tokens` holds our estimate.
- Quotas use the reported count, else the estimate. The dashboard marks estimates with "≈"; nothing is presented as reported when it wasn't.

**Roll-ups**
- An hourly job recomputes today and yesterday (UTC) into `rag_usage_daily` and `rag_search_daily`, so charts outlive the 30-day query-log retention.
- Cost uses the price row in force on that day; the v1 env prices are the fallback.

**Analytics**, per platform, client, website and key:
- searches by outcome, tokens in and out, estimated cost, latency p50/p95, feedback;
- top and unanswered questions (redacted, within log retention);
- index health: pages by status, stale and failed pages with reasons, last and next crawl, verification state.

**[Phase 7]** Differences from the plan, recorded in ADR-050/059/060/061:
- Roll-up rows written before the migration have the channel `unknown` ("before tracking").
- A search day is rebuilt only while its logs cover it fully, so days past retention keep their figures. Late feedback (after a day) isn't counted.
- Latency across websites, keys or days is a search-weighted average of daily percentiles.
- Added `POST /analytics/refresh` (once a minute), websites with problems on the overview, and index health on the website's Analytics tab.
- `?days=` or `?from=&to=` ranges, at most 400 days; questions use the same range, capped at log retention, without the playground.
- Model prices are edited as a whole list (`PUT`); saving re-prices stored days from the earliest change. Costs are stored in micro-dollars.

## 14. Admin API (Surface A)

- **Clients:**
  - `GET/POST /clients`, `GET/PATCH /clients/:clientId`;
  - `POST /clients/:clientId/{activate,deactivate,suspend,delete,restore}`; **[Phase 3]** activate, deactivate and suspend became one `POST /clients/:clientId/status` with `{ status, reason? }`;
  - `GET /clients/:clientId/analytics`.
- **Websites:**
  - `GET /websites?clientId&status&verification&q` and `POST /clients/:clientId/websites`;
  - everything under v1's `/clients/:projectId/*` moves to `/websites/:websiteId/*` with the same handlers.
- **New, per website:** `/websites/:id/verification` (GET; POST check; POST override), `/widget` (GET/PUT), `/webhook` (GET; POST rotate), `/markdown.zip`, `/analytics`, `/questions`, `/health`, `/exclusions`.
- **Pages:** `GET /documents/:id/markdown?version=` and `GET /documents/:id/versions`.
- **Platform:** `GET/POST/PATCH /plans`, `GET/PUT /settings/model-prices`, `GET /analytics/overview`.

## 15. Dashboard

- **Overview:** totals, 30-day charts (searches, tokens, cost), clients by status, websites with problems.
- **Clients:**
  - list with status, plan, websites and month usage;
  - client page: details, plan and overrides, limits against usage, websites, lifecycle (suspend needs a reason).
- **Website** tabs (also reached from the client):
  - Overview
  - Verification
  - Crawler: schedule, sitemaps, subdomains, exclusions
  - CMS
  - Pages: versions, live/stale, Markdown view, downloads
  - Integration: keys, origins, token settings, widget settings, embed snippet, webhook URL and secret
  - Playground
  - Analytics
  - Settings
- **Plans**, **Settings** (model prices) and **Audit**, as in v1.
- **Charts:** server-rendered SVG with a table fallback for screen readers; no chart library.

## 16. Jobs

| Queue or schedule | Change |
| --- | --- |
| `page.refresh` | New: one URL from a webhook (grouped per website) |
| `domain.verify` | New: one check (from the "check now" outbox, or due for re-check) |
| `doc.index` | Generations and the atomic swap |
| Dispatcher | Also claims refresh requests and verification checks |
| `maint.reverify-domains` (daily) | New: queues checks that are due (weekly per record) |
| `maint.usage-rollup` (hourly) | New |
| `maint.prune` | Also prunes Markdown versions over the limit and old refresh rows |
| `maint.schedule-recrawls` | Also checks verification and client status |
| `maint.hard-delete` | Also purges a client after its websites |

## 17. Design decisions (become ADRs on approval)

| ADR | Decision | Main alternative rejected |
| --- | --- | --- |
| 043 | Rename `rag_clients` → `rag_websites` and add a new `rag_clients` above it; `project_id` stays the tenant key | A `website_id` beside `project_id` in every table |
| 044 | `app.client_id` comes only from the website row (`ensureClientScope`) | A client ID carried in from requests |
| 045 | Index generations with an atomic per-page swap | v1 delete-and-rebuild (the page drops out of search) |
| 046 | `rag-md/1` is the one stored text; front matter only on export | Stored front matter (timestamps would churn versions) |
| 047 | HMAC access tokens without a JWT library | JWT (algorithm confusion, extra dependency) |
| 048 | Site webhooks reuse the CMS signing scheme and never trust the body | Accepting page content in webhooks |
| 049 | SSE carries only checked text | Raw token streaming |
| 050 | Daily roll-ups for analytics | Reading raw logs (gone after retention) |
| 051 | One `sdk/` package for browser SDK, server SDK and widget | A separate widget codebase |
| 052 | Exclusion rules for "remove from search now" | A per-page hide flag (undone by the next crawl) |
| 053 **[Phase 3]** | Plans and limits: override ?? plan; checked at creation (client row locked), crawl, save, search; reject or throttle | Copying plan limits onto each client (stale after a plan edit) |

## 18. Threat model additions (v1 T1–T15 still apply)

| # | Threat | Mitigation | Test |
| --- | --- | --- | --- |
| T16 | Indexing a site you don't own | Verification before crawling; random tokens; weekly re-check; audited overrides | Verification suite; crawl refused when unverified |
| T17 | Stolen or replayed access token | 10-minute default lifetime, origin binding, parent-key revocation at the next request, strict parsing, never logged | Tampered, expired, skewed, wrong origin, revoked parent |
| T18 | Token minting with a leaked secret key | Minting limit, audit, rotation | Rate-limit test |
| T19 | XSS or supply-chain attack through the widget | Text-only rendering, checked links, Shadow DOM, no dependencies, immutable versions with SRI | Hostile answers and titles in browser tests |
| T20 | Publishable key replayed at scale | v1 limits, plan quotas, throttle mode, per-client AI shares | Load and quota tests |
| T21 | Webhooks used to reach outside the site or amplify crawling | Scope check, coalescing, per-source limits, politeness shared with crawls, body never trusted | Webhook suite |
| T22 | One client's webhooks using up the indexing budget | Per-client daily indexing share | Fairness test |
| T23 | Markdown export leaking another website, or zip-slip | Admin only, one website per transaction under RLS, sanitised entry names | Export isolation and path tests |
| T24 | Stale content served after a change | Old generation serves only until the new one is ready (a requirement); exclusion rules for urgent removal; tombstones for removed pages | Generation tests |
| T25 | Feedback spam or personal data in comments | Request must exist on this website and be ≤ 7 days old; caps; redaction; retention | Feedback tests |
| T26 | Held-open SSE connections | 60 s limit; per-key and per-IP request limits bound how many can be open | SSE tests |
| T27 | Sibling websites of one client seeing each other's content | The website is the tenant boundary; client scope opens only client-level rows | Isolation suite, 2 clients × 2 websites |

**[Phase 8]** Reviewed against the code: see [SECURITY_REVIEW.md](SECURITY_REVIEW.md) (23 fixes, 11 accepted items). Changes to the mitigations above: T16 checks meta tags only on the host's root page; T18 logs mints (with their `jti`) rather than auditing each; T20 shares are per client company (ADR-062); T21 the refresh outbox holds URLs until done (ADR-063).

**[Phase 9 and 10]** Two more, for JavaScript rendering (ADR-064) and follow-up questions (ADR-065):

| # | Threat | Mitigation | Test |
| --- | --- | --- | --- |
| T28 | A rendered page's scripts reaching internal addresses, or exhausting the worker | Every browser request goes through the safe fetcher or is refused; the browser resolves no names and its own connections go to a dead proxy; Chromium sandbox; per-page time, request and byte limits; fresh context per page; a few pages at once per worker | `render.test`: private IPs, DNS rebinding, localhost, metadata address, POST, WebSocket, frames, images, pop-ups, disallowed paths, navigation away; checked against versions with each protection removed |
| T30 | A client user reaching another client's data; password guessing; stolen sessions or links; a member managing the team | Client scope from the verified session only, website data only in that website's project scope after an ownership check; per-login lockout, per-IP failure limit, scrypt; session and link tokens stored as HMACs, short-lived, revoked on disable, password change and suspension; links in the URL fragment; owner checks in the service and the route | `clientLogins.test` (routes and row-level security for every scope), `password.test`, `portal.spec` (browser) |
| T29 | A forged, replayed or foreign conversation; instructions smuggled in through the history | Sealed token bound to the website, with expiry; the history is a delimited block that is not a source, one line per message, look-alike tags removed; the rewrite's output is only a search query | `conversation.test`, `search.test` (follow-ups, foreign and expired tokens, rewrite fallback) |

## 19. Dependencies

| Package | Where | Purpose | Licence |
| --- | --- | --- | --- |
| `esbuild` 0.28.2 | `sdk/` (dev) | Bundle widget and SDK | MIT, no dependencies |
| `fflate` 0.8.3 | `backend` | Zip export | MIT, no dependencies |
| `typescript` 5.7.3, `vitest` 4.1.12, `@playwright/test` 1.65.0 | `sdk/` (dev) | Same versions as the existing packages | Already in use |

Nothing else. **[Phase 9]** `playwright-core` 1.65.0 (Apache-2.0, no dependencies) in `backend`, loaded only by the worker for JavaScript rendering (ADR-064). The same version as the test packages, so they share the installed Chromium.

## 20. File and folder changes

```
backend/src/rag/
  clients/                companies (new meaning)
  websites/               v1 clients/service.ts, moved
  plans/  verification/  markdown/  sync/  usage/          (new)
  credentials/accessToken.ts   retrieval/provider.ts   http/sse.ts   (new)
  db/schema/              + v2Clients, v2Markdown, v2Sync, v2Integration, v2Analytics
  db/repositories/        clients.ts → websites.ts; new: clients, plans, versions, verifications,
                          refresh, feedback, usageDaily, prices
backend/src/app/api/admin/v1/   clients/* (companies), websites/* (moved), plans, settings, analytics
backend/src/app/api/v1/         auth/token, config, feedback, usage, webhooks/sites/[sourceId]
backend/public/widget/          built widget versions
sdk/                            new package: src/{browser,server,widget}, e2e/, fixtures/
frontend/src/app/(dashboard)/   clients/[clientId]/…, websites/[websiteId]/…, plans, settings
docs/integration/               new guides
docs/rag/                       PLAN_V2 (this), DECISIONS (+033…052), PROGRESS, RUNBOOK, PRIVACY, PRODUCTION_CHECKLIST
```

## 21. Tests

Every phase keeps the whole v1 suite green and adds:
- **Phase 3:**
  - migration up/down/up with v1 data present;
  - backfill gives one client per website;
  - isolation with 2 clients × 2 websites for every repository function, endpoint and job;
  - client-level RLS shows zero rows without `app.client_id`;
  - a race on the website limit, plan limits, and the status table in §6.
- **Phase 4:**
  - Markdown golden files (tables, nested lists, code, links, escapes, CJK) and determinism;
  - front matter parses as YAML;
  - file names (reserved names, collisions, Unicode) and zip safety;
  - a page answers from its old version until the swap, then from the new one;
  - crash mid-build, newer version mid-build, failed build keeps the old version;
  - unchanged chunks cost zero provider calls;
  - `EXPLAIN` plans.
- **Phase 5:**
  - DNS (stub resolver), file and meta-tag checks (fixture server through the real fetcher), parent-domain walk, override audit, a failed re-check pauses crawling;
  - webhook signature, replay, scope, exclusion, coalescing and batches;
  - body content ignored, a refresh during a running crawl, `page.deleted` answered by a 200.
- **Phase 6:**
  - token mint and verify: tampered, expired, skew, scopes, origin, revoked parent, inactive client;
  - config, search response shape;
  - SSE: event order, errors before and after the stream opens, heartbeat, time limit;
  - feedback ownership and window;
  - widget browser tests: site key, token refresh, wrong origin, hostile content shown as text, keyboard, phone size, strict CSP;
  - bundle size and secret scan.
- **Phase 7:** roll-ups equal raw events; prices by effective date; reported vs estimated tokens; quota reject and throttle; analytics per client, website and key.
- **Phase 8:**
  - end to end: create client → website → override verification → crawl the fixture site → widget answers → analytics shows the usage;
  - load test on the token and SSE paths;
  - security review.

## 22. Phases

| Phase | Scope | Done when |
| --- | --- | --- |
| 3. Clients → websites | §4.1, §6 statuses, §13 limits, admin API, dashboard restructure, demo seed (one client with 2 websites, one with 1) | Up/down/up identical; existing tests and the new isolation suite pass |
| 4. Markdown + generations | §4.2, §7, §8, Pages tab, downloads, exclusions | A page stays searchable through re-indexing; golden Markdown files stable |
| 5. Verification + sync | §4.3, §9, §10 | Unverified sites can't be crawled; webhook suite passes |
| 6. Client integration | §6.1, §4.4 (Phase 6 part), §11, §12, Integration tab, guides | Widget works in both modes in browser tests; no secret in any bundle |
| 7. Usage + analytics | §4.4 (Phase 7 part), §13, charts | Roll-ups reconcile; quota modes tested |
| 8. Hardening | Security review, load test, end-to-end, docs, deployment plan | Production checklist signed off |
| 9–12 (optional) | JS rendering · conversations · client logins · RushDB evaluation | Each approved separately. **[Phase 9 built: ADR-064. Phase 10 built: ADR-065. Phase 11 built: ADR-066. Phase 12 evaluated: ADR-067, search stays on Postgres]** |

Each phase ends as in v1: changed files, decisions, real test results and open issues, then a stop for your approval.

## 23. Risks (additions to PLAN.md §18)

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| The rename misses a `rag_clients` reference | M | H | **[Phase 3]** `rag_clients` is now a real table used by joins, so a grep gate makes no sense; instead the full suite, typed repositories, and a migration test that compares the whole catalogue before and after |
| Free-tier Gemini (≈ 20 answers a day) blocks real use | H | H | Enable billing before the first real client (checklist); per-client shares |
| Clients can't add DNS records | M | M | File and meta-tag methods; audited override |
| A client's CSP or CSS breaks the widget | M | M | Shadow DOM, strict-CSP fixture, documented CSP |
| Fewer usable candidates during a mass re-index | L | L | Measured in Phase 4; `live` flag fallback |
| Product name chosen after sites install verification records or the widget | M | M | Decide before Phase 5 (Q1) |
| Docker not running blocks integration tests | H | L | Start Docker Desktop before Phase 3 |

## 24. Open questions (none block Phases 3–4)

- **Q1 Product name** (needed before Phase 5): it appears in the verification record name, the widget global (`window.AISearch`), key prefixes and the crawler's user agent. Default: keep `rag-…` and `AISearch`.
- **Q2 SDK publishing:** publish to npm under your organisation's scope later, or ship it as a file. Default: not published in Phase 6.
- **Q3 Plan limits:** real numbers for the three placeholder plans. Placeholders:

  | Plan | Websites | Pages per website | Searches / month | Tokens / month | Shortest recrawl |
  | --- | --- | --- | --- | --- | --- |
  | Starter | 2 | 500 | 5,000 | 5M | 24 h |
  | Growth | 5 | 2,000 | 25,000 | 25M | 12 h |
  | Enterprise | unlimited | 10,000 | unlimited | unlimited | 6 h |
