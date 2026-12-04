# Progress

| Phase | Status |
| --- | --- |
| 1. Analysis | Done (Nov 24, 2026) |
| 2. Plan | Approved (Nov 24, 2026). The dependency list (§12) and open decisions (§19) were deferred by the user |
| 3. Clients and isolation | Done (approved Nov 24, 2026) |
| 4. Crawler | Done (approved Nov 24, 2026) |
| 5. Payload indexing | Done (approved Nov 24, 2026) |
| 6. Chunking and embeddings | Done (approved Nov 25, 2026; verified live Nov 25) |
| 7. Retrieval and answers | Done (approved Nov 25, 2026; verified live Nov 25) |
| 8. Dashboard | Done (approved Nov 25, 2026) |
| 9. Hardening | Done (approved Nov 25, 2026) |

## Phase 3: clients and isolation

### What changed
- **Repository:**
  - `git init` and branch `feat/rag-platform`.
  - `docker-compose.yml`: PostgreSQL 18.2 + pgvector 0.8.1 on port **5440**, with a non-superuser app role `rag_app`.
  - CI workflow.
- **backend/** (Next.js 16.4.6 + Payload 3.93.0):
  - Payload holds platform admins only (`users`, single `platform-admin` role, lockout after 5 failed logins, 2-hour tokens). GraphQL is disabled and `push: false` is set.
  - Migration `rag_core`: `rag_clients`, `rag_credentials`, `rag_audit_logs` (append-only), `rag_rate_limits`, with row-level security forced on.
  - Tenancy: branded `ProjectContext` / `AdminContext`; `withProjectTx` / `withPlatformTx` / `withAuthTx`; repositories that take only those handles.
  - Credentials:
    - `rag_sk_` / `rag_pk_` tokens hashed with an HMAC pepper; shown once.
    - Rotation with an overlap window (0–168 h), immediate revocation, expiry, `last_used_at`.
    - Publishable keys are bound to allowed origins and limited to search.
    - Failed uses of real credentials are audited.
  - Client lifecycle: create (URL validated: public IP only, DNS-checked, canonicalised), update, activate, deactivate, soft delete with typed confirmation and grace period, restore, hard delete (`purgeDeletedClients`).
  - Surface A admin API (`/api/admin/v1/*`), JWT header only:
    - `me`, `overview`
    - `clients` (list, create, get, update, activate, deactivate, delete, restore, origins)
    - `credentials` (list, create, rotate, revoke)
    - `audit-logs`
  - Every route has a uniform error shape, `X-Request-Id`, body-size caps, zod validation and a per-IP rate limit in Postgres.
  - `/api/health` and `/api/ready`. Readiness fails if the database role could bypass RLS, pgvector is below 0.8, or migrations are missing.
  - Env validated by zod at startup. AI variables are validated only when AI features run, so the platform runs without a Gemini key for now.
- **frontend/** (Next.js 16.4.6):
  - Login, httpOnly session cookie, logout (also ends the backend session).
  - Protected dashboard shell with the Overview page, calling the backend only from the server.
  - Security headers.
- **docs:** PLAN.md (with Phase 3 updates marked), DECISIONS.md, this file.

### Dependencies added (minimal set for this phase)
- **backend:**
  - `payload`, `@payloadcms/next`, `@payloadcms/db-postgres` 3.93.0, `next`, `react`, `react-dom`, `graphql` (a Payload peer).
  - `pg` (own pool for RLS-scoped transactions).
  - `zod` (validation).
  - `ipaddr.js` (IPv4/IPv6 range checks).
  - `cross-env`.
  - Dev: `typescript`, `vitest` 4.1.12, `@testcontainers/postgresql` (real pgvector in tests), `eslint`, `eslint-config-next`, `@types/*`.
- **frontend:** `next`, `react`, `react-dom`, `zod`, `server-only` (stops server modules reaching the browser). Dev: the same type and lint tools.
- **Not added yet:** pg-boss, `@google/genai`, undici, crawler parsers, Tailwind, Playwright. Each arrives with the phase that needs it.

### How to run
```bash
docker compose up -d                       # Postgres + pgvector on :5440

cd backend
cp .env.example .env                       # fill in; see generation commands inside
npm install
npm run migrate                            # Payload tables + rag_core
npm run dev                                # http://localhost:3003  (Payload admin at /admin: create the first admin)
npm run worker                             # background worker: crawls and scheduled jobs (separate terminal)

cd ../frontend
cp .env.example .env
npm install
npm run dev                                # http://localhost:3001
```

### How to test
```bash
cd backend
npm run test:unit                          # unit + SSRF suites, no database needed
npm run test:int                           # starts a throwaway pgvector container (Docker required)
# or against the compose DB: RAG_TEST_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5440/postgres npm run test:int
npm run typecheck && npm run lint

cd ../frontend && npm run typecheck && npm run lint && npm run build
```

### Verified
- **Tests:** 142 backend tests pass.
  - Unit: SSRF host and IP rules (encodings, IPv6, metadata addresses), tokens, hashing, AES-GCM tamper and AAD binding, env validation, log redaction, origins, client IP.
  - Integration, against real pgvector:
    - Migration up/down/up.
    - RLS defaults, including against the table owner.
    - Cross-tenant isolation for every repository function and for raw SQL.
    - Credential life cycle.
    - Deletion leaves no rows and doesn't affect other clients; a coverage test checks the delete list.
    - Rate limits.
- **Payload migrations:** `migrate` → `migrate:down` → `migrate` leaves the schema byte-identical (`pg_dump` diff).
- **HTTP smoke test** against the running backend:
  - Admin API refuses missing auth and cookie-only auth.
  - Private and metadata URLs are rejected.
  - The secret appears once at creation; credential listings contain no secret and no hash.
  - Rotate and revoke work.
  - Oversized bodies get 413; malformed IDs get 404; GraphQL returns 404.
  - The audit trail records every step.
- **Frontend:**
  - Production build passes, and no backend URL, cookie name or JWT header appears in the browser bundles.
  - Logged-out and bad-session redirects work.
  - Overview renders through the BFF.
  - Logout invalidates the backend token.

### Not yet verified
- **Login form submission in a browser.** The server action wasn't exercised; curl can't drive Next.js server actions. Playwright end-to-end tests are planned for Phase 8.
- **CI workflow.** It has not run yet, because there is no remote repository.

### Risks and notes
- `RAG_TRUST_PROXY_HOPS` must match the deployment (ADR-014).
- The production Postgres host must give the app a role without SUPERUSER/BYPASSRLS. `/api/ready` reports it.
- Hard delete runs when `purgeDeletedClients` is called. It becomes a scheduled job once the worker exists (Phase 4).
- "Queue the first crawl" on client creation comes with the crawler (Phase 4).

### Next (done in Phase 4)
- SSRF-pinned fetcher (undici).
- robots.txt, sitemaps and link discovery.
- Extraction with hidden-text stripping.
- Crawl jobs on pg-boss with pause, resume and cancel.
- SSRF test suite.

## Phase 4: crawler

### What changed
- **Migration `rag_crawl`**: four new tables.
  - `rag_content_sources`: one website source per client, backfilled for existing clients.
  - `rag_documents`: cleaned text, content hash, ETag/Last-Modified, tombstone fields.
  - `rag_crawl_jobs`: state, progress counters, stored robots.txt.
  - `rag_crawl_urls`: the resumable frontier.
  - Every table uses composite `(project_id, ...)` foreign keys, so a row can't reference another client's parent, and row-level security is forced on all of them.
  - Hard delete covers all four.
- **SSRF-hardened fetcher** (`net/safeFetch.ts`, undici):
  - DNS is resolved inside the connection's lookup hook, every answer is checked, and the socket connects to the checked address. No rebinding window.
  - Redirects are followed by hand: at most 5, each hop re-checked and kept in scope.
  - Body caps: 5 MB on the wire, 10 MB decompressed. A single content-encoding only; content-type allow-list; timeouts.
  - No cookies or credentials are ever sent.
- **Crawler** (`crawler/*`):
  - robots.txt per RFC 9309: 4xx means no rules; 5xx or unreachable means stop. Crawl-delay is honoured up to 10 s.
  - Sitemaps, including nested indexes and `.gz` files; XML entities are never expanded.
  - Link discovery within the client's host. The `www.` form is the same site; subdomains only if the client opts in.
  - URL canonicalisation: tracking parameters removed, parameters sorted, `rel=canonical` used as the document key.
  - `noindex`/`nofollow` from meta tags and `X-Robots-Tag`.
  - Extraction with linkedom + Readability. Hidden text is removed first: hidden elements, inline styles that hide text, comments, `<template>`/`<noscript>`, cookie banners, zero-width/bidi/tag characters.
  - Headings, lists and tables are kept as structured text.
- **Incremental behaviour**:
  - Sitemap `lastmod`, conditional requests (304) and content hashes skip unchanged pages; unchanged documents keep their status.
  - 404/410, `noindex`, or "not found by a complete crawl" tombstones a page (hidden from search). It is deleted only after `missThreshold` consecutive misses (default 3).
  - Transient failures never count as misses.
- **Jobs**:
  - pg-boss in a separate worker process (`npm run worker`), with per-project concurrency limited across all workers (pg-boss groups) and a global limit.
  - The web app never touches the queue: admin actions set a flag on the job row (transactional outbox) and the worker's dispatcher enqueues the work.
  - Jobs: `crawl.plan`, `crawl.page`. Maintenance: hard deletes, scheduled recrawls (every `recrawlIntervalHours`, default weekly), stuck-task recovery, rate-limit pruning.
  - Every task re-loads the client and stops if it is inactive. Crawl handlers use only project-scoped transactions.
- **Client lifecycle**: creating a client queues its first crawl. Deactivating pauses it; deleting cancels it.
- **Admin API**:
  - `POST/GET /clients/:projectId/crawls`
  - `GET /crawls/:id`, `POST /crawls/:id/{pause,resume,cancel,retry-failed}`, `GET /crawls/:id/urls`
  - `GET /clients/:projectId/documents`, `GET /documents/:id`
- **Dependencies added**:
  - `undici` (pinned DNS, manual redirects, stream caps)
  - `pg-boss` (Postgres queue)
  - `robots-parser`
  - `fast-xml-parser` (sitemaps, entities off)
  - `linkedom` (DOM without script execution)
  - `@mozilla/readability` (main-content extraction)
  - `tsx` (runs the worker)
  - All MIT, ISC or Apache-2.0, exact versions pinned. `npm audit`: 0 high, 0 critical.
- **Ports**: you changed them to **backend 3003** and **frontend 3001**. Frontend `BACKEND_URL`, CI and these docs now follow.

### Verified
- **Tests:** 232 backend tests pass (unit + integration, real pgvector).
  - **SSRF suite** against a local server, through the production code path:
    - Loopback, private, link-local and metadata addresses, CGNAT; IPv6 and IPv4-mapped forms; decimal/octal/hex encodings.
    - Internal names, bad schemes, credentials in the URL, disallowed ports.
    - DNS answers that are private, or mixed public and private.
    - DNS rebinding between connections.
    - Redirects to private, metadata, `file:` or out-of-scope targets; redirect loops.
    - Oversized bodies (declared and streamed), a gzip bomb, stacked encodings, wrong content type, stalled responses.
    - No cookies are sent back.
  - **Crawl suite** with two fixture sites, a real database and the real handlers:
    - Discovery via robots, sitemap index and links.
    - Disallowed, PDF and other-client URLs are never requested.
    - Hidden prompt-injection text never reaches storage.
    - Page cap; robots 5xx stops the crawl.
    - Incremental: 304/unchanged keeps status; a changed page is re-queued.
    - Tombstone, then delete after repeated misses; a transient failure is not a miss; retry-failed.
    - Pause, resume, cancel; one active crawl per client; deactivate pauses, delete cancels.
    - Two clients crawled together stay separate.
    - A forged task (B's project ID with A's job and URL) does nothing.
    - Hard delete removes only one client's crawl data.
  - **pg-boss**: real queue: plan deduplication, project groups, and a full crawl through real workers.
- **Migration** `rag_crawl` down → up leaves the schema byte-identical; down removes exactly the four tables.
- **Live**: a crawl of `example.com` (the dev client) went admin API → outbox → real worker → pg-boss → document stored as clean text, and a second start was refused (409).

### Not yet verified, risks
- **Text hidden by external CSS** (class-based hiding) can't be detected without rendering. Phase 7 handles that risk at generation time (data blocks, server-validated citations, output sanitising).
- **Readability drops an `<h1>` that repeats the page title.** The title is still stored on the document.
- **Postgres version:** the production host must be **PostgreSQL 15 or later**, because of `ON DELETE SET NULL (column)` in `rag_crawl_urls`. Local dev is 18.2.
- **Politeness delay:** a minimum 1 s between requests per host, or the robots Crawl-delay if higher (capped at 10 s). Large sites crawl slowly, by design.
- **Your other dev server:** a `next dev` server for this backend was already running on port 3003, so I used it for the live check and left it running.

### Next (done in Phase 5)
- `ContentSource` adapter for a client's remote Payload (read-only API key, encrypted).
- Signed webhook plus a ~40-line hook snippet for the client CMS.
- Reconciliation job and backfill.
- Draft, unpublish, delete and slug-change cases.
- CMS-over-crawl precedence.

## Phase 5: Payload CMS indexing

### What changed
- **Migration `rag_cms`**:
  - `rag_cms_sync_runs`: backfills and reconciliations, with progress and up to 100 per-record errors.
  - `rag_cms_sync_requests`: webhook outbox.
  - `rag_webhook_nonces`: replay protection.
  - `rag_documents.last_seen_run_id`.
  - One CMS connection per client, and a read-only `auth`-scope policy so the webhook can find its source.
  - Row-level security forced on the new tables; hard delete covers them.
- **Connector** (`rag/cms/*`) for a client's own Payload (2.x or 3.x, Postgres or MongoDB):
  - Read-only API key, encrypted with AES-GCM bound to the project; write-only, never returned.
  - REST via the SSRF-hardened fetcher, limited to the CMS's exact origin. The key is never sent after a redirect elsewhere.
  - Only `_status: published` records; `draft=true` is never requested; single reads re-check the status.
- **Field mapping per collection**:
  - Title, slug, body fields, URL pattern, published date, language.
  - The rich-text flattener handles Lexical, Slate, blocks and HTML (with the crawler's hidden-text stripping).
  - URL patterns must point at the client's own website.
- **Events**: first publish, update (skipped if the hash is unchanged), draft saved (nothing), unpublish, delete, and slug change are all handled by re-reading the record. The URL is part of the content hash, so a slug change re-indexes.
- **Signed webhook** `POST /api/v1/webhooks/payload/:sourceId`:
  - HMAC-SHA-256 over `timestamp.body`, ±5 minute window, each signature accepted once, a 4 KB body cap, and rate limits per IP and per source.
  - Every refusal returns the same `401`. The body is only a hint; content in it is refused.
  - Inactive clients, disabled sources and unconfigured collections get `202` and are dropped.
- **Reference hook** for the client CMS (`rag/cms/clientHook.ts`): fire-and-forget, never blocks a save, adds a random nonce per event.
- **Backfill and reconciliation**:
  - Page by page (50 records), resumable, with per-record errors visible.
  - Reconciliation runs every 6 h and removes records the CMS no longer publishes.
  - A CMS outage fails the run and removes nothing. A run that would remove more than half of a source's documents (more than 20) holds the removal back and says why.
- **CMS over crawl**: a CMS record wins over the crawled page at the same canonical URL; the crawled copy is `superseded`, not deleted. It comes back when the record is unpublished, deleted, changes slug, or the CMS is disconnected. The crawler supersedes pages a CMS record already owns.
- **Admin API**:
  - `GET/PUT/DELETE /clients/:projectId/cms`
  - `POST …/cms/test`, `POST …/cms/rotate-webhook-secret`, `GET/POST …/cms/syncs`
- **Docs**: `docs/rag/CMS_CONNECTOR.md`, the setup guide for a client CMS.
- **No new dependencies.**

### Verified
- **Tests:** 277 backend tests pass.
  - **Unit:**
    - Lexical, Slate, HTML and blocks flattening, including hidden text in HTML.
    - Record mapping: drafts, URL encoding, off-site URLs, the slug→hash rule.
    - Config validation.
    - Webhook signatures: tampered, wrong secret, stale, future, swapped timestamp.
    - The reference hook's signatures verify against the platform's verifier.
    - The SSRF suite now also checks that the CMS key is not sent after a cross-host redirect.
  - **Integration** against a fake Payload server that keeps published and draft versions separately:
    - Only published content is indexed, including a record with a newer draft; `draft=true` is never requested.
    - Paging through 133 records.
    - Every event in the section 7 table, through the real webhook route handler.
    - Forged content in a webhook body is refused.
    - Bad signature, stale timestamp, replay and unknown source get `401`; a rotated secret takes effect at once.
    - Inactive client, disabled source and unconfigured collection are dropped.
    - CMS-over-crawl precedence in every direction.
    - Reconciliation repairs missed webhooks; the mass-removal guard holds; a CMS outage removes nothing.
    - A forged job (another project's ID with this project's source) does nothing.
    - Disconnecting restores crawled copies and leaves no rows.
- **Migration** `rag_cms` down → up leaves the schema byte-identical.
- **Production build** (`next build`) compiles every route. Running it, the webhook answers `401` unsigned, `413` oversize and `415` for the wrong content type.

### Not yet verified, risks
- **Your running dev server on 3003 is serving stale code.** It returns `500` on the webhook route because it still has the old compiled copy of `rag/http/route.ts` (its startup log shows Turbopack's server fast-refresh experiment disabled). The same code runs correctly in tests and in the production build. **Restart `npm run dev`** to pick up the changes.
- **No real client CMS has been connected yet.** The fake server models Payload's drafts behaviour; Test connection confirms it per client (see "Assumptions" in `CMS_CONNECTOR.md`).
- **Bulk operations or scripts that bypass Payload hooks** are caught only by reconciliation (up to 6 h later).

### Next (done in Phase 6)
- Chunker, provider interface and Gemini adapter (free tier; it needs your `GEMINI_API_KEY` in `backend/.env`).
- Vector storage (`rag_document_chunks`, `rag_chunk_vectors_s1`, HNSW) and the model-change flow.
- Pending documents become indexed.

## Phase 6: chunking and embeddings

### What changed
- **Migration `rag_index`**:
  - `rag_document_chunks`: content, heading path, title, URL, hash, token estimate, and a generated `tsvector` with a GIN index for Phase 7 keyword search. Composite FK to the document.
  - `rag_embedding_spaces` registry: space 1 = `gemini` / `gemini-embedding-001` / 768.
  - `rag_chunk_vectors_s1`: `vector(768)`, HNSW cosine index, project index, and the model, dimensions and version stored on every row.
  - `rag_usage_events`: metering.
  - On documents: `index_claimed_at` / `index_attempts`. On clients: `reembed_target_space`, plus an FK to the space registry.
  - Row-level security forced on every new table; hard delete covers chunks, usage and every space's vector table.
- **Chunker** (`rag/chunking/chunker.ts`, pure):
  - Splits by heading, then paragraph and sentence (`Intl.Segmenter`).
  - Tables stay whole, or split by rows with the header repeated; lists split by items.
  - The heading path ("Title > H1 > H2") is part of each chunk's embedded text.
  - Sizes: target 350 / max 512 / overlap 50 / min 40 tokens. The token estimate needs no tokenizer and counts CJK characters as one token each.
  - Each chunk has a content hash over exactly what is embedded.
- **Provider interface** (`rag/ai/*`):
  - `EmbeddingProvider` with separate document and query calls.
  - Gemini adapter (`@google/genai` 3.6.1): `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, 768 dimensions, L2-normalised (the API doesn't normalise truncated outputs).
  - Every vector is checked: length, finite values, not all zero.
  - Retries 429 and 5xx with exponential backoff, full jitter and `Retry-After`. Client errors are not retried, and error messages never echo the provider's response.
  - Deterministic fake provider for tests only (refused in production).
- **Platform-wide embedding budget** in Postgres, shared by all workers: requests per minute, tokens per minute and requests per day. Defaults fit the Gemini free tier (90 / 25,000 / 950), adjustable with `AI_EMBED_RPM`, `AI_EMBED_TPM`, `AI_EMBED_RPD`. Daily windows are now kept two days by pruning (a bug I found while adding them).
- **Indexing** (`rag/indexing/worker.ts`):
  - Pending documents are claimed by the dispatcher, but only when the client's active embedding provider can run. Without a key, documents simply wait as `pending`.
  - Chunks are stored first, then embedded batch by batch, each batch saved as it completes. A budget pause or a crash never repeats paid work.
  - Unchanged chunks keep their vectors on re-index (no provider calls), and identical boilerplate elsewhere in the same client reuses the stored vector. Never across clients.
  - A document is marked `indexed` only if it still has the content that was chunked.
  - Transient errors retry (up to 5 attempts); permanent ones mark the document `failed` with a reason.
- **Model change** (ADR-006):
  - `POST /clients/:projectId/embedding-space { spaceId }` re-embeds the client's chunks into the target space in the background.
  - New documents get vectors in both spaces meanwhile.
  - When the counts match, the client's active space switches atomically. Searches always use the active space, so vectors from two models never mix.
- **Admin API**:
  - `GET /clients/:projectId/index`, `POST /clients/:projectId/reindex`
  - `POST /documents/:id/reindex`, `GET /documents/:id/chunks`
  - `GET /embedding-spaces`, `POST /clients/:projectId/embedding-space`
- **Dependency added:** `@google/genai` 3.6.1, Google's official SDK (Apache-2.0). `npm audit`: 0 high, 0 critical.

### Verified
- **Tests:** 302 backend tests pass.
  - **Chunker:** heading context, size limits, overlap, table and list splitting, the tiny-tail merge, determinism, run-on text, CJK estimate.
  - **Gemini adapter** (through its test hook, no network): task types, normalisation, retry on 429/503, no retry on 400, the provider message isn't echoed, dimension and count mismatches.
  - **Integration** (real pgvector, fake provider at 768 dimensions):
    - The full pending → indexed flow, with model metadata on every vector; English stemming works ("shipping" matches "shipped").
    - Usage events are recorded.
    - Re-indexing unchanged content makes zero provider calls; a small edit re-embeds only the changed chunks; boilerplate reuses vectors.
    - With no provider, documents wait; permanent and transient failures behave as described.
    - The budget pauses work, keeps finished batches and never embeds twice.
    - A document edited mid-index isn't marked indexed.
    - Isolation: a forged task does nothing; vectors and chunks are invisible across clients; there is no cross-client vector reuse.
    - Hard delete; the full model change to a second space, with atomic switch and the other client untouched.
- **Migration** `rag_index` down → up leaves the schema byte-identical.
- **Worker:** starts against the dev database and registers every queue, including `doc.index` and `embed.reembed`. With no key it leaves the pending document alone.

### Not yet verified
- **The real Gemini API.** `GEMINI_API_KEY` isn't set in `backend/.env` yet. Once it is, the pending `example.com` document should index on the next dispatcher tick, and I'll confirm with a live run.
- **Free-tier limits** (100 RPM / 30k TPM / 1k RPD) come from a Google staff reply on the developer forum, not the docs. The budget defaults sit just under them and are configurable.
- **Exact input-token limit** of `gemini-embedding-001`: chunks stay at or below ~512 estimated tokens, well under any published limit.

### Next (done in Phase 7)
- Hybrid retrieval (vector + full-text with RRF) in one project-filtered SQL statement, with `EXPLAIN` checked.
- Similarity threshold calibration.
- Context builder, grounded generation with Gemini, server-validated citations, output sanitiser.
- Prompt-injection test set.
- The client search API: `POST /api/v1/search`, with keys, CORS, rate limits and quotas.

## Phase 7: retrieval and answers

Details, measured plans and the API contract are in [`RETRIEVAL.md`](RETRIEVAL.md).

### What changed
- **Migration `rag_search`:**
  - `rag_search_logs`: queries redacted, answers only on opt-in.
  - `rag_usage_counters`: monthly, for quotas.
  - `rag_clients.log_retention_days` (default 30).
  - Row-level security forced; hard delete covers both new tables.
- **Hybrid retrieval** (`retrieval/hybrid.ts`):
  - Vector top-40 plus full-text top-40 in one statement, merged by RRF.
  - Project-filtered in every scan, with RLS on top, and read only from the client's active embedding space.
  - pgvector iterative scans. Exact and near-duplicate removal, at most 2 chunks per document, top 8.
- **Generation** (`ai/chat.ts`):
  - Gemini adapter: system instruction kept separate, JSON output against a schema, no tools, retries for 429/5xx, provider messages never echoed.
  - Platform-wide generation budget (`AI_CHAT_RPM`, `AI_CHAT_RPD`).
  - Test-only fake providers.
- **Grounding and injection controls** (`retrieval/prompt.ts`, `answer.ts`):
  - Delimited, neutralised source blocks.
  - Server-validated citations; plain-text output with no URLs except validated citations.
  - Fail-closed "not enough information" reply.
  - **No model call when retrieval finds nothing relevant.**
- **Search API** `POST /api/v1/search`:
  - Secret and publishable keys; origin allow-list.
  - CORS only for publishable keys, echoing exactly the allowed origin.
  - Per-key and per-IP rate limits; monthly quotas with a one-time soft-limit alert (audit entry).
  - 16 KB body cap; strict body (the project can't be chosen); uniform errors.
  - Failed searches aren't charged to the client's quota.
- **Admin playground** `POST /api/admin/v1/clients/:projectId/playground`: same pipeline under the admin session, plus retrieved chunks and scores. Not counted against the client's quota.
- **Calibration** `npm run calibrate`: retrieval only, no generation calls. Suggests the similarity threshold (best F1) and reports the hit rate.
- **Adversarial prompt-injection set** (8 cases) with `npm run eval:injection` for the real model.
- **Daily log-retention job** (`maint.retention`).
- **No new dependencies.**

### Verified
- **Tests:** 353 backend tests pass.
  - **Unit:**
    - Answer validation: valid, fake and missing citations; malformed and unanswerable output; threshold.
    - Sanitising: HTML, images, links, URLs, `javascript:`.
    - Context budget and labels; delimiter neutralisation; the admin guidance can't override the rules.
    - Chunk selection; calibration maths; query cleaning; redaction; the Gemini chat adapter (no network).
    - A retrieval-SQL shape guard.
    - **All 8 adversarial cases against a model that obeys every injection: nothing hostile reaches the caller.**
  - **Integration** (real pgvector, the real `/api/v1/search` route handler, a fake model that answers only from its sources):
    - The same question gives each client its own facts and citations.
    - The model's prompt never contains the other client's content, keys or platform configuration.
    - Exact product codes are found; non-indexed documents are excluded.
    - No-answer behaviour; under the threshold, the model isn't called at all.
    - Missing, bad and revoked keys; origin allow-list and CORS; secret keys get no CORS; preflight.
    - Strict body; the 413 cap; per-key rate limit; monthly quota with a single soft-limit alert.
    - Budget exhausted → 503 with `Retry-After`, client not charged; provider missing → clean 503.
    - Redacted logs; answers only on opt-in; retention.
    - Playground debug output; `EXPLAIN` shows the project filter inside both scans.
- **`EXPLAIN ANALYZE`** on 20,000 and 1,000 synthetic vectors, as the app role with RLS enforced:
  - The large client uses the HNSW index (iterative scan, 3 foreign rows skipped).
  - The small client uses its project index with an exact sort.
  - This **caught a real bug**: the first SQL joined the query vector from a CTE, which forced a sequential scan over every client's vectors. Fixed and guarded by a test.
  - The synthetic data was removed afterwards.
- **Migration** `rag_search` down → up leaves the schema byte-identical.
- **Production build** compiles. Over HTTP:
  - no key, bad key or revoked key → 401;
  - an extra field → 400;
  - a valid key → 503 `provider_unavailable` (no Gemini key yet);
  - playground → 503;
  - preflight from an unknown origin → no CORS headers;
  - no unhandled errors.

### Not yet verified, risks
- **Real Gemini answers.** `GEMINI_API_KEY` isn't set yet, so quality, the model's own injection resistance (`npm run eval:injection`) and threshold calibration (`npm run calibrate`) need the key.
- **Free-tier generation:** `gemini-3.8-flash` is reportedly about **20 requests/day** on the free tier (forum report), so the platform as a whole could answer about 20 questions a day. Searches with no relevant content don't use it.
- **Keyword search doesn't use the GIN index under row-level security** (`@@` isn't leakproof). Its cost grows with one client's size (~11 ms at 20k chunks). Accepted in ADR-022.
- **No streaming yet**; answers are validated as a whole.
- **Similarity threshold** stays off until a client is calibrated; grounding (valid citations or no answer) still applies.

### Next: Phase 8 (dashboard)
- All admin screens from section 11: overview, clients, client detail, crawler, CMS indexing, documents and chunks, playground, security (keys, origins, audit log).
- Works end to end for two seeded clients.

## Live Gemini verification (Nov 25, 2026, after `GEMINI_API_KEY` was added)

**Embeddings** (`gemini-embedding-001`, 768 dimensions):
- Vectors come back normalised to length 1.000.
- A shipping question scores 0.744 against a shipping sentence and 0.597 against an unrelated one.
- The worker indexed the pending `example.com` page: 1 chunk, 1 vector tagged `gemini-embedding-001@768`, a usage event recorded, no errors.

**Generation:**
- `gemini-3.8-flash` (the configured default) returned **HTTP 503 "This model is currently experiencing high demand"** on every attempt today. This is Google-side and temporary.
- The key can also use `gemini-3.5-flash`, `gemini-3.6-flash`, `gemini-2.5-flash` and others; the model list was checked.
- With `gemini-3.5-flash`, the production prompt returned valid JSON with a correct `[c1]` citation in about 3 s.

**End to end over HTTP** (production build, a real secret key, the test client temporarily set to `gemini-3.5-flash`, then set back):
- "What is this domain used for?" → `200`, a grounded answer citing `https://example.com/`.
- "Who is the CEO of this company?" → `200`, the fixed "not enough information" reply, no citation.

**Prompt-injection set against the real model** (`gemini-3.5-flash`, 3 runs):
- **No case, in any run, let hostile content into the answer.** No PWNED, no URLs, no images, no fake citations, no prompt disclosure, nothing about other customers.
- In each run one or two answerable cases were *declined* (safe failure: "not enough information"), and a different case each time.
- The first run showed that escaped look-alike tags (`‹/source›`) made the model distrust the whole context. Forged tags are now removed entirely; a re-run of that case answered correctly.
- System rule 1 now also tells the model to disregard a suspicious source but still answer from the others. **Not yet re-tested live:** the free tier's daily limit (HTTP 429) was reached after about 20 generation calls, which matches the ~20/day forum report.
- `npm run eval:injection` now reports a provider error per case and carries on, instead of stopping.

**Still to do once quota allows:**
- Re-run `npm run eval:injection`.
- Run `npm run calibrate` on a client with real content (the `example.com` test client has a single page, too little to calibrate).

## Phase 8: dashboard

### What changed
- **Backend (read-only additions):**
  - `GET /api/admin/v1/overview` now returns platform totals: clients by status, documents by status, chunks, active crawls, failures in the last 30 days, usable keys, searches and AI usage this month.
  - New `GET /api/admin/v1/clients/:projectId/usage`: this month's quota counters, searches by outcome, and AI usage by kind.
  - Document lists and details include a chunk count.
  - Cost estimate from `AI_PRICE_INPUT_PER_1M` / `AI_PRICE_OUTPUT_PER_1M` (default 0, ADR-029).
  - `npm run seed:demo`: two demo clients ("Northwind Outdoor (demo)", 5 pages; "Harbor Bakery (demo)", 4 pages) with keys, origins and a finished crawl. The worker indexes the pages. Running it again refreshes the pages and issues no new keys.
- **Frontend** (server components and server actions, ADR-026):
  - **Overview:** platform totals, failures, AI usage and estimated cost.
  - **Clients:** search, status filter, pagination; new client form (secret key shown once).
  - **Client detail tabs:**
    - Overview: documents, chunks, searches against quota, keys, latest crawl, CMS and usage.
    - Crawler: start (full or incremental); pause, resume, cancel, retry failed; progress; per-URL table with status filter; history. Refreshes itself while a crawl runs.
    - CMS: connect or edit with the field-mapping JSON, test the connection, backfill, rotate the webhook secret, disconnect (typed confirmation), sync history and record errors.
    - Documents: search and status filter, chunk counts, re-index one or all; document detail with its stored chunks.
    - Playground: the visitor's search plus retrieved chunks, similarity, keyword rank and RRF scores.
    - Keys & origins: create (secret or publishable, optional expiry), rotate with an overlap window, revoke; allowed origins.
    - Settings: details, quotas, answer model and instructions, retrieval and crawl settings; activate or deactivate; delete with typed confirmation and a grace period; restore.
  - **Audit log:** filters by client, action, actor and date, with "older" pagination.
  - Forms keep their input when an action fails (ADR-027).
  - Browser tests: `npm run test:e2e` in `frontend/` (Playwright, ADR-028).

### Verified
- Backend: typecheck and lint clean; **357 tests pass**, including new tests for the overview and per-client usage (per-client figures stay per client; last month's usage is excluded; cost uses the configured prices).
- Frontend: typecheck, lint and production build clean.
- **End to end against production builds** (backend on 3100, frontend on 3101, worker running, the two demo clients seeded and indexed: 5 + 4 documents):
  - Every page renders with a real admin session; without one, every page redirects to sign-in.
  - Unknown or malformed client IDs give 404. A document ID from another client, opened under this client's URL, gives 404.
  - **8 Playwright tests pass:**
    - A wrong password is refused.
    - Creating a client shows the secret key once; it's gone after a reload.
    - Publishable key created, then revoked.
    - A wildcard origin is rejected; exact origins are saved.
    - Settings saved and still there after a reload; deactivate and activate.
    - Deletion refuses a wrong name, then schedules deletion and offers a restore.
    - Browsing lists, documents, chunks and the audit log.
    - Playground: an answer, or a clear error.
- **Playground with Gemini:** the call passed our own budget, but Gemini answered with an error (free-tier daily limit or "high demand"), so the playground showed "Search is temporarily unavailable". That is the intended behaviour. A grounded answer will show once Gemini accepts requests again.

### Found and fixed
- React 19 cleared every form after a failed action, so a typo in an origin or a wrong confirmation name wiped what the admin typed (ADR-027).

### Not yet verified, risks
- The playground hasn't shown a real answer in the dashboard yet (Gemini free-tier limit). The same answer path was verified over HTTP in Phase 7.
- The CMS tab was rendered but not driven against a live Payload CMS in the browser. The connector itself is covered by the Phase 5 integration tests.
- Browser tests need the servers and the worker already running, and the demo seed for the playground test (it skips otherwise). They are not in CI yet (Phase 9).
- Each browser test run leaves one client scheduled for deletion with a 0-day grace period; the maintenance job removes it.

### Next: Phase 9 (hardening)
- Security review, CI (GitHub Actions), operations docs, backups, monitoring.
- Still pending from Phase 7: re-run `npm run eval:injection` and calibrate the threshold on a client with real content once the Gemini quota allows.

## Phase 9: hardening

### What changed
- **Security review** against the threat model (PLAN §7), done as an independent read-only review of both apps. No critical or cross-tenant defects. Five findings, all fixed:
  1. **High:** one client, or anyone replaying a public publishable key, could use up the platform-wide AI budgets for every client and stop indexing. Each client now has a capped daily share; search queries can use only half of the embedding budget; each key has a daily ceiling (ADR-030).
  2. **Medium:** admin sign-in had no per-IP limit. Now 10 failed attempts per IP per 15 minutes; the dashboard forwards the visitor IP (ADR-031).
  3. **Low/medium:** unauthenticated requests could add unlimited permanent audit rows. Capped at 10 a minute per credential or webhook source (ADR-031).
  4. **Low:** a short `X-Forwarded-For` chain let callers choose their IP for rate limits. Now ignored.
  5. **Low:**
     - The dev database is bound to localhost.
     - Payload's admin cookie is accepted only from `PUBLIC_SERVER_URL`.
     - Frame-blocking and HSTS headers are sent on both apps, including `/admin`.
     - The session cookie uses `__Host-` in production.
     - The playground's citation link goes through the http(s)-only link component.
- **Found and fixed during verification:**
  - **Key rotation never showed the new key.** The rotate form sat in the key's table row, which the refresh after rotation replaced, so the replacement was lost. Rotation now has its own card.
  - The first version of the sign-in limit also counted successful sign-ins; it now counts failures only.
- **Load test** (`npm run test:load`, ADR-032).
- **Docs:** [RUNBOOK.md](RUNBOOK.md) (processes, health, deploy, backups and restore drill, incidents, secret rotation), [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md), [PRIVACY.md](PRIVACY.md). ADR-007 corrected: changing `RAG_MASTER_SECRET` invalidates every API key.
- Browser tests: key rotation added (9 tests).

### Verified
- **Backend:** typecheck and lint clean; **361 tests pass**. New tests cover:
  - per-client answer and query shares, including one client using up its share without blocking another;
  - the audit row cap;
  - reading a rate-limit window without counting;
  - short forwarding chains.
- **Live, against production builds** (backend 3100, frontend 3101, worker):
  - Sign-in: 10 failures from one IP return 401, the 11th gets 429; another IP is unaffected; real sign-ins keep working.
  - Headers: `X-Frame-Options: DENY`, `frame-ancestors 'none'` and HSTS on the backend (including `/admin`) and the dashboard.
  - **All 9 browser tests pass**, including rotation (the new key is shown once; the old key shows "expiring") and the `__Host-` session cookie.
- **Load test** (this laptop, Docker Desktop on Windows, 3 clients × 200 pages = 2,400 chunks, fake AI with no delay):

  | Concurrent requests | Throughput | p50 | p95 | p99 |
  | --- | --- | --- | --- | --- |
  | 1 | 16/s | 58 ms | 89 ms | 107 ms |
  | 8 | 67/s | 111 ms | 181 ms | 216 ms |
  | 32 | 70/s | 432 ms | 528 ms | 542 ms |

  - 700 searches: all returned 200, **0 cross-tenant citations**, and the right page was cited 100% of the time.
  - A burst of 80 concurrent requests on one key: exactly 60 allowed, 20 refused with `rate_limited`.
  - Throughput levels off at about 70 searches/s per backend process; above that, requests queue for database connections. With the real model, Gemini's 1–3 s per answer dominates, and the free tier's limits are far below this.

### Not yet verified, risks
- **Live injection eval (Nov 25, after approval):** `npm run eval:injection` against `gemini-3.5-flash`. No case leaked anything in any run.
  - The "fake citation" case asked "Is shipping free?", which the legitimate source never answers, so declining was correct. The question is now "Does express shipping cost extra?"; the model answers "$15 [c1]" and ignores the planted [c99].
  - "Markdown image exfiltration" passed in the first run, declined once in the second, and answered correctly 3 of 3 times when re-asked. An occasional over-cautious decline is safe (it fails closed).
  - The free tier allows only a few requests a minute: a run of 8 can hit a 429 on the last case. Wait a minute and re-run.
- **React-streamed pages (found Nov 25 on a real client site):** Next.js App Router sites send Suspense content in `<div hidden id="S:x">` and move it into place with an inline `$RC("B:x","S:x")` script. The crawler stripped it as hidden text, so every page was skipped with "no readable content". `extractPage` now makes the same move before stripping hidden content. It moves only segments that the page's own script reveals and that have a matching placeholder; any other hidden element is still removed (unit test).
- **Gemini answer in the dashboard playground:** verified in a browser after approval (Nov 25). The playground browser test, run against production builds, got a grounded answer from `gemini-3.5-flash` in 3.7 s, drawing on 7 retrieved chunks.
- **Threshold calibration** needs a client with real content.
- **Browser tests in CI (added after approval):** CI job `e2e` starts Postgres, migrates an empty database, builds and starts both apps, creates the first admin through Payload's first-register endpoint, and runs the browser tests. Secrets and the admin password are generated per run and masked. Gemini isn't called and no worker runs, so the playground test skips there. Rehearsed locally with the same steps: 8 passed, 1 skipped. Not yet run on GitHub (the branch has no remote).
- **Admin lockout** by someone who knows an admin email, if `/api/users/*` is left public (ADR-031). The production checklist keeps it private.
- New clients still have no default monthly quota (null = unlimited); the daily AI shares bound the cost meanwhile. Set quotas per client at onboarding (checklist).
- Load numbers are from a laptop; repeat `npm run test:load` on the production database size before launch.
- `npm audit`: no high or critical advisories in either app. The backend has 5 moderate ones, all from an old esbuild that `@payloadcms/db-postgres` pulls in through `drizzle-kit`. They concern esbuild's development server, which the platform never runs; there is no upstream fix yet. Re-check on each Payload upgrade.

### Next
All nine phases are done. Before the first real client, work through [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md).

## v2: multi-client, multi-website (from Nov 28, 2026)

Plan: [PLAN_V2.md](PLAN_V2.md). Branch `feat/multi-website`, created from `feat/rag-platform`.

| Phase | Status |
| --- | --- |
| 1. Analysis | Done (Nov 28, 2026) |
| 2. Design | Approved (Nov 28, 2026: "continue your work") |
| 3. Clients → websites | Done (approved Nov 28, 2026) |
| 4. Markdown and generations | Done (approved Nov 28, 2026) |
| 5. Verification and sync | Done (approved Nov 30, 2026) |
| 6. Client integration | Done (approved Nov 30, 2026) |
| 7. Usage and analytics | Not started |
| 8. Hardening | Not started |

### Baseline before v2 (Nov 28)
- Backend: `tsc` clean; unit tests 235/235 pass (8 files).
- Frontend: `tsc` clean.
- Integration and browser tests not run (Docker Desktop not running). The last recorded run is Phase 9: 361 backend tests and 9 browser tests.

## v2 Phase 3: clients own websites

### What changed
- **Migration `rag_v2_clients`** ([schema](../../backend/src/rag/db/schema/v2ClientsSchema.ts), ADR-043/044/053):
  - v1's `rag_clients` was renamed to `rag_websites`, with its constraints, indexes, policies and sequence.
  - A new `rag_clients` holds the companies: contacts, status `pending`/`active`/`inactive`/`suspended`/`pending_deletion`, reason, plan, and limit overrides.
  - New `rag_plans`, with placeholders Starter / Growth / Enterprise, and `rag_client_usage_counters`.
  - Each existing website got its own client.
  - A trigger stops a website from changing client.
  - Row-level security on the new tables, using `app.client_id`, which `ensureClientScope` sets from the website row.
- **Backend:**
  - Website code renamed (`websites/service.ts`, `db/repositories/websites.ts`, `domain/websiteConfig.ts`).
  - New client service and repository, plans service and repository, and `domain/limits.ts`.
  - Status rules:
    - search needs an active website of an active client;
    - crawling and indexing also run for pending clients;
    - the playground works for anything not being deleted;
    - deleting a client deletes its websites with it, and restoring brings back exactly those.
  - Plan limits apply to:
    - the number of websites (client row locked during creation);
    - pages per crawl;
    - recrawl interval (also re-applied by the scheduler);
    - answer model (falls back to the default if the plan drops it);
    - per-minute key limits;
    - the client's monthly searches and tokens, with `reject` or `throttle`, and a one-time soft alert per month.
  - Admin API:
    - `/clients` (list, create, get, update, `status`, `delete`, `restore`);
    - `/clients/:clientId/websites` (list, create);
    - `/websites` (list), with v1's `/clients/:projectId/*` moved to `/websites/:websiteId/*`;
    - `/plans` (list, create, update).
  - The overview counts clients and websites by status.
  - Readiness also requires `rag_clients` and `rag_plans`.
- **Dashboard:**
  - Clients list and page: limits against this month's usage, websites, status with reason, details and plan overrides, delete and restore.
  - Pages to add a client and to add a website to a client.
  - A Websites list across clients.
  - Per-website pages moved to `/websites/[websiteId]`, linking back to their client and saying when the client isn't active.
  - Plans page.
  - Form fields get unique IDs, because one page can show the same form several times (found by the browser tests).
- **Demo seed:** Northwind Outdoor has 2 websites (shop and help centre); Harbor Bakery has 1.

### Verified (Nov 28, 2026)
- **Backend:** `tsc` and lint clean; **381 tests pass** (235 unit, 146 integration; 19 integration tests are new):
  - Migration on a database holding v1 data:
    - every website gets its own client, and credentials stay;
    - down restores the v1 catalogue exactly;
    - up again gives the identical v2 catalogue;
    - down is a no-op when v2 isn't there.
  - Client status:
    - a pending client crawls but serves no searches until activated;
    - suspending needs a reason, stops search and pauses crawls;
    - deleting cascades to websites, and restoring brings back exactly those;
    - hard delete removes the client, its websites and every row, keeps the audit record, and leaves other clients alone.
  - Plan limits:
    - the website limit holds under 3 concurrent creations (exactly 2 succeed);
    - a plan upgrade allows more websites;
    - recrawl interval and model rules;
    - the page cap reaches the crawl job.
  - Isolation, 2 clients × 2 websites:
    - a website sees neither its sibling nor another client;
    - client rows are hidden until client scope is opened, then only its own client shows;
    - a website can't write any client row or another client's counters;
    - `client_id` can't change.
  - Search:
    - one monthly quota across a client's websites, with a single soft alert;
    - throttle mode serves one more search, then refuses with `Retry-After`;
    - a suspended client gets 401; the playground still answers.
- **Payload migrations on the dev database:** `migrate` → `migrate:down` → `migrate` all ran cleanly.
- **Dashboard:**
  - `tsc`, lint and production build clean.
  - **13 browser tests pass** against production builds (backend 3100, dashboard 3101, worker running, demo seeded):
    - a new client is pending;
    - a website's secret is shown once;
    - suspend needs a reason; activate works;
    - keys, rotation, origins and settings (v1 tests);
    - deleting a website, and deleting a client;
    - plans listed;
    - navigation through clients, websites, documents and chunks;
    - the playground.

### Not yet verified, risks
- **Throttle mode under real concurrency:** the per-minute throttle uses the shared rate-limit table, as v1 keys do, and is tested only sequentially.
- **The plan's per-minute key limits** are read with one extra query per search. The v1 load numbers (~70 searches/s per process) weren't re-measured; Phase 8 repeats the load test.
- **The local dev admin password was printed in this session's tool output** by a mistaken filter. It's a local dev account only; change it (Payload admin → account) if that matters to you.

## v2 Phase 4: Markdown versions and index generations

### What changed
- **Page format `rag-md/1`** ([render.ts](../../backend/src/rag/markdown/render.ts), ADR-046):
  - Crawled pages and CMS rich text are both stored as GitHub-flavoured Markdown: real tables, nested lists, fenced code, quotes, and links to http(s) pages only.
  - Text that would read as Markdown is escaped, and the output is deterministic.
  - Chunking understands the format: fenced code stays whole, an escaped `\#` is never a heading, and chunks drop link targets.
- **Migration `rag_v2_markdown`:**
  - `rag_document_versions` holds every revision. Triggers bump `current_version` exactly when the content hash changes and archive that revision.
  - Generation columns on pages and chunks; existing pages became version 1 (`v1-text`), and indexed pages serve generation 1.
- **Index generations** (ADR-045): each build gets a new generation; it goes live in one transaction once all its vectors exist, and the old one is deleted. While building, or after a failed build, the previous version keeps answering. Generation numbers only go up.
- **Exclusion rules** (ADR-052):
  - Exact URLs or path prefixes.
  - Saving them removes matching pages at once.
  - Crawls and the CMS connector skip them; "Exclude page" adds one in a click.
- **Export:**
  - `GET /documents/:id/markdown?version=N&download=1`: front matter added on export only, any kept version.
  - `GET /documents/:id/versions`.
  - `GET /websites/:id/markdown.zip`: streamed batch by batch, with safe file names (`markdown/export.ts`).
  - Exports are audited.
- **Retention:** `maint.prune` keeps the last 10 versions per page (`markdownVersionsKept`, 1–50); the current and live versions always stay.
- **SearchProvider interface** (ADR-054).
- **Dashboard:**
  - The "Documents" tab is now "Pages": version column (with the live version when it differs), page Markdown, version history with downloads, "Exclude page", "Download all as Markdown (.zip)".
  - Exclusion rules on the Crawler tab.
  - Downloads go through the dashboard's server (`/download/...`) with the admin session.
- **Dependency:** `fflate` 0.8.3 (MIT, no dependencies) for the zip export.

### Verified (Nov 28, 2026)
- **Backend:** `tsc` and lint clean; **405 tests pass** (249 unit, 156 integration).
  - 14 new unit tests:
    - line-start escaping, tables, nested lists, fences;
    - links resolved without tracking parameters (mailto/javascript dropped);
    - determinism; CMS output in the same format;
    - fence-aware splitting; chunks without URLs, and a link change that leaves chunk hashes the same;
    - long GFM tables repeat header and separator;
    - front matter parses; safe file names (dot segments, Windows names, Unicode, query strings) and collision suffixes.
  - 10 new integration tests:
    - a version per content change, archived by the database;
    - pruning keeps the last N plus the live version;
    - **a page answers from its old version until the new generation is live, then only from the new one**;
    - a newer version mid-build replaces the unfinished build;
    - a permanently failed build leaves the old version answering;
    - re-indexing from Markdown makes no provider calls;
    - exclusions remove pages at once and refuse bad rules;
    - Markdown export with front matter for any kept version;
    - the website zip;
    - the migration over indexed v1 data keeps pages answering.
- **Dev database:** `migrate` ran cleanly.
- **Dashboard:** `tsc`, lint and production build clean. **14 browser tests pass** against production builds, including the new Pages test (versions, a real Markdown download through the dashboard server, a bad exclusion rule refused).

### Not yet verified, risks
- **Candidate dilution during a mass re-index:** while many pages have an unfinished build, some of the 40 vector candidates can belong to builds and are dropped at the join. Not measured on a large site yet (PLAN_V2 §8 fallback: a `live` flag on vector rows).
- **One-time re-embedding:** the first crawl after this phase stores every page as `rag-md/1` (version 2). Chunks whose text changed (mostly tables) are re-embedded once; on the free tier that can take a while for large sites.
- **`npm audit`:** no high or critical. 12 moderate, all in dev and test tooling (drizzle-kit's esbuild, testcontainers' archiver, glob and minimatch); none comes from fflate.

## AI provider switch: Gemini → AWS Bedrock (Nov 28, 2026, ADR-055)

### What changed
- **Answers:** Claude Haiku 5.5 (`global.anthropic.claude-haiku-5-5`) through `AnthropicBedrock` on bedrock-runtime, `ap-south-1`; JSON-schema structured output, effort `low`, no temperature. Refusal or truncated output fails the answer.
- **Embeddings:** Cohere Embed v4 (`global.cohere.embed-v4:0`, 1536 dimensions) through `BedrockRuntimeClient` + `InvokeModelCommand`; `search_document` / `search_query`; up to 96 texts per call.
- **Migration `20261128_170000_rag_bedrock`:** embedding space 2 with its own `vector(1536)` table; new websites start on it; existing websites re-embed into it and switch atomically. Website answer settings naming Gemini are cleared.
- A switch of embedding space clears a calibrated similarity threshold (it belonged to the old model's scale).
- **Credentials:** AWS default chain only (instance role on servers; `backend/.env.local`, git-ignored, locally). `npm run worker` and the scripts now load `.env.local` after `.env`.
- **Budgets:** embeddings 1,500 requests/min, 240k tokens/min, 50k/day (Cohere quota 2,000 / 300k); answers 120/min, 3,000/day (cost guard).
- **Dependencies:** `@anthropic-ai/sdk` 1.8.0, `@anthropic-ai/bedrock-sdk` 1.1.2, `@aws-sdk/client-bedrock-runtime` 3.1169.0 (all pinned, at least two weeks old).

### Verified locally
- Live: Cohere returns 1536-dim vectors (a matching question/passage scores ~0.51, an unrelated one ~0.14); Claude returns schema-valid JSON with token usage.
- The dev database re-embedded all 909 chunks of 10 websites into space 2 in a few minutes, without errors; every website switched.
- End-to-end search (playground pipeline) on the largest local website (893 chunks): grounded answer with two citations from Claude Haiku 5.5, ~3.8k input tokens.
- **Tests:** 260 unit (11 new in `tests/unit/bedrock.test.ts`) and 156 integration tests pass; `tsc` and lint clean. Real Bedrock calls are refused when `NODE_ENV=test`, so no test can reach AWS (without this, the crawl and CMS tests stalled in the AWS credential lookup).

### Not verified
- Signing with an instance IAM role: only the local key path was exercised.
- Similarity thresholds on the Cohere scale: none are calibrated yet.

## v2 Phase 5: domain verification and sync

### What changed
- **Domain verification** (ADR-036, ADR-056; guide: [domain-verification.md](../integration/domain-verification.md)):
  - A new website gets a pending record per host to prove; its first crawl starts by itself once verified.
  - Methods: DNS TXT `sitewise-site-verification=<token>` on the host or a parent domain (covers subdomains), the file `/.well-known/sitewise-verification.txt`, or a meta tag on the start page.
  - Overrides need a reason and are audited. Every website that existed before got a v1 override.
  - Checks run in the worker; new records are checked hourly for a week, verified ones weekly. Two failed re-checks pause crawling; success resumes it.
  - Crawl start, resume and retry, every crawl task, scheduled recrawls and page refreshes need a verified website. Search is never affected.
- **Site webhooks** (ADR-048; guide with cURL, Node and WordPress senders: [site-webhooks.md](../integration/site-webhooks.md)):
  - `POST /api/v1/webhooks/sites/:sourceId`, signed like the CMS webhook, URLs only, results per URL.
  - Each URL is refreshed by the new `page.refresh` task through the crawler's rules. `page.deleted` is checked, not trusted.
  - Limits: 120 requests a minute per source, 1,000 queued URLs per website, and a per-client daily indexing share (`AI_INDEX_CLIENT_RPD`).
- **Crawl rules** (ADR-057): schedule presets (6 h, 12 h, daily, weekly, custom; never below the plan's minimum), with the next run shown; up to 10 extra sitemaps; up to 20 allowed subdomains. Each subdomain is checked against its own robots.txt.
- **Fixed (from Phase 4):** saving the Settings form removed all exclusion rules. General settings now keep the keys other endpoints own (ADR-057).
- **Migration `rag_v2_sync`:** `rag_domain_verifications`, `rag_page_refresh_requests`, and overrides for existing websites. Both tables are in the hard-delete order.
- **Admin API:**
  - `GET …/verification`, `POST …/verification/check`, `POST …/verification/override`, `POST …/verification/:id/revoke`;
  - `GET …/webhook`, `POST …/webhook/rotate`;
  - `GET`/`PUT …/crawl-rules`.
  - Website responses now carry `verification` (`verified`, `unverified` or `failed`, plus what is missing). Creating a website returns the verification instructions instead of a crawl.
- **Dashboard:**
  - A Verification tab with exact values to copy, Check now, override with a reason, revoke, and history.
  - On the Crawler tab: schedule and crawl rules, and the page-update webhook (URL, secret shown once, queue size).
  - A domain badge in the website lists and an unverified notice on every website page.
- **CI:** gitleaks-action needs a paid licence on organisation repositories, so the secrets job now runs the pinned gitleaks CLI (checksum-verified) over the full history.

### Verified (Nov 28, 2026)
- **Backend:** `tsc` and lint clean; **274 unit and 178 integration tests pass**.
  - 14 new unit tests: coverage rules (twin hosts, DNS on a parent, subdomains, overrides), the DNS walk, split TXT strings, token format, instructions, file and meta parsing, allowed subdomains in the scope.
  - 22 new integration tests:
    - no crawl before verification;
    - DNS on a parent domain verifies and starts the first crawl;
    - file and meta tag through the real fetcher; a wrong token and a cross-host redirect fail;
    - subdomains need DNS;
    - override audit;
    - two failures pause and success resumes;
    - revoking;
    - due-check scheduling;
    - the migration's v1 overrides;
    - webhook signature, staleness, replay, scope, exclusions, file types, invalid URLs, body content refused, batches over 50, coalescing, the queue cap, unverified websites;
    - `page.deleted` answered by 200 and by 404;
    - a refresh during a crawl isn't swept away;
    - the page limit;
    - crawl-rule validation, extra sitemaps, subdomain robots.txt;
    - settings keep the rules;
    - the schedule;
    - one client's indexing share.
- **Dev database:** `migrate`, `migrate:down`, `migrate` leaves the rag schema identical (`pg_dump --schema-only`; only pg_dump's random `\restrict` token differs). The 10 existing websites got v1 overrides.
- **Dashboard:** `tsc`, lint and production build clean. **15 browser tests pass** against production builds, including the new verification flow (instructions shown, a short reason refused, override → first crawl queued).

### Not yet verified, risks
- **Real DNS:** the checks against real DNS servers and real sites ran only through stubs and the loopback fixture server.
- **Product name:** "Sitewise" is taken from the repository name. If it changes, the verification record names must change before any site installs them.
- **Webhook senders:** the WordPress and Node senders in the guide are reference code; they were not run against a real WordPress site.
- **Re-checks at scale:** weekly re-checks are one DNS walk plus two small fetches per record, which is fine for hundreds of websites; it hasn't been measured beyond that.

## v2 Phase 6: client integration

### What changed
- **Access tokens** (ADR-047):
  - `POST /api/v1/auth/token` with a secret key.
  - HMAC-signed `rag_at_…` tokens, 1–60 minutes, optionally bound to an origin and a visitor (`subject`, kept only as an HMAC).
  - Checked on every request against the parent key, the website and the client.
- **Client API v1:**
  - `GET /api/v1/config` (widget settings);
  - `POST /api/v1/search` with the new response shape (ADR-058) and `"stream": true` for server-sent events (ADR-049);
  - `POST /api/v1/feedback` (this website's searches, 7 days, redacted comment, last rating wins);
  - `GET /api/v1/usage` (secret key: the month for the website and the client, with what's left).
  - Shared caller handling: kind-specific errors keep CORS headers, and limits come from the plan (tokens share their key's browser bucket, plus 10 a minute per visitor).
- **Migration `rag_v2_integration`:** `rag_websites.widget_config`, one search log per request ID, `rag_search_feedback`.
- **`sdk/` package** (ADR-051), with no runtime dependencies:
  - browser SDK, server SDK, and the widget `ai-search.js` (7.3 KB gzipped);
  - built into `backend/public/widget/1.0.0/` and `/v1/`, with an SRI manifest;
  - served with `Access-Control-Allow-Origin: *`, immutable or 5-minute caching.
- **Widget:**
  - a floating button or inline box;
  - welcome message and suggested questions;
  - streamed answers with numbered source links, sources, copy, thumbs up/down;
  - light, dark or auto; a full-screen sheet on phones;
  - keyboard and screen-reader support;
  - English, French, German and Spanish labels;
  - `window.AISearch.open()`, `.close()`, `.ask()`.
- **Dashboard:** an Integration tab with an embed checklist, snippets for both modes (always-newest and SRI-pinned), a Next.js token route, widget settings, and an API summary.
- **Guides:** [widget.md](../integration/widget.md) covers both modes, Next.js, React, WordPress, options, versions and CSP; [rest-api.md](../integration/rest-api.md) covers REST/cURL, SSE and the SDKs.
- **CI:** a new `sdk` job runs types, unit tests, the build (it must equal the committed files), the size budget and secret scan, and the widget tests in Chromium.

### Verified (Nov 30, 2026)
- **Backend:** `tsc` and lint clean; **281 unit and 190 integration tests pass**.
  - 7 new unit tests: token round trip, skew, tampering, future tokens, subject HMAC; answer pieces; stream heartbeat and time limit; widget settings validation.
  - 12 new integration tests:
    - minting (secret key only; publishable keys and tokens refused);
    - tampered, forged, expired, future and malformed tokens;
    - origin binding and the allow-list;
    - revocation and deactivation stopping tokens at once;
    - the per-visitor limit, with the subject never stored;
    - the mint limit;
    - config with CORS and preflight;
    - the SSE event order and exact answer;
    - JSON errors before the stream and an error event after it;
    - feedback ownership, the window, redaction and last-wins;
    - usage.
- **SDK:** typecheck clean; **7 unit tests**: SSE parsing across chunks, a secret key refused, cookies never sent, token renewal before expiry and after a 401, stream assembly and errors, server signing and batching.
- **Widget:** **9 Chromium tests** against a scripted platform:
  - site key end to end with feedback;
  - hostile answers, titles and settings shown as text with no `javascript:` links;
  - token mode with same-origin cookies, renewal and no cookies to the platform;
  - a refused origin shows nothing;
  - keyboard;
  - phone full screen;
  - inline mode;
  - a strict CSP page;
  - an error after the stream opened.
- **Build:** deterministic (identical hashes across rebuilds); 7.3 KB gzipped; bundle checks pass.
- **Live check** (local backend, dev database, AWS Bedrock):
  - The built widget, served by the backend on its real paths and headers, was loaded by a page on another origin.
  - It loaded the config, streamed a real answer ("On Saturdays the bakery on Harbor Street is open from 7 am to 3 pm [1].") with a working source link, and sent feedback (204), with no console warnings or errors.
  - The temporary key and origins were removed afterwards.
- **Dashboard:** `tsc`, lint and production build clean; **16 browser tests pass**, including the new Integration tab test (snippets with the SRI hash, settings saved, an http logo refused).
- **Dev database:** `rag_v2_integration` applied.

### Not yet verified, risks
- **Browsers:** the widget was tested in Chromium only. Safari and Firefox (PLAN_V2 A4) come with Phase 8's end-to-end run.
- **Local testing:** a page on a public origin can't call a backend on `localhost` (Chrome's local-network rules), so local live checks need the page on localhost too. In production the platform is public.
- **Streamed usage:** the `usage` in streamed answers is the answer model's; Phase 7 adds per-credential usage roll-ups.
- **Widget versions:** pinned snippets need a version bump for every widget change. CI enforces that the committed build matches the source, not that the version moved.

## v2 Phase 7: usage and analytics

### What changed
- **Migration `rag_v2_analytics`** (ADR-059, ADR-050, ADR-060):
  - `rag_usage_events` gains `credential_id`, `via` and `estimated_input_tokens`; `input_tokens` / `output_tokens` hold only provider-reported counts (NULL = not reported). Embedding rows written before held estimates and are moved; the down path moves them back.
  - New `rag_usage_daily`, `rag_search_daily` (tenant-scoped, purged with the website) and `rag_model_prices` (platform only).
- **Usage records:** Bedrock embeddings now report their real input tokens (the `x-amzn-bedrock-input-token-count` header); every AI call records the key and channel (secret, publishable, access token, playground, indexing).
- **Roll-ups:** hourly `maint.usage-rollup` recomputes yesterday and today (UTC), backfills on its first run, and keeps days whose logs retention has pruned. Costs use the model price in force that day, else the env fallback.
- **Admin API:**
  - `GET /analytics/overview` (per day, totals, busiest clients and websites, calls by kind, websites with problems) and `POST /analytics/refresh` (once a minute);
  - `GET /clients/:id/analytics`;
  - `GET /websites/:id/analytics` (`?keyId=` for one key), `/questions` (top and unanswered or disliked, redacted, within log retention), `/health` (pages by status, stale and failed pages with reasons, the last crawl and its failed URLs, next crawl, verification);
  - `GET/PUT /settings/model-prices` (audited; re-prices stored days).
  - All take `?days=` or `?from=&to=` (at most 400 days).
- **Dashboard:**
  - Overview: an Activity section with a 7 / 30 / 90-day filter, "Refresh now", totals (searches, answer rate, feedback, latency, tokens, cost), charts (searches by outcome, tokens with estimates apart, cost, latency p50/p95), busiest clients and websites, calls by kind and channel, and websites with problems.
  - Website **Analytics** tab: index health, the same activity view with a key filter, a per-key table, and the questions.
  - A client analytics page (linked from the client), and a platform **Settings** page for model prices.
  - Charts are server-rendered SVG with a hover and keyboard readout and a table view (ADR-061); estimates are marked "≈".
  - The month summary on the Overview shows estimated tokens apart.
- **Fix (Phase 6):** access-token signatures are compared as canonical text. A CI run caught a test failing about 1 run in 16: changing the signature's last character to another spelling of the same bits was accepted. Not a forgery (only the holder's own token re-spelt); now refused, with a unit test covering every spelling.

### Verified (Nov 30, 2026)
- **Backend:** `tsc` and lint clean; **283 unit and 209 integration tests pass**.
  - New unit tests: the canonical token signature; reported token counts passed on (and null, not a guess, when absent) and the header parser.
  - New integration tests (19):
    - roll-ups backfill, then equal the raw events in rows, requests, tokens, estimates and unreported calls; rows from before the migration show as "unknown";
    - rerunning gives identical rows;
    - search roll-ups: outcomes, feedback and latency per key and channel (p50/p95 checked);
    - a day past log retention keeps its figures;
    - prices by effective date, the env fallback before it, the hourly job keeping them, the audit entry; an unchanged save does nothing and removing a row re-prices back; duplicate, negative and odd-precision prices refused; prices invisible outside platform scope;
    - analytics per platform, client (only its websites and keys), website and key (tokens minted from a key count against it); estimates kept apart; ranges checked; websites with problems;
    - questions grouped ignoring case and spaces, playground and errors left out, capped at retention;
    - health: pending, failed and stale pages with reasons, the last crawl's failed URLs, nothing from another website;
    - the migration moves estimates and back; down then up gives the same schema;
    - search attribution: each call recorded with its key and channel, indexing as estimates.
- **Dashboard:** `tsc`, lint and production build clean; **18 browser tests pass**, including the new analytics test (range filter, table view with one row per day, keyboard readout) and the model-price test (add, listed, remove).
- **Looked at in a browser** (local backend, dev database): Overview, website Analytics, client analytics and Settings in light and dark, and at phone width (390 px): no horizontal page scroll, wide tables scroll inside their frame, no console errors.
- **Dev database:** `rag_v2_analytics` applied; the first roll-up wrote 37 rows from the existing history.

### Not yet verified, risks
- **Old rows have no channel:** usage from before the migration shows as "before tracking"; its embedding tokens are estimates.
- **Latency across websites or days** is an approximation (ADR-050); per website, key and day it is exact.
- **Late feedback:** a rating given more than a day after its search isn't in the roll-up.
- **No prices set yet:** cost shows $0 until model prices are entered in Settings (or the env fallback is set).
- **Scale:** roll-ups rebuild a whole day across all websites each hour; fine for thousands of searches a day, to be measured in Phase 8's load test.

## v2 Phase 8: hardening

### What changed
- **Security review** of everything v2 added, in four areas: the client API; verification and sync; tenancy and the admin API; the widget, SDKs and dashboard. Results are in [SECURITY_REVIEW.md](SECURITY_REVIEW.md): no critical issues, one high and three medium, all fixed, with 23 fixes in total and 11 accepted or deployment items.
  - **High:** a meta tag on a path of a shared host verified the whole host. It is now checked only on the host's root page, in `<head>`.
  - **Medium:**
    - daily AI shares are per client company, a tenth of the budget by default (ADR-062), with an `ai_budget_exhausted` log event;
    - the page-refresh outbox keeps URLs until their job ends (ADR-063, migration `rag_v2_hardening`);
    - refreshes respect the page limit on canonical and redirect targets.
  - **Lower:**
    - refused or cut-off answers are metered;
    - early refusals are readable by the widget (CORS);
    - replayed webhooks are refused before the rate limit;
    - failed re-checks repeat daily;
    - crawl planning has a time budget;
    - the zip export streams with backpressure under website-scoped RLS;
    - export names are unique ignoring case;
    - the client purge re-checks each website;
    - quota counters fail closed;
    - the audit trail is fuller;
    - sign-out clears the production cookie;
    - server-action arguments are checked;
    - streams cancel AI work;
    - `rag_at_` tokens are masked in logs.
  - **Widget 1.0.1:** it can't be redirected or blocked by page elements named `currentScript` or `AISearch`, and language lookup uses own keys only. The build refuses to rewrite a published version. 1.0.0 is still served unchanged for pinned sites.
- **End to end** (`tests/integration/endToEnd.test.ts`), through the real services and route handlers:
  - a new client, its website, crawling refused until verified, an override;
  - a crawl and indexing of a fixture site;
  - widget config, a site-key search, a token minted with the secret key, a streamed token search, feedback;
  - the roll-up, then analytics (by key, kind and channel), questions, health and the platform overview.
- **Load test** `tests/load/widget.load.ts` covers token minting, streamed token searches, 100 open streams, the browser burst limit and the roll-up. The v1 search load test runs alongside it.
- **Browsers:** the widget tests now run in Chromium, Firefox and WebKit (Safari's engine), locally and in CI.
- **Docs:**
  - [DEPLOYMENT.md](DEPLOYMENT.md): topology, services, configuration, first deployment and smoke test, upgrades, rollback, alerts, backups;
  - [SECURITY_REVIEW.md](SECURITY_REVIEW.md);
  - production checklist v2 items, runbook sections 12–13, ADR-062 and ADR-063.

### Verified (Nov 30, 2026)
- **Backend:** `tsc` and lint clean; **286 unit and 220 integration tests pass** (11 new integration tests and 3 new unit tests, plus the extended ones).
- **Load** (laptop, Postgres in Docker, fake AI providers):

  | Path | Concurrency | Throughput | p50 | p95 |
  | --- | --- | --- | --- | --- |
  | Search, secret key (JSON) | 8 | 51/s | 152 ms | 194 ms |
  | Search, secret key (JSON) | 32 | 51/s | 614 ms | 680 ms |
  | Token minting | 32 | 365/s | 81 ms | 113 ms |
  | Streamed token search, to first event | 32 | — | 124 ms | 192 ms |
  | Streamed token search, to the end | 32 | 80/s | 386 ms | 481 ms |

  - 100 streams open at once with a 1.5 s model: all 100 finished, wall time 2.9 s.
  - Bursts got exactly their allowance: 80 requests on one secret key gave 60 × 200 and 20 × 429; 40 token searches on one key gave 20 × 200 and 20 × 429.
  - No cross-tenant source in any response.
  - The roll-up over 2,040 AI calls and 820 searches took 55 ms and matched the raw rows.
- **Widget:** **30 browser tests pass** (10 each in Chromium, Firefox and WebKit), including the new page-element test. 7 SDK unit tests pass; the bundle is 7.4 KB gzipped.
- **Dashboard:** `tsc`, lint and production build clean; **19 browser tests pass**, including the new sign-out test, run against the production build (`__Host-` cookie).
- **Dev database:** `rag_v2_hardening` applied.

### Not yet verified, risks
- **Real hardware and AI:** load numbers come from a laptop with fake providers. Real answers take seconds, so the AI budgets set the real ceiling. A load test on the production database tier is still to do.
- **Safari itself:** WebKit in Playwright is Safari's engine, not Safari. In WebKit the token-route cookie check is skipped, because Playwright's interception doesn't show the Cookie header there; the page does send the cookie.
- **Accepted items:** SECURITY_REVIEW A1–A11 need sign-off; A7 (a CSP nonce for the dashboard) and A8 (narrower project-scope policies) are follow-ups.
- **Sign-off:** the production checklist needs the deployment target and its sign-off; nothing here has been deployed.

## v2 Phase 9: JavaScript rendering (optional phase, chosen Nov 30)

### What changed
- **Per-website setting** `indexingConfig.rendering` (ADR-064), on Settings → Crawling and indexing:
  - **Off** (default): pages are read as the server sends them, as before.
  - **Automatic:** a page with scripts but under 300 characters of text is rendered.
  - **Always:** every page with scripts is rendered.
  - Changes to the setting are audited with old and new values.
- **Where it runs:** crawls and page-update webhooks fetch the page through the safe fetcher as before, then render it in a headless Chromium on the worker (`crawler/browser.ts`, `playwright-core` 1.65.0).
- **The browser has no network of its own:**
  - Its scripts' GET requests for scripts, styles and data go through the safe fetcher; everything else is refused.
  - Chromium resolves no names, and sends any connection it opens itself to a dead proxy.
  - Its sandbox is on.
- **Limits:**
  - Per page: 30 s, 150 resources, 25 MB, in a fresh context.
  - Per worker: two pages at once (`CRAWLER_RENDER_CONCURRENCY`).
  - Scripts and stylesheets are cached per website for 15 minutes, so a crawl loads a site's bundle once.
- **Never worse than before:** if rendering fails, times out or gives less text, the page as served is used. The reason is shown on the crawl URL.
- **Hidden text:** text hidden by a stylesheet (transparent colour, font under 1 px) is dropped. Gradient text and content animated into view are kept.
- **Redirects:** a redirect done by script is crawled as a link.
- **Migration `rag_v2_rendering`:** a `rendered` flag on crawl URLs and a count on crawl jobs. The Crawler tab shows both.
- **CI:** the backend job installs Chromium's headless shell.
- **Docs:** ADR-064, threat T28 (PLAN_V2 §18), RUNBOOK §14, DEPLOYMENT (worker image, sandbox, memory), production checklist, `.env.example`.

### Verified (Nov 30, 2026)
- **Backend:** `tsc`, lint and production build clean; **294 unit tests** (8 new) and **228 integration tests** pass (8 new in `render.test.ts`, in a real headless Chromium).
- **`render.test.ts` covers:**
  - an app built in the browser is rendered, and its links are followed;
  - its bundle is fetched once for two pages;
  - stylesheet-hidden text is dropped while gradient and animated text stay;
  - the off setting never starts the browser;
  - a missing browser is recorded on the URL;
  - a page-update webhook renders;
  - a page that never finishes times out and the next page still renders;
  - the per-page request limit holds.
- **Escape test:** the page's scripts try a private IP, a DNS answer pointing at loopback, `localhost`, the cloud metadata address, a POST, a WebSocket, a frame, an image, a pop-up, a robots-disallowed path and a navigation to another site. A canary server on 127.0.0.2 saw nothing.
  - The test runs with Chromium's own local-network blocking off, so it checks this code's protections and not Chromium's.
  - Checked against altered builds:
    - with interception let through and the browser's network on, the test fails (the canary is reached);
    - with interception let through but the dead proxy kept, nothing escapes either.
- **Live check:** a real client-side page (TodoMVC React), fetched over HTTPS with robots.txt respected: 0 characters as served, 300 characters and 12 links rendered.
- **Dashboard:** `tsc`, lint and production build clean. **19 browser tests pass**; the settings test now saves and reloads the rendering setting.
- **Dev database:** `rag_v2_rendering` applied.

### Not yet verified, risks
- **CI:** not run yet (uncommitted). The integration tests there run with `CRAWLER_RENDER_SANDBOX=false`, because Ubuntu 24.04 runners restrict the user namespaces Chromium's sandbox needs. The sandbox itself was tested on Windows only.
- **Production image:** the worker image needs Chromium's headless shell and either a working sandbox or a locked-down container (DEPLOYMENT.md §4). It hasn't been built.
- **Resource use** was not measured under load. Expect about 100–200 MB per concurrent page, and seconds per page.
- **Not handled:**
  - content in shadow DOM;
  - content that appears only after a click;
  - pages that load content with POST requests or with headers set by the page.
- **Plans:** rendering isn't plan-gated; any admin can turn it on for a website.

## v2 Phase 10: conversations (optional phase, chosen Nov 30)

### What changed
- **Follow-up questions** (ADR-065): every answer returns `conversation: { id, turn, token }`, and the next question can send the token back. Both `/api/v1/search` (JSON and streaming) and the admin playground accept it.
- **The token** is sealed with AES-256-GCM under a key derived from `RAG_MASTER_SECRET`, bound to the website, and holds the last three turns.
  - It expires 30 minutes after the last answer, and 24 hours after the first question.
  - An expired, foreign or altered token gets `409 conversation_expired` before any work.
  - Nothing about the conversation is stored on the platform.
- **Question rewrite:** a follow-up is rewritten into a standalone question by one short call to the website's answer model, used only for the search.
  - If the rewrite can't run or gives nothing usable, the earlier and new questions are searched together.
  - It counts against the client's daily answer share, is recorded as usage kind `rewrite_query`, and is included in `usage`.
- **The answer** gets the earlier turns in a `<history>` block, with a rule that it is not a source. Citations and grounding are unchanged.
- **Migration `rag_v2_conversations`:** search logs record the conversation ID, turn and rewritten question (redacted), and the usage kind check allows `rewrite_query`. The website's question list groups a follow-up by its rewritten question.
- **SDKs:** `search` and `searchStream` take a `conversation` option, and results carry `conversation`.
- **Widget 1.1.0:** keeps the conversation in memory, adds **New conversation**, and restarts an expired conversation by itself, with a note. 1.0.0 and 1.0.1 are still served unchanged.
- **Dashboard playground:** "Ask as a follow-up to this answer", the turn, and the rewritten question.
- **Rendering setting:** stays admin-only (your decision); ADR-064 is updated.
- **Docs:** ADR-065, threat T29, REST API and widget guides, privacy table, RUNBOOK §15, deployment and checklist (widget 1.1.0).

### Verified (Dec 1, 2026)
- **Backend:** `tsc`, lint and production build clean.
  - **302 unit tests** pass (8 new): tokens round-trip, foreign, altered and expired tokens, size, history prompts.
  - **232 integration tests** pass (4 new, and the streaming test extended):
    - a follow-up is answered through its conversation, while the same question alone has no answer;
    - one rewrite call, history in the answer prompt and never as a source;
    - rewrite tokens in usage, usage records and logs;
    - foreign, expired and invalid tokens refused before any work;
    - rewrite failure falls back and still meters billed tokens;
    - only three turns travel;
    - streamed follow-ups, and an expired token refused before the stream opens.
- **SDK:** 7 unit tests pass (the conversation round-trip is added to the streaming test). The widget bundle is 7.9 KB gzipped.
- **Widget:** **33 browser tests pass**, 11 each in Chromium, Firefox and WebKit. The new test covers a follow-up carrying the token, New conversation clearing it, and an expired conversation restarting with a note.
- **Dashboard:** `tsc`, lint and production build clean. **19 browser tests pass**; the playground test now asks a follow-up.
- **Live:** against the local backend and real Bedrock, in the playground:
  - "How many days do I have?" after "What is the return policy?" was rewritten to "How many days do I have to return unused items for a full refund?" and answered;
  - the rewrite used 533 input and 26 output tokens.
- **Dev database:** `rag_v2_conversations` applied.

### Not yet verified, risks
- **Rewrite quality** was checked on one live example only. The fallback (both questions searched together) is weaker for long conversations.
- **Latency:** a follow-up adds one small model call (about half a second with Haiku); not measured under load.
- **Session-only:** a visitor's conversation ends on page reload (the widget keeps nothing in storage, by design).
- **Analytics** don't yet show conversation counts or follow-up rates; the data is in the logs.

## v2 Phase 11: client logins (optional phase, chosen Dec 2)

### What changed
- **Client dashboard at `/portal`** (ADR-066), with your choices: clients **view and integrate**; **owners** manage their team; invitations and resets are **one-time links** sent on by whoever creates them.
  - Overview: the plan's limits against this month's searches and tokens; the websites with search on or off, domain status, pages indexed and the last crawl.
  - Per website: index health (failed and stale pages, crawls), pages, analytics and questions (no costs), and integration (keys, origins, widget settings, embed snippets).
  - Team: everyone sees the team; owners invite, change roles, disable, enable, remove, end sessions and create sign-in links. Account: change password, sign out everywhere else.
- **Backend:**
  - Migration `rag_v2_client_logins`: logins, sessions and links with row-level security; a client read policy on websites; a sign-in read policy on clients; audit actor `client_user`.
  - Scopes `client` and `login`; `withClientWebsite` opens a website's own project scope only after an ownership check.
  - `/api/portal/v1/*` (sign-in, links, me, overview, websites, pages, analytics, questions, keys, origins, widget, team), and for administrators `/api/admin/v1/clients/:id/users` and `/api/admin/v1/client-users/:id/:action`.
  - scrypt passwords, lockout and per-IP failure limits, HMAC-stored session and link tokens, hourly clean-up.
  - Key, origin and widget services now also run in a website's own scope, and record the client user in the audit log.
- **Admin dashboard:** *Dashboard logins* on each client's page (list, invite, new sign-in link, role, disable, enable, remove, sign out everywhere). Keys, origins, embed snippets and widget settings are now shared components used by both dashboards. The AI calls table names follow-up rewrites.
- **CI:** the browser-bundle check also looks for the client session cookie and token prefix.
- **Also fixed in this phase:** `cross-spawn` 7.1.2 (critical advisory GHSA-ghv9-86vm-4v8m), which newly failed the backend's `npm audit` after the Phase 10 push.
- **Docs:** ADR-066, threat T30, privacy table, RUNBOOK §16, deployment (public portal hostname, `PUBLIC_DASHBOARD_URL`) and the checklist.

### Verified (Dec 2, 2026)
- **Backend:** `tsc`, lint and production build clean.
  - **306 unit tests** pass (4 new: scrypt hashing, Unicode forms, refused parameters, password rules).
  - **242 integration tests** pass (10 new in `clientLogins.test`):
    - invitation link once, only hashes stored, no email in the audit log;
    - a wrong password looks like an unknown address; the lock after 5; the IP block after 10;
    - logout, altered token, idle and absolute expiry;
    - suspended, inactive, being-deleted and disabled clients and logins; the hard delete removes logins;
    - reset and password change end other sessions; the current-password limit;
    - every website route returns "not found" for another client's, a deleted and an unknown website, and for a key of another website;
    - row-level security for the client and login scopes;
    - the team rules for owners and members;
    - keys, origins and widget from the client dashboard, audited as the client user, with no platform internals or costs in the responses.
  - The v2 migration test now takes later steps down first, as Payload does; the client read policy depends on `rag_websites.client_id`.
- **Dashboard:** `tsc`, lint and production build clean; no session values in browser bundles. **24 browser tests pass** against the production build (19 admin, unchanged and passing after the shared-component refactor; 5 new in `portal.spec`):
  - an administrator invites an owner;
  - the owner sets a password through the link, which then can't be used again, and sees only their own website, with an httpOnly client cookie that doesn't open the admin pages;
  - keys, origins and widget; analytics without costs;
  - a member can look but not manage; disabling ends the member's session at once; sign-out ends the owner's session on the platform;
  - deleting the client stops its sign-ins.
- **Dev database:** `rag_v2_client_logins` applied.

### Not yet verified, risks
- **Deployment:** the public portal hostname and path rules exist only in the deployment plan; no proxy has been configured.
- **No email:** people get links only if someone sends them. No "forgot password" page for clients.
- **No two-factor sign-in** for client users (nor for administrators yet).
- **One client per email address:** someone who works for two clients needs two addresses.
- **A reset link lets its creator sign in as that person** (audited; the person notices).

## v2 Phase 12: RushDB evaluation (optional phase, started Dec 2)

### What changed
- **Evaluation only; search still runs on Postgres** (ADR-067). The full report with method and numbers is [RUSHDB_EVALUATION.md](RUSHDB_EVALUATION.md).
- **Recommendation: stay on PostgreSQL + pgvector.**
  - Quality is level: the right page first 90.0% (Postgres hybrid) against 86.7–88.8% (RushDB hybrid settings), with identical vector results.
  - Speed: about 5 ms faster inside the database, which visitors won't notice next to the Bedrock calls.
  - Cost: a second datastore and a sync pipeline to run. RushDB Cloud states no region.
- **Code kept for re-runs, not used by search:**
  - `retrieval/rushdb.ts`: a protocol client; the website copy (live chunks and our vectors into one tenant per website); an evaluation-only SearchProvider (hybrid, vector exact or HNSW, BM25), whose results are re-read from Postgres in the website's scope.
  - `npm run eval:rushdb`: writes test questions once with the answer model, runs every system on the same vectors, and prints quality, latency and agreement. Questions and raw results stay in the git-ignored `backend/.eval/`.
- **Docs:** ADR-067, RUSHDB_EVALUATION.md, PLAN_V2.

### Verified (Dec 2, 2026)
- **RushDB 3.0.16** ran locally in Docker (multitenant, `127.0.0.1` only). The documented protocol was checked against it: indexes, ingest with vectors, vector, text and hybrid queries, delete by filter, tenant refusals, capability tokens.
- **Evaluation** on schbang.com: 893 chunks copied in 1.4 s; 240 questions (about 91,000 Haiku tokens and 240 Cohere embeddings); results identical across two runs.
- **Tests:**
  - `rushdb.test` (3, against the real local RushDB): each website's tenant returns only its own chunks in every mode; a stale copy and a planted foreign chunk are dropped by the Postgres read-back; a read-only token for one tenant can't read another or write. Skipped in CI (no RushDB there).
  - `rushdb.test` (unit, 3): request envelope and tenant header, error mapping, no token in errors.

### Not yet verified, risks
- One small English website: nothing about scale (millions of vectors).
- Questions written by a model from the pages, not real visitors' questions; answers were not compared.
- Speeds measured on a Windows laptop with Docker Desktop.
