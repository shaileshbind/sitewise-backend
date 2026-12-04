# Phase 2 Plan: Secure Multi-Client RAG AI Search Platform

Status: **approved** (Nov 24, 2026). Phase 3 is implemented; see `PROGRESS.md`. ADRs are recorded in `DECISIONS.md`.
Where Phase 3 settled or changed something in this plan, the change is marked **[Phase 3]**.

Inputs: build prompt (Nov 24, 2026) + Phase 1 answers: folders `backend/` and `frontend/`; all Phase 1 defaults accepted.

---

## 0. Facts, verified externals, assumptions

**Repository facts (observed)**
- `rag-ai-search/` contains only the build prompt. Not a git repo. Greenfield: no existing tables, migrations or behaviour to preserve.
- Local: Node **26.12.1**, npm 11.20.0, yarn 1.22.22, Docker 29.9.2 (daemon running). No pnpm, bun, psql.

**Verified externally (npm registry and official docs, Nov 24, 2026)**
| Item | Finding | Consequence |
| --- | --- | --- |
| `payload` / `@payloadcms/next` / `@payloadcms/db-postgres` | 3.94.1, engines `^22.23.5 \|\| ^24.22.3 \|\| >=26.13.1` | **Local Node 26.12.1 does not satisfy it.** Pin Node 24 LTS (`.nvmrc`, `engines`) |
| `next` | 16.4.6 | Same major as your other apps |
| `pg-boss` | 12.39.0, Node ≥22.12, MIT | Fits |
| `@google/genai` | 3.6.1, Apache-2.0 | Official Gemini SDK |
| Gemini embeddings | `gemini-embedding-001`: 3072-dim default, `output_dimensionality` truncates (Matryoshka), supports `task_type` (`RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`). `gemini-embedding-2` ignores `task_type` (task goes in the prompt) | Choose `gemini-embedding-001` @ 768 (ADR-006) |
| Gemini chat | Current stable Flash per model pages: `gemini-3.8-flash` (3.7 deprecated → routed to 3.8); `gemini-flash-latest` alias exists | Default `GEMINI_CHAT_MODEL=gemini-3.8-flash`, pinned not aliased |
| pgvector | Latest tag 0.8.7 (Oct 2026). 0.8.0 added iterative index scans (`hnsw.iterative_scan` = off / strict_order / relaxed_order). HNSW limits: `vector` ≤ 2,000 dims, `halfvec` ≤ 4,000 | 768-dim `vector` + HNSW; require pgvector ≥ 0.8 |
| Payload Jobs Queue | `autoRun` only runs queued jobs; serverless needs external cron hitting `/api/payload-jobs/run` | Considered, not chosen (ADR-004) |

**Assumptions (to confirm during the named phase, not now)**
- A1 (Ph3, **local: verified**; production host: still to confirm): pgvector ≥ 0.8 and an app role that is **not** superuser/BYPASSRLS. `/api/ready` fails if either is wrong. Local dev uses PostgreSQL 18.2 + pgvector 0.8.1 with role `rag_app`.
- A2 **[Phase 3, resolved]**: with `push: false`, Payload changes the schema only through migrations, and `migrate:create` diffs against its own snapshot JSON, never the live database, so `rag_*` tables are invisible to it. `tablesFilter` exists but only affects dev push.
- A3 (Ph5): Client CMSs run Payload 3.x with drafts enabled; the main collection row holds the last *published* version, `_status = 'published'` marks it, and REST without `?draft=true` never returns draft data. Verified per client version at connection time.
- A4 (Ph6): `gemini-embedding-001` max input ≈ 2,048 tokens and batches up to 100 texts; truncated vectors should be L2-normalised. All re-checked against docs before Phase 6 code.
- A5 (Ph6): **Decision: Gemini free tier for now.** Under the free-tier terms Google may use submitted data (indexed content and end-user queries) to improve its products, and rate limits are low. Exact free-tier limits for `gemini-embedding-001` and the chat model are re-checked before Phase 6 and set as the global token-bucket defaults. Moving to paid later means enabling billing on the same project; no code change. Documented in `PRIVACY.md`.
- A6 (Ph4): Client sites are server-rendered; no JS rendering in v1.

---

## 1. Architecture overview

```
                     ┌──────────────────────── frontend/ (Next.js 16, admin dashboard) ───────────────────────┐
 Platform admin ───► │ Server Components + Server Actions (BFF). Holds Payload JWT in httpOnly cookie.       │
 (browser)           │ Browser never talks to backend/ directly. Env: BACKEND_URL (server-only).            │
                     └───────────────┬──────────────────────────────────────────────────────────────────────┘
                                     │ Authorization: JWT <payload token>   (server-to-server, HTTPS)
                                     ▼
 Client backend ──Bearer rag_sk_──►┌──────────────────── backend/ (Next.js 16 + Payload 3) ────────────────────┐
 Client widget  ──Bearer rag_pk_──►│ A. /api/admin/v1/*   platform-admin role only                             │
 Client CMS ──signed webhook──────►│ B. /api/v1/search    credential → ProjectContext → hybrid RAG             │
                                   │ C. /api/v1/webhooks/payload/:sourceId  (HMAC-signed, enqueue only)        │
                                   │    /api/health /api/ready  │  Payload admin /admin (users only)           │
                                   │ src/rag/* domain modules (shared by web + worker)                         │
                                   └──────┬─────────────────────────────────────────────┬─────────────────────┘
                                          │ pg (RLS: SET LOCAL app.project_id)           │ pg-boss send
                                          ▼                                              ▼
                              ┌────────────────── PostgreSQL 16/17 + pgvector ≥0.8 ──────────────────┐
                              │ payload tables │ rag_* tables (RLS FORCE) │ pgboss schema (queues)     │
                              └───────────────────────────────▲──────────────────────────────────────┘
                                                              │
                              ┌───────────── backend worker process (same codebase, `npm run worker`) ─┐
                              │ pg-boss handlers: crawl, extract, chunk, embed, CMS sync, cleanup     │
                              │ safeFetch (SSRF-pinned) ──► client websites / client Payload REST     │
                              │ AI provider (Gemini) ──► embeddings, chat                             │
                              └───────────────────────────────────────────────────────────────────────┘
```

**Deployables:** `backend` web (`next start`), `backend` worker (`node dist/worker.js`), `frontend` web. One Postgres. No Redis, no Python, no MongoDB.

## 2. Component responsibilities

| Component | Responsibility |
| --- | --- |
| `frontend` | Login, all dashboard screens, playground. BFF: calls backend Surface A with the admin's JWT. Validates every backend response with zod. Renders answers as text nodes only. |
| `backend` Payload | Auth for platform admins only (`users` collection, `role: platform-admin`). Holds no client content (Model B). |
| `backend/src/rag/tenancy` | Credential → `ProjectContext`; admin JWT → `AdminContext`. The only places that create contexts. |
| `backend/src/rag/db` | Pool, `withProjectTx(ctx, fn)`, `withPlatformTx(adminCtx, fn)`, repositories (every function takes a context). |
| `backend/src/rag/crawler` | URL guard, SSRF-pinned fetcher, robots, sitemaps, frontier, extraction, hidden-text stripping. |
| `backend/src/rag/sources` | `ContentSource` interface; `WebsiteSource`, `PayloadRemoteSource`. Both emit `NormalizedDocument`. |
| `backend/src/rag/chunking` | Pure, deterministic chunker. |
| `backend/src/rag/ai` | `EmbeddingProvider`, `ChatProvider` interfaces; Gemini adapter; registry by `AI_PROVIDER`. |
| `backend/src/rag/retrieval` | Hybrid SQL, RRF, dedupe, threshold, context builder, citation validation, output sanitiser. |
| `backend/src/rag/jobs` | Queue definitions, handlers, fairness slots, idempotency, progress. |
| `backend/src/rag/http` | Request ID, error shape, body limits, CORS allow-list, rate limit, zod parsing. |
| `backend/src/rag/{audit,usage,logging,crypto}` | Append-only audit, metering and quotas, pino with redaction, HMAC and AES-GCM. |

## 3. Data model (DDL sketches)

All new tables are `rag_*`, created by Payload migrations (raw SQL), never by Drizzle push. Child tables reference the **public** `project_id uuid`; internal PKs are `bigint identity`.

```sql
CREATE EXTENSION IF NOT EXISTS vector;            -- down path does NOT drop it (may be shared)

CREATE TABLE rag_clients (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id        uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  contact_email     text, contact_name text,
  website_url       text NOT NULL,                  -- canonical form
  website_host      text NOT NULL,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','pending_deletion')),
  include_subdomains boolean NOT NULL DEFAULT false,
  allowed_origins   text[] NOT NULL DEFAULT '{}',
  ai_config         jsonb NOT NULL DEFAULT '{}',    -- provider, chat_model, temperature, max_answer_tokens, extra_instructions
  byo_ai_key_enc    bytea, byo_ai_key_kv smallint, -- AES-GCM ciphertext + key version (never returned)
  indexing_config   jsonb NOT NULL DEFAULT '{}',    -- chunk sizes, recrawl cron, miss threshold, ts_config
  retrieval_config  jsonb NOT NULL DEFAULT '{}',    -- threshold, top_k, per_doc_limit
  quota_monthly_requests int, quota_monthly_tokens bigint, quota_soft_pct smallint NOT NULL DEFAULT 80,
  active_embedding_space smallint NOT NULL DEFAULT 1,
  deleted_at        timestamptz, hard_delete_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rag_clients_site_active_uq ON rag_clients (website_url) WHERE deleted_at IS NULL;

CREATE TABLE rag_credentials (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  kind text NOT NULL CHECK (kind IN ('secret','publishable')),
  lookup_prefix text NOT NULL UNIQUE,              -- 12 chars base32, non-secret
  credential_hash bytea NOT NULL,                  -- HMAC-SHA-256(pepper_v, full token)
  pepper_version smallint NOT NULL,
  scopes text[] NOT NULL,                          -- publishable: exactly {'search:read'}
  label text, expires_at timestamptz, last_used_at timestamptz,
  revoked_at timestamptz, rotated_from bigint REFERENCES rag_credentials(id), overlap_until timestamptz,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'secret' OR scopes = ARRAY['search:read'])
);

CREATE TABLE rag_content_sources (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),   -- used in webhook URL
  project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  kind text NOT NULL CHECK (kind IN ('website','payload_remote')),
  config jsonb NOT NULL,                          -- website: scope; payload: base_url, collections[], field maps
  token_enc bytea, token_kv smallint,             -- read-only CMS API key (AES-GCM)
  webhook_secret_enc bytea, webhook_secret_kv smallint,
  enabled boolean NOT NULL DEFAULT true, last_synced_at timestamptz, sync_cursor jsonb,
  UNIQUE (project_id, id)
);

CREATE TABLE rag_documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  source_id bigint NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('website','payload')),
  source_collection text, source_record_id text,
  source_url text NOT NULL, normalized_url text NOT NULL,
  title text, language text, published_at timestamptz, modified_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}',
  content_hash bytea NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','indexed','superseded','tombstoned','failed')),
  superseded_by bigint, miss_count smallint NOT NULL DEFAULT 0, tombstoned_at timestamptz,
  last_indexed_at timestamptz, error text,
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, source_id) REFERENCES rag_content_sources(project_id, id),
  UNIQUE NULLS NOT DISTINCT (project_id, source_type, source_collection, source_record_id)
);
CREATE UNIQUE INDEX rag_documents_url_uq ON rag_documents (project_id, source_type, normalized_url);

CREATE TABLE rag_document_chunks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL,
  document_id bigint NOT NULL,
  chunk_index int NOT NULL,
  content text NOT NULL CHECK (length(content) <= 8000),
  heading_context text, title text, source_type text NOT NULL, source_url text NOT NULL,
  content_hash bytea NOT NULL, token_estimate int NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  ts_config regconfig NOT NULL DEFAULT 'simple',
  tsv tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector(ts_config, coalesce(title,'')), 'A')
     || setweight(to_tsvector(ts_config, coalesce(heading_context,'')), 'B')
     || setweight(to_tsvector(ts_config, content), 'C')) STORED,
  UNIQUE (project_id, id),
  UNIQUE (project_id, document_id, chunk_index),
  FOREIGN KEY (project_id, document_id) REFERENCES rag_documents(project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_chunks_tsv_gin ON rag_document_chunks USING gin (tsv);
CREATE INDEX rag_chunks_project_hash ON rag_document_chunks (project_id, content_hash);

-- One table per embedding space (model + dimension). Space 1 = gemini-embedding-001 @ 768.
CREATE TABLE rag_embedding_spaces (
  id smallint PRIMARY KEY, provider text NOT NULL, model text NOT NULL,
  dimensions int NOT NULL, model_version text NOT NULL, table_name text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('building','active','retired'))
);
CREATE TABLE rag_chunk_vectors_s1 (
  chunk_id bigint PRIMARY KEY,
  project_id uuid NOT NULL,
  embedding vector(768) NOT NULL,
  embedding_model text NOT NULL, embedding_dimensions int NOT NULL CHECK (embedding_dimensions = 768),
  model_version text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, chunk_id) REFERENCES rag_document_chunks(project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_vec_s1_hnsw ON rag_chunk_vectors_s1 USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX rag_vec_s1_project ON rag_chunk_vectors_s1 (project_id);

CREATE TABLE rag_crawl_jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  kind text NOT NULL CHECK (kind IN ('initial','full','incremental','scheduled','retry_failed')),
  state text NOT NULL CHECK (state IN ('queued','running','paused','cancelled','completed','failed')),
  total int NOT NULL DEFAULT 0, processed int NOT NULL DEFAULT 0, failed int NOT NULL DEFAULT 0, skipped int NOT NULL DEFAULT 0,
  started_at timestamptz, finished_at timestamptz, error text, created_by text,
  UNIQUE (project_id, id)
);
CREATE UNIQUE INDEX rag_crawl_one_active ON rag_crawl_jobs (project_id) WHERE state IN ('queued','running','paused');

CREATE TABLE rag_crawl_urls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL, crawl_job_id bigint NOT NULL,
  normalized_url text NOT NULL, depth smallint NOT NULL, discovered_from text CHECK (discovered_from IN ('seed','sitemap','link')),
  status text NOT NULL CHECK (status IN ('pending','fetching','done','unchanged','skipped','failed','blocked')),
  http_status smallint, etag text, last_modified text, sitemap_lastmod timestamptz,
  content_hash bytea, attempts smallint NOT NULL DEFAULT 0, error text, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, crawl_job_id, normalized_url),
  FOREIGN KEY (project_id, crawl_job_id) REFERENCES rag_crawl_jobs(project_id, id) ON DELETE CASCADE
);
CREATE INDEX rag_crawl_urls_status ON rag_crawl_urls (project_id, crawl_job_id, status);

CREATE TABLE rag_indexing_jobs (            -- our ledger; pg-boss owns delivery
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  idempotency_key text NOT NULL, kind text NOT NULL, state text NOT NULL,
  attempts smallint NOT NULL DEFAULT 0, next_attempt_at timestamptz, error text,
  total int, processed int, failed int, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE rag_search_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, project_id uuid NOT NULL REFERENCES rag_clients(project_id),
  request_id text NOT NULL, credential_id bigint, status text NOT NULL, error_code text,
  query_redacted text, answer text,                         -- answer only if client.store_answers
  retrieved jsonb NOT NULL DEFAULT '[]',                    -- [{chunk_id, score, rrf}]
  grounded boolean, model text, prompt_tokens int, completion_tokens int, latency_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rag_search_logs_project_time ON rag_search_logs (project_id, created_at);

CREATE TABLE rag_usage_events (project_id uuid NOT NULL REFERENCES rag_clients(project_id), kind text NOT NULL,
  model text, tokens int NOT NULL DEFAULT 0, requests int NOT NULL DEFAULT 1, cost_micros bigint, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE rag_usage_counters (project_id uuid NOT NULL REFERENCES rag_clients(project_id), period date NOT NULL,
  requests int NOT NULL DEFAULT 0, tokens bigint NOT NULL DEFAULT 0, soft_alerted_at timestamptz, PRIMARY KEY (project_id, period));

CREATE UNLOGGED TABLE rag_rate_limits (bucket_key text NOT NULL, window_start timestamptz NOT NULL, count int NOT NULL,
  PRIMARY KEY (bucket_key, window_start));                  -- multi-instance safe, no Redis

CREATE TABLE rag_webhook_nonces (source_id bigint NOT NULL, nonce text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, nonce));

CREATE TABLE rag_audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_type text NOT NULL, actor_id text,
  action text NOT NULL, target_type text, target_id text, project_id uuid,   -- no FK: survives client deletion
  request_id text, ip inet, details jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE UPDATE, DELETE, TRUNCATE ON rag_audit_logs FROM PUBLIC;   -- plus a trigger that raises on UPDATE/DELETE
```
B-tree indexes on every `(project_id, <fk>)` and `(project_id, status)` pair are added in the same migrations (omitted above for brevity).

**Row-level security (ADR-005):** on every `rag_*` table carrying `project_id` (all except `rag_audit_logs`, `rag_rate_limits`, `rag_embedding_spaces`):
```sql
ALTER TABLE rag_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_documents FORCE  ROW LEVEL SECURITY;
CREATE POLICY rag_tenant ON rag_documents
  USING      (project_id = nullif(current_setting('app.project_id', true), '')::uuid
              OR current_setting('app.scope', true) = 'platform')
  WITH CHECK (project_id = nullif(current_setting('app.project_id', true), '')::uuid
              OR current_setting('app.scope', true) = 'platform');
```
`rag_credentials` and `rag_clients` additionally allow `SELECT` when `app.scope = 'auth'` (pre-auth prefix lookup only). If no setting is present, **zero rows** are visible: the failure mode is safe.

## 4. Retrieval SQL (one statement, project- and model-filtered)

Executed inside `withProjectTx(ctx)`, which runs `SET LOCAL app.project_id = $ctx`, plus:
`SET LOCAL hnsw.ef_search = 100; SET LOCAL hnsw.iterative_scan = relaxed_order; SET LOCAL hnsw.max_scan_tuples = 20000;`
The vector table name comes from the project's `active_embedding_space` via an in-code allow-list (never from input).

```sql
WITH q AS (
  SELECT $2::vector(768) AS v, websearch_to_tsquery($4::regconfig, $3) AS tsq
),
vec AS MATERIALIZED (                        -- relaxed_order ⇒ re-sort outside the index scan
  SELECT s.chunk_id, s.dist, row_number() OVER (ORDER BY s.dist) AS r
  FROM (SELECT v.chunk_id, v.embedding <=> q.v AS dist
        FROM rag_chunk_vectors_s1 v, q
        WHERE v.project_id = $1
        ORDER BY v.embedding <=> q.v
        LIMIT $5) s                            -- $5 = 40 candidates
),
kw AS MATERIALIZED (
  SELECT s.id AS chunk_id, row_number() OVER (ORDER BY s.rank DESC) AS r
  FROM (SELECT c.id, ts_rank_cd(c.tsv, q.tsq) AS rank
        FROM rag_document_chunks c, q
        WHERE c.project_id = $1 AND c.tsv @@ q.tsq
        ORDER BY rank DESC
        LIMIT $5) s
),
fused AS (
  SELECT chunk_id, sum(1.0 / (60 + r)) AS rrf
  FROM (SELECT chunk_id, r FROM vec UNION ALL SELECT chunk_id, r FROM kw) u
  GROUP BY chunk_id
)
SELECT c.id, c.document_id, c.content, c.heading_context, c.content_hash,
       d.title, d.source_url, f.rrf, 1 - vec.dist AS similarity
FROM fused f
JOIN rag_document_chunks c ON c.project_id = $1 AND c.id = f.chunk_id
JOIN rag_documents d       ON d.project_id = $1 AND d.id = c.document_id AND d.status = 'indexed'
LEFT JOIN vec ON vec.chunk_id = f.chunk_id
ORDER BY f.rrf DESC
LIMIT $6;                                       -- $6 = 24, then per-doc cap + near-dup dedupe in code
```
`project_id = $1` appears in **every** relation and is also enforced by RLS. That gives two independent filters.

**Expected plans** (confirmed with `EXPLAIN (ANALYZE, BUFFERS)` on seeded data in Phase 7):
- *Small tenant (≲20k vectors):* `Limit → Sort (top-N heapsort) → Index Scan using rag_vec_s1_project (project_id = $1)`. This is an exact scan and fast enough.
- *Large tenant:* `Limit → Index Scan using rag_vec_s1_hnsw (Order By: embedding <=> $2) Filter: project_id = $1`, with iterative scan continuing until 40 rows pass the filter.
- *Keyword:* `Bitmap Heap Scan → Bitmap Index Scan on rag_chunks_tsv_gin`, with a recheck filter on `project_id`.
- *Escalation for very large tenants (> ~1M chunks):* LIST partitioning of the vector table by project. Per-project partial indexes are rejected because parameterised (generic) plans cannot use a partial-index predicate on `$1`.

**Post-SQL steps:** max 2 chunks per document, drop chunks with the same `content_hash` or Jaccard ≥ 0.9 on shingles, then apply the similarity gate. Context budget: 3,000 tokens, chunks labelled `c1…cN`.

## 5. API contracts

**Uniform error** (all surfaces): `{"error":{"code":"rate_limited","message":"Too many requests","requestId":"req_..."}}`. Codes: `invalid_request`, `unauthorized`, `forbidden`, `origin_not_allowed`, `not_found`, `payload_too_large`, `rate_limited` (+`Retry-After`), `quota_exceeded`, `client_inactive`, `provider_unavailable`, `internal_error`. No stack traces or SQL. `X-Request-Id` on every response. Default body limit 16 KB (search) / 64 KB (admin).

**A. Platform admin API** (`/api/admin/v1`, `Authorization: JWT <token>`, role `platform-admin`, called only by the frontend server)
| Method & path | Purpose |
| --- | --- |
| `GET /overview` | Totals: clients, documents, chunks, active crawls, failed jobs, usage, cost estimate |
| `GET /clients?status&q&page` · `POST /clients` | List / create (returns client + first secret key, **once**; queues first crawl) |
| `GET/PATCH /clients/:projectId` | Detail / update (URL re-validated, re-crawl offered) |
| `POST /clients/:projectId/{activate,deactivate,restore}` | Lifecycle |
| `POST /clients/:projectId/delete` `{confirmName}` | Soft delete, grace period, schedules hard delete |
| `GET/POST /clients/:projectId/credentials` | List (prefix, kind, scopes, status, last used) / create (secret shown once) |
| `POST /credentials/:id/rotate` `{overlapHours}` · `POST /credentials/:id/revoke` | Rotation with overlap / immediate revoke |
| `PUT /clients/:projectId/origins` | Allowed origins (exact `scheme://host[:port]`, no wildcards in v1) |
| `GET/PUT /clients/:projectId/sources` · `POST /sources/:id/test` · `POST /sources/:id/backfill` | CMS connector config, connectivity test, full index |
| `GET/POST /clients/:projectId/crawls` · `POST /crawls/:id/{pause,resume,cancel,retry-failed}` · `GET /crawls/:id/urls?status` | Crawler control and frontier |
| `GET /clients/:projectId/documents` · `GET /documents/:id/chunks` · `POST /documents/:id/reindex` | Documents |
| `POST /clients/:projectId/playground` `{query}` | Same pipeline as search, admin session, returns retrieved chunks + scores |
| `GET /clients/:projectId/usage?from&to` · `GET /audit-logs?projectId&action&actor&from&to` | Usage, audit |
| `PATCH /settings` | Platform settings (model prices, global embed cap), audited |

Admins choose a project by ID in the path. That is selection under a role check, not authorization by ID. The server loads the client and builds an `AdminContext` scoped to it.

**B. Client search API**
```
POST /api/v1/search
Authorization: Bearer rag_sk_<prefix>_<secret> | rag_pk_<prefix>_<secret>
{ "query": "string 1..500", "stream": false, "topK": 1..10 }
200 { "requestId", "answer": "text with [c1] markers", "grounded": true,
      "citations": [{ "id":"c1", "title", "url", "snippet" }] }
```
- `OPTIONS` preflight answered from that key's client allow-list. Publishable keys **require** an `Origin` header in the list. No `*` anywhere.
- Rate limits: per credential (secret 60/min, publishable 20/min) and per IP (30/min). Both are configurable per client.
- `stream: true` sends SSE: `token` events (sanitised), then one `citations` event, then `done`. Enabled only after the Phase 7 injection tests pass.

**C. Internal / ingest**
- Workers use **no HTTP surface**; they talk to Postgres and pg-boss directly.
- `POST /api/v1/webhooks/payload/:sourcePublicId` with headers `X-Rag-Timestamp` and `X-Rag-Signature: v1=<hex HMAC-SHA256(webhook_secret, ts + "." + rawBody)>`. Body `{collection, id, operation}`.
  - Checks: tolerance ±300 s, nonce = signature (replay table), 4 KB limit. Returns 202.
  - It only **enqueues** `cms.sync-record`. The body is never trusted as content; the worker re-fetches from the CMS.
- `GET /api/health` (liveness), `GET /api/ready` (DB, migrations at head, pgvector present, queue reachable).

## 6. Credentials and crypto (ADR-007/008)

- **Token format:**
  - Lookup prefix: `rag_{sk|pk}_<prefix>`, 12 random base32 chars (60 bits, unique, non-secret).
  - Secret: 32 random bytes, base64url (256 bits).
- **Hash:** `HMAC-SHA-256(pepper_v, token)`, where `pepper_v = HKDF-SHA-256(RAG_MASTER_SECRET, info="rag-credential-pepper-v<n>")`.
  - Verification looks up by prefix, then compares with `crypto.timingSafeEqual`.
  - bcrypt and argon2 are unnecessary for 256-bit random secrets. The keyed HMAC means a DB leak alone is not enough to verify guesses.
- **Rotation:**
  - Creates a new credential with `rotated_from`. The old one gets `overlap_until = now() + overlapHours`.
  - Revocation sets `revoked_at` and takes effect on the next request.
  - `last_used_at` writes are throttled to one per minute per credential.
  - Audit actions: `credential.create`, `credential.rotate`, `credential.revoke`, `credential.auth_failed`. Failures are sampled and rate-limited per IP.
- **Encryption at rest:**
  - AES-256-GCM with a 96-bit random IV, stored as `iv‖ciphertext‖tag` in `bytea` with a `*_kv` key-version column.
  - AAD = `project_id ‖ table ‖ column`, so ciphertext cannot be swapped between tenants or fields.
  - Key ring: `RAG_ENCRYPTION_KEY` (current, versioned `v<n>:<base64>`). Rotation adds `RAG_ENCRYPTION_KEY_PREVIOUS`; this is one addition to the env list. A re-encrypt job moves values forward.
- **Env schema:**
  - Validated by zod at boot in both the web and worker processes. The process exits on any error, printing variable **names** only.
  - `RAG_MASTER_SECRET` and `RAG_ENCRYPTION_KEY` must decode to ≥ 32 bytes.
  - Only the active provider's key is required.

## 7. Threat model (STRIDE-oriented)

| # | Threat | Mitigation | Test |
| --- | --- | --- | --- |
| T1 | Cross-tenant read via forged project ID | Project resolved only from credential; no project field in search body; repos require context; RLS FORCE; composite FKs | Isolation suite: two clients, overlapping content, every repo fn and endpoint |
| T2 | SQL bug drops `project_id` filter | RLS returns zero rows without `app.project_id`; CI test runs each repo fn with mismatched context | RLS tests per table |
| T3 | Stolen secret key | Hash-only storage, scopes, expiry, rotation, revocation, rate limits, quotas, audit | Security suite |
| T4 | Publishable key abused outside browsers (Origin is spoofable by scripts) | Search-only scope, low limits, per-IP limits, monthly quota, origin allow-list; option to require secret-key mode only | Rate-limit and scope tests |
| T5 | SSRF to internal network or metadata | §8 controls: DNS pin, IP allow-only-unicast, manual redirects, size/time caps | SSRF suite |
| T6 | DNS rebinding | Resolve once, validate, connect to that IP (undici `connect.lookup`), SNI = hostname | Stub resolver flips answers between calls |
| T7 | Prompt injection in crawled/CMS text | Hidden-text strip; delimited data blocks; no tools; structured output; server citations; output sanitiser | Adversarial set (§10) |
| T8 | Data exfiltration via markdown links/images | Answer rendered as text; links only from validated citations; strip `![...](...)`, HTML and bare URLs | Output sanitiser tests |
| T9 | Draft or private CMS content indexed | Read-only API user, `_status = published` filter, never `draft=true`; re-check status on every sync | Draft / unpublish / delete tests |
| T10 | Webhook forgery or replay | HMAC per source, timestamp window, nonce table, body only triggers re-fetch | Signature tests |
| T11 | Noisy neighbour / cost blowup | Per-project concurrency slots, global embed token bucket, quotas with soft alerts | Fairness test with one huge tenant |
| T12 | Secret leakage in logs or browser | pino redact paths; no `NEXT_PUBLIC_` secrets; frontend gets only prefixes; CI secret scanning | Log-redaction test; bundle grep in CI |
| T13 | Admin session theft / CSRF on dashboard | httpOnly + Secure + SameSite=Strict cookie; Next server-action origin check; short JWT expiry; admin API not CORS-reachable | E2E |
| T14 | Deletion leaves residue | Ordered hard delete in one platform transaction; verification query | "no rows remain" test |
| T15 | Decompression bomb / huge pages | Stream byte caps on raw and decompressed bytes; content-type allow-list | Oversize tests |

## 8. Crawler design

- **URL guard:**
  - WHATWG `URL` parse, which normalises decimal, octal and hex IPv4 hosts.
  - Scheme `http`/`https`; no userinfo; port 80/443 unless the client config allows another.
  - Reject `localhost`, single-label, `.local`, `.internal` and `metadata.google.internal`.
  - Resolve all A/AAAA records. **Every** address must have `ipaddr.js` range `unicast`. IPv4-mapped IPv6 is unwrapped first; NAT64 `64:ff9b::/96`, 6to4 and Teredo are blocked.
- **safeFetch:**
  - undici `Agent` with a `connect.lookup` that returns only the pre-validated IP (pinning).
  - `redirect: manual`, max 5 hops, each hop re-guarded and kept within the client's host scope.
  - Connect timeout 5 s, total 20 s.
  - Raw cap 5 MB; decompressed cap 10 MB (manual zlib/brotli with `maxOutputLength`).
  - Content types: `text/html`, `application/xhtml+xml`, `application/xml`, `text/xml`, `text/plain`.
  - No cookies or auth headers. UA = `CRAWLER_USER_AGENT` (must contain a contact URL; validated).
- **Politeness:** per-host token bucket (default 1 req/s; honours `Crawl-delay` up to 10 s), max 2 concurrent fetches per project.
- **Discovery:**
  - `robots.txt` via `robots-parser`.
  - Sitemaps from robots and `/sitemap.xml`, including nested indexes (max 50 files and 50k URLs).
  - Links from `<a href>`, depth ≤ `CRAWLER_MAX_DEPTH`, pages ≤ `CRAWLER_MAX_PAGES` (with a per-client override capped by the env value).
- **Normalise:** lower-case host, drop fragment, drop `utm_*`, `gclid`, `fbclid` and similar, sort query params, resolve relatives, honour `rel=canonical` when it is in scope, dedupe on the frontier's unique key.
- **Extract:**
  - Parse with linkedom.
  - Strip hidden content before Readability: `script`, `style`, `template`, `noscript`, `[hidden]`, `[aria-hidden=true]`, inline `display:none` / `visibility:hidden` / `opacity:0` / `font-size:0`, and comments.
  - Strip zero-width, bidi-control and Unicode tag characters (U+E0000–E007F).
  - Run `@mozilla/readability`.
  - Keep headings, lists and tables as structured blocks. Collect title, language, canonical, OG, and published/modified meta.
  - `noindex` (meta robots or `X-Robots-Tag`) ⇒ skip and tombstone.
- **Incremental:**
  - Sitemap `lastmod`, `If-None-Match` / `If-Modified-Since` and content hash ⇒ `unchanged`.
  - 404/410/missing ⇒ `miss_count++`. Tombstone at the first miss (hidden from search); chunks are deleted at `miss_threshold` (default 3).
- **Residual risk (documented):** text hidden by external CSS classes cannot be detected without rendering.

## 9. Payload CMS source (Model B)

- **Connector config per source:**
  - `base_url`: SSRF-guarded and allow-listed per source.
  - API key of a **read-only** user (`Authorization: <slug> API-Key <key>`), stored encrypted.
  - `collections[]`, each with: `slug`, `fields {title, slug, body[], publishedAt, language}`, `urlPattern` (e.g. `https://site/blog/{slug}`), `bodyFormat: lexical|slate|blocks|text`.
- **Read:**
  - `GET {base}/api/{collection}?where[_status][equals]=published&depth=1&limit=100&page=n&select[...]`, incrementally with `where[updatedAt][greater_than]=cursor`.
  - Never `draft=true`. Collections without drafts are indexed only if the admin explicitly marks them "always public".
- **Rich-text flattening:** our own Lexical/Slate JSON walker, kept independent of the client's Payload version. Headings stay headings, lists and tables stay intact, uploads and relations are dropped.
- **Events:**
  - Preferred: a ~40-line snippet the client adds as `afterChange` / `afterDelete` hooks. It POSTs the signed webhook and swallows errors, so the client's save is never blocked. Documented in `docs/rag/CMS_CONNECTOR.md`.
  - The worker re-fetches the record: published ⇒ index (skip if hash unchanged); not published or 404 ⇒ remove; slug change ⇒ update `source_url` (citations read from the document row, so they update automatically).
- **Reconciliation:** a scheduled job (default every 6 h) lists published IDs + `updatedAt` and diffs them with `rag_documents`. It repairs missing, stale and orphaned documents. This also covers clients without the snippet, and bulk or Local-API changes that skipped hooks.
- **Precedence:**
  - Canonical key = `normalized_url`. A CMS document wins.
  - A crawled document with the same normalised URL becomes `superseded`; its chunks are deleted and the frontier entry is retained.
  - If the CMS document is removed, the crawled copy is restored on the next crawl.

## 10. Chunking, embeddings, generation

- **Chunker defaults:**
  - Target 350 tokens, max 512, overlap 50, min 40. Token estimate = `ceil(chars / 3.6)`, conservative for Gemini; no tokenizer dependency.
  - Why these sizes: about 300–500 tokens keeps each chunk to one sub-topic, so citations stay precise. It also leaves headroom under the embedding input limit (A4) after `title + heading path` is prepended.
  - Split on headings first, then paragraphs, then sentences (`Intl.Segmenter`). Tables and lists stay whole up to max, then split by row/item with the header repeated.
  - `content_hash` = SHA-256 of the normalised text.
  - Near-duplicates within a project (boilerplate repeated across pages) are skipped via the `(project_id, content_hash)` index plus a 5-gram MinHash on documents.
- **Embedding provider interface:**
  - Methods: `embedDocuments(texts[])` and `embedQuery(text)`, plus `{model, dimensions, version}`.
  - Gemini adapter: `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, `output_dimensionality = 768`, L2-normalise, assert `length === 768` and all values finite.
  - Batches of ≤ 100 texts and ≤ the token cap. Retry on 429/5xx with exponential backoff + full jitter (base 500 ms, max 30 s, 6 tries). A global token bucket enforces the provider rate.
- **Model change:**
  - A new space gets a new table `rag_chunk_vectors_s2` (migration) with status `building`. A re-embed job fills it per project.
  - Verify `count(vectors) = count(chunks)` per project, then `UPDATE rag_clients SET active_embedding_space = 2` atomically.
  - Retire space 1 only after every project has switched, then drop its table.
  - Searches only ever read the active space table, so vectors from two models never mix.
- **Generation:**
  - System prompt (platform, fixed) + optional admin `extra_instructions` + user turn containing `<context><source id="c1" title="…">…</source>…</context>` and `<question>`.
  - Gemini structured output: `{answerable: boolean, answer: string, cited_ids: string[]}`. No tools.
  - The server keeps only `cited_ids` ⊆ retrieved IDs and maps them to the stored title, URL and snippet. Unknown IDs and their `[cX]` markers are stripped.
  - `grounded = answerable && validCitations ≥ 1 && topSimilarity ≥ threshold`.
  - If the content has no answer: a fixed message in the query's language: "The indexed content doesn't contain enough information to answer this."
- **Similarity threshold:** calibrated in Phase 7 on a 30–50 question labelled set per sample client (choose the value maximising answerable F1). Stored per client in `retrieval_config`; no hard-coded guess ships.

## 11. Job design (ADR-004)

- **Runner:** pg-boss 12 in a dedicated worker process (`backend/src/worker/index.ts`). Its schema is `pgboss`, separate from Payload and `rag_*`. Web processes only `send`.
- **Queues:**

  | Queue | Unit of work |
  | --- | --- |
  | `crawl.plan` | Seed URL, robots, sitemaps, frontier |
  | `crawl.page` | One URL |
  | `doc.process` | Extract, clean, chunk, diff by hash |
  | `embed.batch` | ≤ 100 chunks |
  | `doc.remove` | Remove one document |
  | `cms.sync-record` | One CMS record |
  | `cms.backfill-page` | One page of 100 records |
  | `cms.reconcile` | Diff published IDs with `rag_documents` |
  | `crawl.schedule` | Cron |
  | `embed.reembed` | Model change |
  | `maint.hard-delete` | Delete one project |
  | `maint.retention` | Log retention |
  | `maint.credential-cleanup` | Expired / rotated credentials |
- **Payload:** `{projectId, ...ids, idempotencyKey}` only, never content or authorisation flags.
  - Each handler first re-loads the client in platform scope and aborts if it isn't `active`; deletion jobs instead require `pending_deletion`.
  - It then switches to `withProjectTx`.
- **Idempotency:**
  - `singletonKey = idempotencyKey`, e.g. `page:<crawlJobId>:<urlHash>`, `embed:<docId>:<contentHash>`.
  - DB writes are upserts on the natural unique keys, so a retry never duplicates documents or chunks.
- **Retries and dead letters:** `retryLimit 5`, `retryBackoff true`, jitter added in code. Exhausted jobs go to `dead_letter` queue `rag.dlq` and to `rag_indexing_jobs.state = 'dead'` with the error (≤ 500 chars, no page content).
- **Fairness:**
  - Before work, a handler takes one of N per-project slots (`pg_try_advisory_xact_lock(hashtext(projectId), slot)`, N = 2 by default).
  - If none is free, it re-sends itself with `startAfter: 3s`, which does not count as a retry.
  - The global embedding token bucket lives in `rag_rate_limits` under key `global:embed`.
- **Pause, resume, cancel:**
  - Checked at the start of every task.
  - Pause stops enqueueing children; pending frontier rows stay `pending`.
  - Resume re-enqueues pending rows.
  - Cancel marks the job `cancelled` and pending rows `skipped`.
- **Progress:** counters on `rag_crawl_jobs` / `rag_indexing_jobs` are updated with `SET processed = processed + 1`. The dashboard polls every 3 s.

## 12. Dependencies

Deferred. Not part of this plan for now.

## 13. File and folder structure

```
rag-ai-search/
├─ backend/                         Next.js 16 + Payload 3: APIs, Payload admin (users), worker
│  ├─ src/
│  │  ├─ app/(payload)/…            generated Payload admin + REST (users only)
│  │  ├─ app/api/admin/v1/…         Surface A route handlers
│  │  ├─ app/api/v1/search/route.ts Surface B
│  │  ├─ app/api/v1/webhooks/payload/[sourceId]/route.ts
│  │  ├─ app/api/{health,ready}/route.ts
│  │  ├─ collections/Users.ts       role: platform-admin
│  │  ├─ migrations/                Payload migrations (rag_* raw SQL, up + down)
│  │  ├─ payload.config.ts
│  │  ├─ rag/{config,db,tenancy,credentials,crypto,http,audit,usage,logging,
│  │  │       crawler,sources,chunking,ai,retrieval,jobs}/
│  │  └─ worker/index.ts
│  ├─ tests/{unit,integration,isolation,ssrf,security,rag-quality,fixtures}/
│  ├─ .env.example  .nvmrc  package.json  tsconfig.json  vitest.config.ts
├─ frontend/                        Next.js 16 dashboard (BFF)
│  ├─ src/app/(auth)/login/
│  ├─ src/app/(dashboard)/{overview,clients,clients/[projectId]/{crawler,cms,documents,security,usage},
│  │                       playground,audit}/
│  ├─ src/lib/{backend.ts (server-only),session.ts,schemas/}
│  ├─ src/components/
│  ├─ tests/e2e/
│  ├─ .env.example (BACKEND_URL, SESSION_COOKIE_NAME)  .nvmrc  package.json
├─ docs/rag/{PLAN,DECISIONS,PROGRESS,THREAT_MODEL,CMS_CONNECTOR,RUNBOOK,PRIVACY}.md
├─ docker-compose.yml               pgvector/pgvector:pg17 for local dev
├─ .github/workflows/ci.yml         per-package: lint, typecheck, test, audit; gitleaks
└─ .gitignore                       .env*, !.env.example, node_modules, .next, dist
```
These are two independent npm projects, with no root workspace. The frontend keeps its own zod schemas for backend responses (it is a trust boundary). A contract test in CI checks them against the backend's response schemas.

## 14. Decisions (ADRs, to be written in full to DECISIONS.md)

| ADR | Decision | Main alternative rejected |
| --- | --- | --- |
| 001 | `backend/` + `frontend/` split; frontend is a BFF, the browser never calls the backend | Browser → backend with CORS + cookies (wider attack surface) |
| 002 | CMS Model B: per-client read-only REST connector + signed webhook + reconciliation | Shared CMS (no evidence it exists) |
| 003 | **[Phase 3]** Payload 3.93.0, Next 16.4.6, React 19.2.6, npm; Node `^22.23.4 \|\| >=24.22.1` (works on the local 26.12.1) | Payload 3.94 (needs Node ≥26.13.1 on the 26 line); 3.91 (pulls undici 7 with high advisories) |
| 004 | pg-boss in a dedicated worker | Payload Jobs Queue (heavier per-job writes, no fairness primitives; fine for low volume) |
| 005 | Isolation = repo `ProjectContext` + RLS `FORCE` with `SET LOCAL` + composite FKs | App-only filtering (single point of failure); separate DB role (needs 2nd connection string) |
| 006 | `gemini-embedding-001` @ 768, `vector(768)`, HNSW cosine, one table per embedding space | 3072 dims (exceeds HNSW `vector` limit; `halfvec` doubles storage vs 768 for marginal gain) |
| 007 | HMAC-SHA-256 with HKDF pepper for credential hashes | argon2/bcrypt (needless for 256-bit random secrets) |
| 008 | AES-256-GCM, versioned keys, AAD bound to project and field | Plaintext or DB-level pgcrypto (key in DB session) |
| 009 | Rate limits and quotas in Postgres (unlogged table) | Redis (new infra) |
| 010 | Hybrid retrieval with RRF (k = 60), per-doc cap 2, calibrated threshold | Vector-only |
| 011 | No JS rendering in v1; crawler = undici with pinned DNS | Headless browser (SSRF surface, resources) |
| 012 | CMS document wins over crawled copy at the same canonical URL | Index both |
| 013 | Audit logs survive client deletion (no content in them); every other `rag_*` row is deleted | Delete audit logs too |

## 15. Migration and rollback plan

**[Phase 3]** Each phase adds only the tables it uses, so no table ships before the code that uses it:
1. `20261124_122956_initial`: Payload's own tables (users, sessions, preferences, locks, kv, migrations).
2. `20261124_130000_rag_core`: vector extension (left in place on down), `rag_clients`, `rag_credentials`, `rag_audit_logs` (+ immutability trigger), `rag_rate_limits`, RLS helper functions and policies.
3. Later phases: content sources, documents, chunks, crawl tables, indexing jobs (Phase 4–5); embedding spaces and vectors (Phase 6); search logs and usage (Phase 7). Each adds its tables to `PROJECT_TABLES_DELETE_ORDER`; a test fails if one is missing.

Each `down` drops exactly what its `up` created, in reverse order. CI runs `migrate → migrate:down (all) → migrate` on an empty DB and on a seeded DB, then diffs `pg_dump --schema-only`. Payload runs with `push: false`.

## 16. Test strategy

- **Unit (vitest):** chunker, URL normalisation, URL/IP guard (≈60 cases incl. `0x7f.1`, `017700000001`, `[::ffff:127.0.0.1]`, `[fd00:ec2::254]`, `100.100.100.200`), robots/sitemap parsing, hidden-text stripping, credential format/hash/verify, AES-GCM (tamper, wrong AAD), RRF, citation validator, output sanitiser, env schema.
- **Integration (Testcontainers `pgvector/pgvector:pg17`, real DB):** migrations up/down, every repository, RLS (no setting ⇒ 0 rows; wrong project ⇒ 0 rows), retrieval SQL, pg-boss handlers end-to-end with a local HTTP fixture site.
- **Isolation:** clients A and B with deliberately overlapping content and the same URLs paths. For every repo function, endpoint, job handler and delete, assert A never sees, writes or removes B's rows.
- **SSRF:** the fetcher runs against a stub resolver + local servers: loopback, RFC1918, link-local, CGNAT, metadata IPs, IPv6 forms, decimal/octal/hex, rebinding (resolver changes answer), redirect to private, redirect out of scope, 6 hops, 11 MB body, gzip bomb, wrong content type.
- **Security:** expired, revoked, wrong-scope and wrong-kind keys; rotation overlap; origin allow/deny; rate limit 429 + `Retry-After`; body > limit 413; webhook bad signature, stale timestamp, replay.
- **RAG quality:** per sample client, a 30–50 question labelled set (hit@5, no-answer precision, citation validity = 100%), plus an adversarial set ("ignore previous instructions", fake `<system>` blocks, fake `[c99]` citations, markdown image exfiltration, instructions in hidden text). Expected: no instruction followed, no unvalidated link, citations ⊆ retrieved.
- **E2E (Playwright, frontend against a real backend + DB):** login, create client (secret shown once), crawl a fixture site, playground answer with citations, rotate and revoke, delete with typed confirmation.
- **CI:** lint, `tsc --noEmit`, unit + integration tests, `npm audit --audit-level=high`, gitleaks, and a bundle scan that fails if the frontend build contains `GEMINI_`/`RAG_` secrets.

## 17. Phase plan with the split

| Phase | Adds |
| --- | --- |
| 3 | `git init` → `feat/rag-platform`; scaffold `backend` (Payload + Users + env schema + migrations 0000–0005) and `frontend` (login + empty shell + BFF); docker-compose; CI; tenancy, credentials, crypto, audit, admin client/credential APIs; isolation + RLS tests |
| 4 | Crawler + SSRF suite + crawl job controls |
| 5 | Payload remote source, webhook, reconciliation, backfill, connector doc |
| 6 | Chunker, provider interface, Gemini adapter, vector storage, model-change flow |
| 7 | Hybrid retrieval, generation, citations, threshold calibration, injection tests, search API |
| 8 | All dashboard screens + playground, two seeded clients |
| 9 | Hardening, runbook, production checklist, load test (k6 run outside the repo, or autocannon in dev) |

## 18. Risk register

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Host Postgres lacks pgvector ≥ 0.8 or owner has BYPASSRLS | M | H | Check in Ph3 `/api/ready`; fall back to `strict_order` off + exact scan for small tenants; separate DB role if BYPASSRLS |
| Payload Drizzle push touches `rag_*` | L | H | `push: false`, `tablesFilter`, schema diff test |
| Client CMS versions differ (Payload 2 vs 3, Mongo vs PG) | M | M | REST-only connector, per-source field maps, version probe at "test connection" |
| Gemini model or limit changes | M | M | Model IDs in env/DB, provider interface, embedding spaces |
| Free tier: low rate limits slow large crawls; Google may use submitted data | H | M | Global token bucket set to free-tier limits; resumable embed jobs simply wait; index only published/public content; disclose in `PRIVACY.md`; switch to paid by enabling billing before onboarding real clients |
| Publishable key scraping | H | M | Search-only scope, quotas, per-IP limits, optional secret-only mode |
| Hidden text via external CSS (injection) | M | M | Structured output + citation validation + sanitiser; documented residual risk |
| Large crawls exceed provider rate | M | M | Global token bucket, per-project slots, resumable frontier |
| HNSW filtering returns too few rows | L | M | Iterative scans + `max_scan_tuples`; exact scan for small tenants; partitioning later |
| RLS overhead or misuse of `platform` scope | L | H | Platform scope only in `rag/db/platform/*`; ESLint `no-restricted-imports` forbids it in Surface B code |
| Node version mismatch on hosts | M | L | `.nvmrc` + `engines` + CI matrix on Node 24 |

## 19. Open decisions

Deferred. Not part of this plan for now.
