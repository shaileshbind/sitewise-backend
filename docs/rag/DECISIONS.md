# Architecture decisions

Short ADRs: context, options, choice, consequences. Newest decisions are appended; superseded ones say so.

---

## ADR-001: Separate `backend/` and `frontend/`, frontend as a BFF

- **Context:** The platform needs an admin dashboard and three API surfaces. The user asked for the backend and frontend to be separate folders.
- **Options:**
  1. One Next.js + Payload app.
  2. Two apps, with the browser calling the backend directly (CORS + cookies).
  3. Two apps, with the dashboard's server calling the backend (backend-for-frontend).
- **Choice:** Option 3. `frontend` keeps the admin's Payload token in an httpOnly, SameSite=Strict cookie on its own origin and forwards it server-to-server as `Authorization: JWT <token>`. The backend admin API ignores cookies.
- **Consequences:** The backend needs no CORS origins for admins, and a browser holding a Payload cookie can't be used for CSRF against the admin API. The two apps are deployed separately. The frontend validates every backend response with its own zod schemas.

## ADR-002: CMS ownership is Model B (per-client connector)

- **Context:** The platform is new, so there is no shared CMS holding client content. Clients run their own Payload instances.
- **Choice:**
  - Read-only REST connector per client: the token is stored encrypted and the base URL goes through SSRF checks.
  - A signed webhook that only enqueues a re-fetch.
  - Periodic reconciliation.
- **Consequences:** The platform's own Payload holds only admin users. Phase 5 builds the connector.

## ADR-003: Runtime and versions

- **Context:**
  - Payload 3.94.1 requires Node `>=26.13.1` on the 26 line, and the local machine runs 26.12.1.
  - Payload 3.91.0 runs on it, but its `@payloadcms/next` pulls in undici 7.x, which has one high-severity advisory group: TLS validation bypass, several denial-of-service issues, and cache poisoning.
- **Choice:**
  - Payload **3.93.0**: fixes the undici advisories; requires Node `^22.23.4 || >=24.22.1`, which the local 26.12.1 meets.
  - Next 16.4.6, React 19.2.6, npm.
  - vitest 4.1.12: earlier 4.x has a critical advisory affecting the UI server and mocker.
- **Consequences:** `npm audit` shows 0 high and 0 critical. The remaining moderate findings are in dev and build tooling only (drizzle-kit's bundled esbuild, testcontainers' archiver/glob). CI fails on high or above.

## ADR-004: Background jobs on pg-boss in a dedicated worker (Phase 4)

- **Context:** Crawls are long-running and must be fair across clients. The platform should add no new infrastructure.
- **Options:**
  1. Payload Jobs Queue.
  2. pg-boss on the existing Postgres.
  3. Redis-based queues.
- **Choice:** pg-boss in a separate long-running Node worker.
- **Consequences:**
  - The worker process (`npm run worker`) is deployed separately.
  - **[Phase 4]** pg-boss 12 limits concurrency per group across all workers (`group` + `groupConcurrency`). That provides per-project fairness directly, replacing the advisory-lock slots in the plan.
  - `crawl.page` uses a standard queue. Idempotency comes from the database (a task acts only on a URL still `pending`, under a row lock).
  - `crawl.plan` uses an exclusive queue keyed by crawl job.

## ADR-005: Tenant isolation in three layers

- **Context:** A single `WHERE project_id = ?` is one bug away from a cross-client leak.
- **Choice:**
  1. **Repository layer.** Queries run only through `ProjectDb` / `PlatformDb` handles, which only `withProjectTx(ctx)` / `withPlatformTx(adminCtx)` can create. The contexts are branded types built only from a verified credential or admin session. Every project-scoped statement still filters on `project_id`.
  2. **Database layer.** Row-level security is ENABLEd and FORCEd on every `rag_*` table that has a `project_id`. Policies read transaction-local settings (`set_config(..., true)`). Without settings, zero rows are visible. Composite foreign keys come with the child tables in later phases.
  3. **Vector retrieval (Phase 7).** The project filter goes inside the same SQL statement as the vector search.
- **Consequences:**
  - The app must connect as a role that is neither superuser nor BYPASSRLS; `/api/ready` fails otherwise.
  - The `platform` scope (admin and worker) can see all projects. ESLint forbids `withPlatformTx` in client-facing routes.
  - Every query runs in a short transaction, which also works with PgBouncer in transaction mode.

## ADR-006: Gemini `gemini-embedding-001` at 768 dimensions (Phase 6)

- **Choice:**
  - `vector(768)` with HNSW cosine. 3,072 dimensions exceeds the HNSW `vector` limit of 2,000.
  - Task types `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`.
  - One table per embedding space, so vectors from two models never mix.
  - **Gemini free tier for now**, at the user's choice. Its rate limits are low and Google may use submitted data, so this is documented in PRIVACY.md. Moving to the paid tier means enabling billing; no code changes.

## ADR-007: Credential hashing with HMAC-SHA-256 and an HKDF pepper

- **Context:** Credentials are 256-bit random secrets.
- **Choice:**
  - Store `HMAC-SHA-256(pepper_v, token)`, where `pepper_v = HKDF(RAG_MASTER_SECRET, "rag-credential-pepper-v<n>")`.
  - Look credentials up by a non-secret 12-character prefix and compare hashes in constant time.
  - For an unknown prefix, still compute a hash, so both paths take the same time.
- **Rejected:** bcrypt and argon2. They exist to slow guessing of low-entropy passwords, so they add only latency here.
- **Consequences:** A database leak alone doesn't allow offline verification. Every pepper version is derived from the current `RAG_MASTER_SECRET`, so changing that secret invalidates all existing keys; the stored pepper version only allows a future change of the derivation. Treat a master-secret change as "reissue every key" (RUNBOOK §6).

## ADR-008: AES-256-GCM for secrets we must read back

- **Choice:**
  - Random 96-bit IV, stored as `iv ‖ ciphertext ‖ tag`.
  - A key-version column beside each value.
  - Associated data = `project_id | table | column`, so ciphertext copied to another tenant or field fails to decrypt.
  - Key ring: `RAG_ENCRYPTION_KEY` (`v<n>:<base64>`) plus optional `RAG_ENCRYPTION_KEY_PREVIOUS` for rotation. This adds one variable to the original env list.
- **Consequences:** The first consumers (CMS tokens, client AI keys) arrive in Phases 5–6. The module is tested now.

## ADR-009: Rate limits in Postgres

- **Choice:** Fixed-window counters in an UNLOGGED table, one upsert per check, shared by every instance. No Redis.
- **Consequences:** Counters are lost on a database crash, which is acceptable. Old windows are pruned by a scheduled job (Phase 4).

## ADR-010 to ADR-012

These cover hybrid retrieval with RRF, no JavaScript rendering in v1, and the CMS-over-crawl precedence rule. They are as written in PLAN.md §14 and will be expanded in the phase that implements each.

## ADR-013: Audit logs outlive client deletion

- **Choice:**
  - `rag_audit_logs` has no foreign key to clients and is excluded from hard delete.
  - It is append-only: there are no UPDATE/DELETE policies, so row-level security exposes nothing to change, and a trigger rejects UPDATE, DELETE and TRUNCATE even for RLS-exempt roles.
  - Entries hold actions, IDs and prefixes, never secrets or content.
- **Consequences:** The "no rows remain" test covers every `rag_*` table with a `project_id` except the audit log. This is intentional and tested.

## ADR-014: Client IP from X-Forwarded-For with a trusted hop count

- **Context:** Next.js route handlers don't expose the socket address.
- **Choice:**
  - `RAG_TRUST_PROXY_HOPS` (default 1) selects the address appended by the outermost trusted proxy.
  - With 0, no IP is used: all requests share one per-IP bucket, and other limits still apply.
  - This adds one variable to the original env list.
- **Consequences:** It must match the deployment. Too high a value lets clients spoof their IP for rate limiting.

## ADR-015: Transactional outbox between the web app and the queue

- **Context:** Admin actions (start, resume, retry) must lead to queued work. Writing the database and enqueueing separately could leave one without the other.
- **Choice:**
  - Admin actions only change rows and set `rag_crawl_jobs.dispatch_requested_at`.
  - The worker's dispatcher (every 2 s) claims flagged jobs with `FOR UPDATE SKIP LOCKED` and enqueues inside the same transaction.
  - The web process has no queue connection.
- **Consequences:** Up to about 2 s of start-up latency. A duplicate enqueue is harmless; a failed enqueue rolls the claim back and is retried.

## ADR-016: Website document identity and removal

- **Document key:**
  - The in-scope `rel=canonical` URL, otherwise the final URL after redirects, in normalised form.
  - The `www.` and bare host forms are one site.
- **Removal:**
  - A page gone (404/410), marked `noindex`, or not found by a complete crawl is tombstoned at once (out of search).
  - It is deleted after `missThreshold` consecutive misses.
  - A crawl that hit its page cap (`frontier_truncated`) or was cancelled never counts misses, and neither do transient fetch failures.

## ADR-017: Ports (your choice)

- The backend runs on **3003** and the frontend on **3001** (changed by you from 3100/3101). Local Postgres stays on 5440.

## ADR-018: CMS connector details (Phase 5)

- **Pull, don't trust:**
  - The webhook body carries only collection, ID, operation and a random nonce; anything else is refused.
  - The worker re-reads every record from the CMS with the read-only key.
  - So a forged or replayed webhook can at most trigger a harmless re-read, and it is refused anyway (signature, window, nonce).
- **Publication rule:**
  - List requests filter `where[_status][equals]=published`; `draft=true` is never sent; single reads re-check `_status`.
  - Collections without drafts must be explicitly marked `publication: "always"`.
- **URLs:** record URLs come from an admin-set pattern and must be on the client's website. The URL is part of the content hash, so a slug change re-indexes and citations follow.
- **Precedence (ADR-012 implemented):** CMS over crawl, by canonical URL. The crawled copy is superseded (kept) and restored when the CMS record goes away or moves.
- **Removal safety:** reconciliation removes records the CMS no longer publishes, except when:
  - a page fetch failed (the run fails, nothing is removed), or
  - more than half of a source's documents (and more than 20) would go (held back, with a message to check the key's access).
- **Replays vs. genuine repeats:** two genuine events in the same second would have identical signatures, so the reference hook adds a random nonce per event. Senders without one still work but must not send the same event twice in one second.

## ADR-019: Chunking defaults

- **Sizes:** target 350, hard max 512, overlap 50 and minimum 40 estimated tokens. Blocks larger than the maximum are cut at the target size.
- **Why these sizes:** small enough that a chunk covers one sub-topic (precise citations, several sources fit the context budget), and well under the embedding input limit even with the heading path prepended.
- **Structure:** the heading path is embedded with the chunk (and stored separately for display). Overlap only within a section; a heading starts a fresh chunk.
- **Tokens:** estimated (about 3.6 characters per token for Latin text, one per CJK character) instead of adding a tokenizer dependency. It errs on the side of smaller chunks.

## ADR-020: Embedding pipeline

- **The document row is the indexing ledger** (`status`, `index_claimed_at`, `index_attempts`, `error`). No separate jobs table.
- **Chunks first, then vectors** batch by batch, each saved immediately. Resumable, and paid work is never repeated.
- **Reuse:** vectors are reused by content hash, within a document across re-indexes and within a client across pages. Never across clients, which would leak information about one client's content into another's index.
- **Global provider budget** in Postgres (requests per minute, tokens per minute, requests per day), defaulting to the Gemini free tier.
- **A missing provider key holds documents back** (`pending`) instead of failing them.

## ADR-021: Model change per client

- **New model:** a new embedding space (registry row plus its own vector table, created by a migration with `spaceTableSql`).
- **Per client:** re-embed in the background; vectors are written to both spaces for new documents meanwhile; switch `active_embedding_space` atomically when the counts match.
- **Retiring a space:** done by a migration after every client has switched (mark it `retired`, drop its table).

## ADR-022: Retrieval SQL shape, and keyword search under RLS

- **Query parameters inline.** The query vector and tsquery are written directly into each scan. Joining them in from a CTE disables the HNSW index; `EXPLAIN` showed a sequential scan over every client's vectors before the fix.
- **Measured plans:** HNSW with iterative scan for a large client; project index plus exact sort for a small one. See RETRIEVAL.md.
- **Keyword search keeps RLS.** Under row-level security, PostgreSQL uses an index only for `LEAKPROOF` operators, and full-text `@@` isn't one, so the GIN index isn't used. Cost is linear in one client's chunk count (~11 ms for 20k chunks).
- **Rejected:** marking `ts_match_vq` leakproof (superuser, system catalogs) and bypassing RLS for keyword search (weakens isolation).
- **Revisit** if a single client grows past several hundred thousand chunks: per-client partitioning would bound the scan without loosening isolation.

## ADR-023: Grounded answers, server-built citations, fail closed

- The model returns `{answerable, answer, cited_ids}` as JSON.
- The server keeps only citations of ids it actually supplied, maps them to stored titles and URLs, strips every URL, image and HTML tag from the text, and returns a fixed "not enough information" reply for anything malformed, unanswerable or uncited.
- No streaming until the same checks can run incrementally.

## ADR-024: Similarity threshold off until calibrated

- A guessed number would either block real answers or let irrelevant context through, so the build prompt asks for calibration instead.
- `npm run calibrate` measures each client's separation on 30–50 labelled questions and suggests the value. Until then, the grounding rules (ADR-023) decide.

## ADR-025: Free-tier economy

- No generation call when retrieval finds nothing relevant or the best match is under the threshold.
- A platform-wide generation budget (`AI_CHAT_RPM` / `AI_CHAT_RPD`, default 10 / 20) returns `503` with `Retry-After` instead of letting the provider reject requests.
- A search we fail isn't charged to the client's quota.

## ADR-026: Dashboard built on server components and server actions (Phase 8)

- Every page is a server component that calls the backend with the admin's token from the httpOnly cookie; every change is a server action. The browser never sees a token, the backend URL or a raw backend response.
- Backend responses are checked against zod schemas before rendering, so a backend change fails loudly instead of rendering wrong data.
- One-time secrets (API keys, webhook secrets) exist only in the response of the action that created them and in that form's state. A reload loses them by design.
- No UI library: one stylesheet with light and dark themes. Fewer dependencies to audit.
- Destructive actions need a typed confirmation (deleting a client, disconnecting a CMS) or a browser confirm (revoking a key, deactivating a client, rotating a webhook secret).

## ADR-027: Forms keep what the admin typed when an action fails

- React 19 resets a form's uncontrolled fields after every action, including failed ones, so a validation error wiped the input. The browser tests found this.
- Action forms now submit through a transition (`submitKeepingValues`), which skips the reset; the `action` attribute stays as the no-JavaScript fallback.

## ADR-028: Playwright for browser tests (frontend dev dependency)

- Only a real browser exercises server actions, `useActionState`, confirm dialogs and one-time secrets together.
- `@playwright/test` 1.65.0, pinned, Chromium only; one dependency of its own; nothing ships to production.
- The tests run against servers that are already up and read the admin account from `E2E_ADMIN_EMAIL` / `E2E_ADMIN_PASSWORD`, never from the repository.

## ADR-029: Cost estimate from configured prices

- Cost estimates use `AI_PRICE_INPUT_PER_1M` / `AI_PRICE_OUTPUT_PER_1M` (default 0, the free tier) rather than a hard-coded price list that would go stale.

## ADR-030: Each client gets a capped share of the AI budgets (Phase 9)

- **Problem (security review):** the embedding and answer budgets were platform-wide only. A publishable key is public by design, so anyone could replay one client's key and use up the day's budget for every client, and stop indexing too.
- **Choice:**
  - Answers: one client may use at most `AI_CHAT_PROJECT_RPD` a day (default half of `AI_CHAT_RPD`). **[v2 Phase 8: per client company, a tenth by default; ADR-062]**
  - Query embeddings: one client at most `AI_QUERY_PROJECT_RPD` (default a quarter of `AI_EMBED_RPD`), and all search queries together at most half of it. The other half is kept for indexing. **[ADR-062]**
  - Each key also has a daily ceiling: 2,000 searches for publishable keys, 20,000 for secret keys.
- **Consequences:** with the free-tier defaults, one client can answer at most 10 questions a day. Raise the budgets with billing. Refused attempts still count toward the window (fixed-window counters), which errs on the safe side.

## ADR-031: Sign-in limits and capped audit writes for refused requests (Phase 9)

- **Sign-in:** a static route `/api/users/login` sits in front of Payload's catch-all. It refuses an IP after 10 *failed* attempts in 15 minutes; successful sign-ins don't count, so an office behind one IP isn't blocked. The dashboard forwards the visitor's IP (`TRUST_PROXY_HOPS`). Payload's own lockout (5 failures, 15 minutes per account) stays as the backstop against distributed guessing.
- **Residual risk:** someone who knows an admin's email can still lock that account for 15 minutes if the sign-in endpoint is public. Production keeps `/api/users/*` and `/admin` off the public hostname (PRODUCTION_CHECKLIST).
- **Audit rows** for refused requests (wrong key secret, bad webhook signature) can never be deleted, so each credential or webhook source adds at most 10 a minute; further refusals go only to the log. The webhook's per-source rate limit stays *after* the signature check, so forged requests can't use up a genuine CMS's allowance.
- **Client IP:** an `X-Forwarded-For` chain shorter than the trusted hop count is ignored entirely; before, its left-most (caller-controlled) entry was used.

## ADR-032: Load test inside the test runner, no new tool (Phase 9)

- `npm run test:load` is an opt-in vitest project. It reuses the integration setup (disposable pgvector database), calls the real search route handler, and replaces the AI providers with fakes (optional fixed delay `LOAD_MODEL_MS`).
- **Measures what the platform owns:** key lookup, rate limits, quota, hybrid SQL, prompt building, answer validation and logging. Gemini's latency is excluded and no quota is spent.
- **Rejected:** k6 or autocannon against a running server. They would need fake providers inside a production build, or would spend real quota. They're also another tool to install.


---

# v2: multi-client, multi-website ([PLAN_V2.md](PLAN_V2.md))

## ADR-033 to ADR-042: the ten v2 defaults (accepted Nov 28, 2026)

Accepted with "continue" on Nov 28; reasons in PLAN_V2 §1 and the Phase 1 analysis.
1. v2 is built here, on `feat/multi-website`.
2. The v1 crawler stays; JavaScript rendering is the optional Phase 9 (no Crawlee).
3. Client and website records stay in SQL with row-level security; Payload holds logins only.
4. Domain verification comes before the first crawl, with an audited admin override (Phase 5).
5. Browsers use a publishable site key or a short-lived access token (Phase 6).
6. Chunk defaults stay 350/512/50 (ADR-019).
7. Streaming sends only checked answers (Phase 6).
8. Markdown versions are kept in Postgres, last 10 per page (Phase 4).
9. The dashboard keeps its plain CSS; charts are server-rendered SVG.
10. There are three editable placeholder plans.

## ADR-043: Clients own websites; v1's table is renamed, not rebuilt (Phase 3)

- **Context:** v1 had one website per client, keyed by `project_id` in every table, policy and composite foreign key.
- **Choice:**
  - `rag_clients` was renamed to `rag_websites`, with its constraints, indexes, policies and sequence. A new `rag_clients` (the companies) sits above it, with `rag_plans` and `rag_client_usage_counters`.
  - `project_id` stays the website's ID and the tenant key; the API calls it `websiteId`.
  - Each existing website was given a client of its own (same name and contact, Starter plan).
  - Website contact columns stay as the site's technical contact, so no column is dropped.
- **Rejected:** a `website_id` column beside `project_id` in every table (two keys meaning the same thing).
- **Consequences:**
  - The down path restores the v1 schema exactly; a test compares the full catalogue.
  - Client status gates search (`active` only), while indexing also runs for `pending` clients.
  - A trigger stops a website's `client_id` from ever changing.

## ADR-044: Client scope comes from the website row (Phase 3)

- **Choice:**
  - Client-level rows are readable only with `app.client_id` set.
  - `ensureClientScope(db)` sets it inside a website's transaction, from that website's own row. No request value can choose it.
  - Platform scope sees every client. The pre-authentication scope may read clients; nothing outside platform scope may write them.
- **Consequences:**
  - Sibling websites of one client stay isolated from each other. They share only the client's own row and its quota counters.
  - Forgetting `ensureClientScope` shows nothing, so the failure is safe.

## ADR-053: Plans and limits (Phase 3)

- **Effective limit:** the client's override if set, otherwise the plan's value. NULL means unlimited. An override can change a plan's number but can't remove the limit; use a plan without it for that.
- **Where limits are checked:**
  - website creation, with the client row locked so concurrent creations can't overrun the limit;
  - crawl page caps;
  - recrawl interval and answer model when settings are saved; the scheduler and the search path re-apply them, so a plan change takes effect without editing websites;
  - per-minute key limits;
  - the client's monthly searches and tokens.
- **Over the monthly quota:** `reject` returns 429 `quota_exceeded`; `throttle` keeps serving a few searches a minute, then refuses.

## ADR-045: Index generations with an atomic swap per page (Phase 4)

- **Context:** in v1, a changed page went to `pending` and its chunks were deleted before the new ones existed, so it dropped out of search until re-indexing finished. That could take hours on the free-tier budget.
- **Choice:**
  - Each build writes its chunks under a new `generation`; search reads only the page's `live_generation`.
  - When every vector of the build exists, one transaction makes it live and deletes the other generations.
  - A newer version arriving mid-build discards the unfinished build at its next run. Vectors are reused by content hash, so unchanged chunks cost no provider call.
  - Generation numbers only go up, so a stale task can never take a new build for its own.
- **Consequences:**
  - Search keeps answering from the previous version while a page is `pending` or after a build `failed`; the Pages tab shows it as stale.
  - To remove content urgently, use an exclusion rule (ADR-052).

## ADR-046: Markdown is the stored page text; versions are kept by the database (Phase 4)

- **Format:** pages are stored as `rag-md/1` (GitHub-flavoured Markdown; rules in `markdown/render.ts`). Crawled pages and CMS records share one renderer.
- **Hashing:**
  - Front matter is added only on export, so timestamps never create versions.
  - Chunks drop link targets (`[text](url)` becomes `text`), so URLs never reach prompts or embeddings, and a changed link alone doesn't re-embed anything.
- **Versions:** two triggers on `rag_documents` bump `current_version` exactly when the content hash changes and archive that revision in `rag_document_versions`. No code path can forget a version.
- **Retention:** the last 10 versions per page are kept (per-website setting); the current and live versions always stay. Pruned hourly.
- **Consequences:** v1 text is version 1 with format `v1-text`. The next crawl stores each page as `rag-md/1` (version 2), which re-embeds only the chunks whose text changed (mostly tables).

## ADR-052: Exclusion rules remove a page from search at once (Phase 4)

- **Rules:** exact page URLs or path prefixes (`/careers/`), in `indexing_config.excludePatterns`, at most 100.
- **Effect:**
  - Saving rules deletes matching pages with their versions and chunks.
  - Crawls skip matching URLs; CMS records that match are not indexed.
  - Removing a rule brings its pages back on the next crawl.
- **Rejected:** a per-page "hidden" flag, which the next crawl would have to remember and could revive.

## ADR-054: Search goes through a SearchProvider interface (Phase 4)

- `retrieval/provider.ts`; today `pgHybridSearchProvider` wraps the v1 hybrid SQL.
- A future store (for example RushDB, optional Phase 12) must meet the same contract: only the context website's live chunks.

## ADR-055: AWS Bedrock replaces Gemini for embeddings and answers

- **Context:** the client asked to stop using Gemini. The models are provided through the company's AWS account in `ap-south-1`.
- **Choice:**
  - Answers: Claude Haiku 5.5 (`global.anthropic.claude-haiku-5-5`) through `AnthropicBedrock` on the bedrock-runtime endpoint (not Mantle). Structured output (`output_config.format` JSON schema) replaces Gemini's response schema; effort `low`; no temperature (Haiku 5.5 rejects non-default sampling values). Refusals and truncated output fail the answer instead of being parsed.
  - Embeddings: Cohere Embed v4 (`global.cohere.embed-v4:0`) at 1536 dimensions, `search_document` for chunks and `search_query` for questions, up to 96 texts per call. Stored as embedding space 2, its own `vector(1536)` table with an HNSW index (within pgvector's 2,000-dimension HNSW limit).
  - Credentials only from the AWS default chain: instance roles on servers, a git-ignored `.env.local` locally. The code reads no AWS key.
  - New websites start on space 2; existing ones re-embed through the ADR-021 model-change path and switch atomically. A website's chat model saved for Gemini is ignored (migration clears it).
  - Budgets default to the Bedrock quotas with headroom (embeddings) and to a cost guard (answers).
- **Consequences:**
  - Requests are processed wherever AWS global routing sends them (PRIVACY.md). If a client refuses, questions must be redacted before the model call.
  - Similarity scores are on a different scale from Gemini's (a relevant pair scored about 0.5 in the first live check), so calibrated thresholds are cleared at the switch and must be re-measured.
  - The Gemini code stays as a second provider (`AI_ANSWER_PROVIDER` / `AI_EMBEDDING_PROVIDER=gemini`) until space 1 is retired.

## ADR-048: Site webhooks reuse the CMS signing scheme and never trust the body (Phase 5)

- **Choice:**
  - `POST /api/v1/webhooks/sites/:sourceId`, where `sourceId` is the public ID of the website's own content source. Signed exactly like the CMS webhook (ADR-018): `X-Rag-Timestamp`, `X-Rag-Signature: v1=HMAC-SHA-256(secret, timestamp.body)`, ±300 s, each signature once (`rag_webhook_nonces`). The secret is encrypted on the source row and shown once.
  - The body names URLs and events only, up to 50 per request and 8 KB, with no other fields. Each URL is canonicalised and checked against the website's scope, its exclusion rules and file types; the result is reported per URL.
  - Accepted URLs go to a per-URL outbox (`rag_page_refresh_requests`), so repeats coalesce. The `page.refresh` task fetches the page itself through the crawler's path: robots.txt cached 10 minutes per site, the per-host politeness limit shared with crawls, a conditional request, then the crawler's extract → Markdown → store.
  - `page.deleted` is checked: 404, 410 or noindex tombstones the page at once; a 200 is an update.
- **Limits:**
  - per IP before the signature check;
  - 120 a minute per source after it;
  - at most 1,000 queued URLs per website (the whole request is refused with 429, so it can be resent);
  - a new URL counts against the website's page limit;
  - each client gets a daily share of the indexing embedding budget (`AI_INDEX_CLIENT_RPD`, default half of `AI_EMBED_RPD`), as ADR-030 does for queries. A model change's re-embedding doesn't count.
- **Consequences:**
  - A refresh during a crawl is safe. The page counts as seen by the unfinished crawl, so that crawl's end-of-run sweep doesn't tombstone it.
  - A leaked webhook secret lets someone ask us to re-fetch pages of that site, nothing more.
- **Rejected:** accepting page content in the webhook. That would put whatever the sender claims into search, bypassing robots, scope and the extraction rules.

## ADR-056: Domain verification records, names and checks (Phase 5)

- **Records:** one row per website and host (`rag_domain_verifications`), at most one live (pending, verified or failed) per host; revoked rows stay as history.
  - Required: the website's host, each allowed subdomain, and `*.<site>` when every subdomain is crawled.
  - `*.<site>` can only be proven by DNS (or an override).
- **Names (product name "Sitewise", taken from the repository name; PLAN_V2 Q1):**
  - DNS TXT `sitewise-site-verification=<token>`;
  - file `/.well-known/sitewise-verification.txt`;
  - meta tag `sitewise-site-verification`.
  - Site owners install these, so they must not change later. API key prefixes (`rag_sk_`, `rag_pk_`), the crawler's user agent and the widget global are unchanged until the name is confirmed.
- **What a record covers:**
  - DNS: the domain where the TXT record was found and everything below it.
  - File or meta tag: that host, and its `www.`/bare twin, as the crawler treats them as one site.
  - Override: the whole configured scope.
- **Checks:**
  - Run in the worker (`domain.verify`), never in a web request. A check tries every method, the record's own first.
  - DNS uses node:dns with a 5 s timeout per name, walking up to the last two labels (the token is random, so a shared parent can't hold it).
  - The file and meta tag are fetched through the SSRF-pinned fetcher, limited to that host.
- **Schedule (`maint.verify-domains`, hourly):**
  - new pending records are checked every hour for their first week, so the first crawl can start without anyone clicking;
  - verified records are re-checked weekly; failed records daily;
  - overrides are never checked.
  - The plan said daily; it is hourly so new records are noticed quickly.
- **Failure:**
  - two failed re-checks in a row fail the record, pause the unfinished crawl (`Paused: domain ownership is not verified`) and add an audit entry;
  - search keeps working;
  - when the website is verified again, a crawl paused for this reason resumes.
- **Override:** a reason of 10–500 characters, audited, covers subdomains. Websites that existed before this phase got one in the migration ("Created before ownership verification existed (v1)").
- **Gate:** crawl start, resume and retry, every crawl task, scheduled recrawls and page refreshes. CMS syncs are not gated: the client's own read-only API key already proves access to that content.

## ADR-057: General settings don't overwrite rules other endpoints own (Phase 5)

- **Context:** a defect from Phase 4. The Settings form sent `indexingConfig` without `excludePatterns`, and the update replaced the whole JSON, so saving settings silently removed every exclusion rule. Excluded pages would have come back with the next crawl.
- **Choice:**
  - Exclusion rules (`PUT …/exclusions`) and crawl rules (`PUT …/crawl-rules`: schedule, extra sitemaps, allowed subdomains) have their own endpoints, which validate them and apply side effects (page removal, verification records).
  - A general settings update keeps those keys and the schedule when it doesn't send them, and refuses requests that try to set the rule keys.
  - The dashboard's schedule moved from Settings to the Crawler tab.
- **Allowed subdomains:** exact hosts below the website's host, up to 20. They join the crawl scope; each page on another host of the scope is checked against that host's own robots.txt (this also corrects subdomain crawling, which used the seed host's rules).
- **Extra sitemaps:** up to 10, inside the scope, read at the start of every crawl.

## ADR-047: HMAC access tokens without a JWT library (Phase 6)

- **Format:** `rag_at_<base64url(payload)>.<base64url(HMAC-SHA-256(K, "rag_at_" + payload64))>`, with K = HKDF-SHA-256(`RAG_MASTER_SECRET`, "rag-access-token-v1").
  - There is no header and no algorithm field, so nothing can be downgraded.
  - Payload: `{ v, wid, cid, kid, scp, iat, exp, jti, org?, sub? }`.
- **Lifetime:** 60–3600 s, default 600.
- **Minting:** `POST /api/v1/auth/token`, with a secret key only, 120 a minute per key.
- **Verification on every request**, in this order:
  1. strict pattern;
  2. constant-time signature check, compared as the canonical base64url text (Phase 7 fix: decoding first accepted up to four spellings of one signature, because the last character carries two unused bits);
  3. strict schema;
  4. expiry with 60 s of skew (a future `iat`, or a lifetime over an hour, is refused);
  5. the parent secret key is live, and the website and client are active. Revoking the key or deactivating either stops every token at the next request.
  6. origin: a bound token (`org`) only from that origin, and any browser origin must be on the allow-list.
- **Privacy:** `sub` is an HMAC of the caller's end-user ID (a separate derived key), used only for a per-visitor limit of 10 searches a minute. The token is never stored or logged; its `jti` is.
- **Limits:** token searches share the parent key's browser bucket.
- **Rotation:** changing `RAG_MASTER_SECRET` voids every token (and every key, ADR-012).
- **Rejected:** JWT (algorithm confusion, a dependency), and stored tokens (a table write per page view).

## ADR-049: Streaming sends only checked text (Phase 6)

- **Choice:**
  - `"stream": true` answers with server-sent events. The answer is generated and validated exactly as for JSON (ADR-023), then sent in pieces of a few words.
  - The early events are progress (`status: retrieving / generating`).
  - The stream opens only when the search emits its first event, so authentication, rate-limit, quota and validation errors are ordinary JSON.
  - A failure after that is an `error` event.
  - A heartbeat comment every 15 s, `X-Accel-Buffering: no`, and a 60 s limit.
- **Consequence:** the first word isn't faster than the JSON answer; the visitor sees progress and the answer appears progressively.
- **Rejected:** streaming raw model tokens. They can contain uncited claims, injected links or markup that the final checks would remove.

## ADR-051: One sdk/ package for the browser SDK, server SDK and widget (Phase 6)

- **Package:** `sdk/` is TypeScript with no runtime dependencies, built by esbuild 0.28.2:
  - `browser.js`: config, search, streamed search with token renewal, feedback;
  - `server.js`: access tokens, search, usage, and signed page webhooks;
  - `ai-search.js`: the widget, an IIFE bundled from the browser SDK.
- **Serving:**
  - The build writes into `backend/public/widget/<version>/` (immutable, a year's cache) and `/widget/v1/` (a 5-minute alias), plus `manifest.json` with the SRI hash shown in the dashboard. Both paths send `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`.
  - The built files are committed. CI rebuilds and fails if they differ from the source, and `.gitattributes` keeps their bytes exact for the SRI hash. Every change to what ships needs a version bump.
- **Widget security:**
  - shadow DOM;
  - text-only rendering;
  - `[cN]` links only to cited sources' http(s) URLs, with `rel="noopener noreferrer nofollow"`;
  - no cookies (`credentials: 'omit'` to the platform), no storage;
  - token renewal 60 s before expiry and once after a 401;
  - constructed stylesheets, so a strict `style-src` needs no change;
  - the SDK throws on a `rag_sk_` key.
- **CI checks:** a 25 KB gzipped budget (7.3 KB today) and a scan of browser bundles for secrets, `process.env`, Node modules and storage APIs.
- **Publishing:** not on npm (PLAN_V2 Q2); the SDK files are served next to the widget, with `.d.ts` types.

## ADR-058: The client-facing search response changes shape (Phase 6)

- **Change:**
  - `POST /api/v1/search` now returns `{ requestId, answer, insufficientContext, sources[{ id, pageId, title, url, snippet, similarity }], usage }` (PLAN_V2 §11).
  - It replaces v1's `{ grounded, citations }`. No external callers existed, so there is no compatibility layer.
- **Usage:** the answer model's provider-reported tokens. The query embedding is metered for quotas but not reported here.
- **CORS:** `GET` is now allowed, and responses expose `X-Request-Id` and `Retry-After` to browsers.
- **Feedback:** `rag_search_feedback`, one rating per search, the last one wins; comments are redacted, and it cascades with the search log's retention. One log row per request ID is enforced by a unique index.

## ADR-050: Analytics come from daily roll-ups (Phase 7)

- **Tables:** `rag_usage_daily` (per website, UTC day, kind, provider, model, key and channel) and `rag_search_daily` (per website, day, key and channel: outcomes, feedback, latency p50/p95). Both carry `client_id` for client analytics and are tenant-scoped like every per-website table.
- **Job:** `maint.usage-rollup` runs hourly (minute 12) and recomputes yesterday and today. A day is deleted and rebuilt under a per-day advisory lock, so a rerun, an overlap with the admin "Refresh now" (`POST /analytics/refresh`, once a minute) or a crash mid-way is harmless. The first run after the migration backfills every day that has raw rows (at most 400).
- **Retention:** search roll-ups only rebuild a day whose logs still cover it entirely; once log retention has pruned part of a day, the figures computed while the logs existed stay. Charts therefore outlive the 30-day query logs. Feedback given more than a day after the search isn't counted.
- **Latency over several websites, keys or days** is the search-weighted average of the daily percentiles: exact for one website, key and channel on one day, an approximation otherwise.
- **Questions** (top and unanswered) come from the redacted logs directly, so they only reach back as far as log retention; the admin playground is left out.
- **Rejected:** querying raw events for every chart (slow at volume, and gone after retention); a materialised view (refreshes the whole table, can't keep pruned days).

## ADR-059: Usage records keep reported and estimated tokens apart (Phase 7)

- **Columns:** `rag_usage_events.input_tokens` / `output_tokens` hold only what the provider reported (NULL = not reported); our own estimate goes in `estimated_input_tokens`. v1 embedding rows held estimates, so the migration moves them (the down path moves them back).
- **Bedrock:** Cohere embeddings report their input tokens in the `x-amzn-bedrock-input-token-count` response header, read per command by an SDK middleware step (so concurrent calls can't mix counts). Claude reports its own usage in the response.
- **Attribution:** every event records the key (`credential_id`; an access token counts against the key that minted it) and the channel `via`: `secret`, `publishable`, `token`, `playground` or `indexing`. Rows written before the migration have none and show as "before tracking".
- **Quotas** count the reported tokens, else the estimate. **The dashboard marks anything that includes an estimate with "≈".**

## ADR-060: Model prices by effective date (Phase 7)

- **Table:** `rag_model_prices (provider, model, effective_from, input_usd_per_1m, output_usd_per_1m)`, platform scope only. Each day's cost uses the row in force that day; `AI_PRICE_INPUT_PER_1M` / `AI_PRICE_OUTPUT_PER_1M` remain the fallback. Estimated input tokens are priced like reported ones.
- **Editing:** `GET/PUT /api/admin/v1/settings/model-prices` replaces the whole list (Settings page). Stored daily costs are re-priced from the earliest changed date in the same transaction; the change is audited. Saving an unchanged list does nothing.
- **Storage:** costs are kept in micro-dollars (`bigint`), so sums are exact.

## ADR-061: Charts are server-rendered SVG with a hover layer and a table view (Phase 7)

- **No chart library.** `frontend/src/components/charts.tsx` draws stacked columns and lines as SVG on the server; in the browser it adds a per-day hover readout (every series for that day), keyboard reading (arrow keys, Home, End, Escape) and resizing.
- **Accessibility:** every chart has a "Table view" with the same numbers, a legend for two or more series, and text in text colours only.
- **Colours:** the first three slots of a palette validated for colour-blind separation on both the light and dark surfaces (CVD ΔE ≥ 9.2 / 9.4); light slot 3 is under 3:1 contrast on white, which is why the legend and table view are always present. One filter row (7 / 30 / 90 days, and key on the website tab) scopes everything below it.

## ADR-062: Daily AI shares are per client company, a tenth of the budget (Phase 8)

- **Problem (security review):** ADR-030's shares were keyed by website and set to half (answers) or a quarter (query embeddings) of the platform's daily budget. Publishable keys are public, so replaying two clients' keys used up every client's answers until midnight UTC. A client with several websites also had several shares.
- **Choice:**
  - Shares are keyed by the client (company), across all its websites.
  - Defaults: a tenth of `AI_CHAT_RPD` for answers and a tenth of `AI_EMBED_RPD` for query embeddings. Set `AI_CHAT_CLIENT_RPD` / `AI_QUERY_CLIENT_RPD` to change them; the older `*_PROJECT_RPD` names are still read.
  - When the platform-wide cap refuses a call, the log gets `event: ai_budget_exhausted`, which is worth an alert.
- **Consequences:** using up everyone's answers now takes ten clients' keys, each also limited per minute and per day. Raise a large client's share deliberately, with the platform budget.

## ADR-063: The page-refresh outbox keeps a URL until its job ends (Phase 8)

- **Problem (security review):** claiming outbox rows deleted them, so the per-website cap (1,000 URLs) counted only what was waiting. Every claim queued a new job, even for a URL already being fetched. A politeness wait queued yet another job, with no limit.
- **Choice:** migration `rag_v2_hardening` adds `dispatched_at` and `not_before`.
  - A claim marks rows as dispatched, at most 20 per website per round, and never a row already dispatched (unless it has been 30 minutes, after a crash).
  - When the job ends, its row is deleted. If the URL was requested again in the meantime, the row is released for one more refresh.
  - A politeness wait puts the row back with `not_before` instead of queueing a job.
  - Retries after network errors keep the row.
- **Consequences:**
  - The cap holds for queued and in-flight URLs together.
  - One website's flood can't take every refresh slot or grow the job queue without bound.
  - The job payload carries the row's request time, compared at microsecond precision.

## ADR-064: JavaScript rendering in a headless Chromium with no network of its own (Phase 9)

- **Problem:** sites built in the browser (React, Vue or Angular without server rendering) send an empty shell. The v1 crawler reads HTML only (ADR-011), so such pages had "no readable content".
- **Choice:**
  - **A per-website setting**, `indexingConfig.rendering`:
    - `static` (the default): as before;
    - `auto`: render a page whose HTML has scripts but under 300 characters of text;
    - `always`: render every page that has scripts.
    - A page that is noindex as served is never rendered.
    - Changes are audited with old and new values.
  - **Same pipeline:** the page is fetched by the safe fetcher as before (robots.txt, politeness, conditional requests, redirects). The browser receives that response from memory. Crawls and page-update webhooks both use it.
  - **The browser's network is the safe fetcher's.** Every request is intercepted:
    - only GET and HEAD of scripts, stylesheets and XHR/fetch are fetched, through the safe fetcher (public addresses, pinned DNS, size caps, no cookies, no page-chosen headers);
    - same-origin requests obey the site's robots.txt;
    - preflights are answered locally;
    - everything else is refused: images, fonts, media, other methods, WebSockets, service workers, downloads, frames, pop-ups, and navigations away from the page (answered 204 so the page stays; a script redirect is handed back as a link to crawl).
  - **No network underneath:**
    - Chromium resolves no names (`--host-resolver-rules=MAP * ~NOTFOUND`);
    - whatever isn't intercepted (preconnects, WebRTC) goes to a proxy address where nothing listens;
    - Chromium's own sandbox is on (`CRAWLER_RENDER_SANDBOX`).
  - **Limits per page:** 30 s, 150 fetched resources, 25 MB, in a fresh browser context (no cookies or storage carried over).
  - **Limits per worker:** `CRAWLER_RENDER_CONCURRENCY` pages at once (default 2, 0 turns rendering off). The browser starts on first use, closes after 60 s idle and is replaced after 200 pages or a crash.
  - **Fewer requests to the site:** scripts and stylesheets are cached for 15 minutes per website (64 MB per worker), so a crawl fetches a site's bundle once.
  - **Never worse than static:** if rendering fails or times out, or gives less text, the page as served is used. The reason is recorded on the crawl URL.
  - **Hidden text:** rendering removes text a stylesheet makes invisible: a transparent colour (except gradient text) or a font under 1 px. Running animations are finished first, so content that fades in isn't dropped. `display: none`, opacity and off-screen boxes are left to the extractor's usual rules, because pages use them for menus, tabs, animations and carousels.
  - **Package:** `playwright-core` 1.65.0, the version the dashboard and SDK tests already use. The worker needs Chromium's headless shell installed (DEPLOYMENT.md). Only the worker loads it.
  - **Recording:** migration `rag_v2_rendering` adds `rendered` to crawl URLs and a rendered count to crawl jobs.
- **Consequences:**
  - Rendering costs CPU and memory on the worker (about 100–200 MB per concurrent page) and seconds per page.
  - It isn't a plan feature: any admin can turn it on for a website. Kept this way by decision when Phase 10 was chosen.
  - Not handled:
    - content inside shadow DOM;
    - content loaded only on clicks;
    - pages whose content comes from POST requests or needs request headers set by the page.

## ADR-065: Follow-up questions with a sealed conversation token and a question rewrite (Phase 10)

- **Problem:** every question was answered on its own, so "and how much is it?" found nothing.
- **Choice:**
  - **State travels with the visitor.** Each answer returns `conversation: { id, turn, token }`; the next question sends `token` back.
    - The token holds the last three turns: questions, answers shortened to 1,200 characters without citation markers, and the rewritten question.
    - It is compressed and sealed with AES-256-GCM under a key derived from `RAG_MASTER_SECRET`, with the website's ID as associated data. Callers can neither read nor change it, and it opens only on the website that issued it.
    - It expires 30 minutes after the last answer, and 24 hours after the first question.
    - An expired, foreign or altered token is refused with `409 conversation_expired` before any work. Something that isn't a token at all is a `400`.
    - Nothing about the conversation is stored on the platform, so a website's "store answers" setting still decides whether answers are kept.
  - **Rewrite for the search.** For a follow-up, one short call to the website's answer model turns the question into a standalone one, used only to search.
    - If that call can't be made (budget, provider, unusable output), the earlier and new questions are searched together, so a follow-up never fails because of the rewrite.
    - The call counts against the client's daily answer share, is recorded as usage kind `rewrite_query`, and its tokens are metered and included in the response's `usage`.
  - **The answer sees the history, not as a source.** The earlier turns go in a `<history>` block, one line per message with look-alike tags removed. A rule says the history only explains what the question refers to: every fact still comes from `<context>` with its id. Citations, grounding and the fixed "not enough information" answer are unchanged.
  - **Logs and analytics:** migration `rag_v2_conversations` adds the random conversation ID, the turn and the rewritten question (redacted) to search logs. The website's question list groups a follow-up by its rewritten question.
  - **Widget 1.1.0** keeps the token in memory, adds **New conversation**, and when a conversation has expired asks the question again as a new one, saying so. The SDKs take a `conversation` option. The admin playground can ask follow-ups and shows the rewritten question.
- **Consequences:**
  - A follow-up costs one extra small model call and a little latency.
  - Questions grow by up to about 4 KB.
  - Changing `RAG_MASTER_SECRET` ends all open conversations (they restart).
  - Rejected: keeping conversations in the database. That needs storage, retention and deletion rules, and keeps answers that the "store answers" setting may forbid.

## ADR-066: Client logins: their own dashboard, in SQL with row-level security (Phase 11)

- **Problem:** a client's people could do nothing themselves; every key, origin or widget change, and every look at their analytics, went through a platform administrator.
- **Choices you made (Dec 2):** clients can **view and integrate** (not self-service crawling); **owners** manage their own team; invitations and resets are **one-time links** that the person creating them sends on (no email service).
- **What a signed-in client user can do:**
  - See their client's websites (not those being deleted), each one's pages, index health and crawls, analytics and questions, and the month's use against the plan.
  - Manage integration: create, rotate and revoke keys; set allowed origins; change widget settings; copy embed snippets.
  - Owners also invite people, change roles, disable, enable and remove logins, end their sessions, and create new sign-in links. Owners can't change their own login (another owner or an administrator can), so nobody locks themselves out.
  - Plan, status, crawler, verification, AI settings, deletion and the playground stay with administrators. Analytics never show costs (those are the platform's).
- **Logins live in SQL, not Payload:** `rag_client_users`, `rag_client_sessions`, `rag_client_user_links` (migration `rag_v2_client_logins`). Payload stays for administrators only, so its automatic endpoints (first-register, forgot-password) can't reach client logins, and the logins get row-level security like other client data. This narrows ADR-035 ("Payload only handles logins") to administrators.
  - One login per email address, belonging to one client.
  - Like the other client-level tables, there is no foreign key to `rag_clients`; the client's hard delete removes its logins.
- **Passwords:** scrypt (N = 2^15, r = 8, p = 1) from Node's crypto, parameters stored with the hash so they can be raised later (re-hashed at the next sign-in). At least 12 characters, not the email address; no composition rules (NIST SP 800-63B).
- **Sign-in:**
  - Every refusal before a correct password is the same 401, and an unknown address costs the same time as a known one.
  - A login locks for 15 minutes after 5 wrong passwords in a row. An IP is refused for the rest of a 15-minute window after 10 failures (successes don't count). Five wrong *current* passwords on a password change are refused for 15 minutes, so a stolen session can't guess the password.
  - Only after the right password does the answer say the client is suspended or being deleted.
- **Sessions:** a random `rag_cs_…` token, stored only as an HMAC (key derived from `RAG_MASTER_SECRET`), held by the dashboard in an httpOnly, SameSite=Strict, `__Host-` cookie separate from the admin one. It ends after 2 hours idle or 12 hours in all, on sign-out, on a password change or reset (other sessions), when the login is disabled or removed, and while the client is suspended or being deleted.
- **Links:** a random `rag_cl_…` token, HMAC stored, single use; invitations last 72 hours, resets 24 hours. A new link voids older ones. The link puts the token after `#`, so browsers never send it to a server; the page reads it, removes it from the address bar and posts it.
- **Isolation:**
  - Two new database scopes. `client` sets `app.client_id` from the verified session and sees only that client's logins, sessions, links and websites (read only); `login` handles sign-in and links before anyone is known and can't delete anything or see website data.
  - Website data is never read in client scope. Each request first finds the website among the client's own (client scope), then works in that website's own project scope (row-level security per website, as for API keys), checking ownership again inside that transaction.
  - A new API surface, `/api/portal/v1/*`, takes only `Authorization: Bearer rag_cs_…` from the dashboard's server (BFF); it never reads cookies. ESLint keeps portal code away from `withPlatformTx` and the admin route wrapper.
- **Audit:** every change is in the audit log as actor `client_user` (a new actor type), with the website for key, origin and widget changes. Logins, lockouts, invitations, links, role and status changes and password changes are recorded without email addresses, since the audit log outlives deletions.
- **Consequences:**
  - The dashboard now serves two audiences. `/portal/*` must be public while admin pages stay behind the VPN or SSO proxy (DEPLOYMENT §1), and `PUBLIC_DASHBOARD_URL` must be the public address, or links made on the internal hostname won't work for clients.
  - Whoever creates a reset link (an owner or an administrator) could use it to sign in as that person. It is audited with their ID, and the person notices: their password changes and their sessions end.
  - An owner inviting an address that has a login with another client gets "already has a login", which tells them the address is known to the platform.
  - Rejected: a second Payload auth collection (its built-in endpoints and admin panel would have to be locked down one by one, and the logins would sit outside row-level security); email delivery (no provider configured; links work without one and email can be added later).

## ADR-067: Search stays on PostgreSQL + pgvector after evaluating RushDB (Phase 12)

- **Question:** would RushDB, behind the SearchProvider interface (ADR-054), search better, faster or more simply than PostgreSQL + pgvector?
- **Evaluated:** RushDB 3.0.16 (Apache-2.0, one Rust binary, no longer Neo4j) self-hosted locally in multitenant mode, one tenant per website, on the schbang.com website (893 live chunks, Bedrock Cohere vectors) with 240 questions written by the answer model from 120 sampled pages. Full method and numbers: [RUSHDB_EVALUATION.md](RUSHDB_EVALUATION.md).
- **Findings:**
  - Vector results were identical (same top 10 for every question; RushDB's HNSW matched its exact search).
  - Hybrid quality was level: Postgres hybrid found the right page first 90.0% of the time, RushDB 86.7% (88.8% with DBSF fusion), within noise for 240 questions.
  - RushDB's BM25 keyword search is much better than Postgres's all-words keyword leg (natural questions 82.5% against 0%), but making Postgres match any word made today's hybrid worse (78.8%). The keyword leg's ranking, not the store, is what differs.
  - Inside the database RushDB took about 1 ms against Postgres's 6 ms, a difference visitors won't notice next to the Bedrock calls. On this Windows dev machine, Postgres also paid 44 ms per query for sending the 30 KB vector through Docker Desktop's port forwarding, a local artifact.
  - Tenant isolation held: a mismatched or missing tenant is refused, and a read-only token bound to one tenant can't read another or write.
- **Choice:** keep Postgres + pgvector. Adopting RushDB would add a second datastore to run, back up and secure, and a sync pipeline from Postgres for every index swap, removal and exclusion. It would also move isolation from row-level security to tenant keyspaces and depend on an engine whose 3.x line is new. RushDB Cloud publishes no regions or data-residency terms.
- **Kept for later:** `retrieval/rushdb.ts` (client, sync and an evaluation-only provider that re-reads results from Postgres in the website's scope, so a stale or foreign copy can't leak), `npm run eval:rushdb`, and `rushdb.test`, which is skipped unless `RUSHDB_URL` is set. None of it is reachable from the search path.
- **Re-evaluate when:** in-database retrieval passes about 50 ms at p95; keyword-heavy search becomes a priority (first try BM25 inside Postgres); or graph features are needed.

## ADR-068: Keyword leg weighs the question's rare words (BM25 IDF); clearer citations and no-answer replies (Phase 12)

- **Problem:** AI-search QC on the Schbang staging site. "What campaign did Schbang do for VISA with Cyrus Broacha?" got no answer although the passage was indexed: the keyword leg required every word (`websearch_to_tsquery`), and the passage has "VISA" and "Cyrus Broacha" but not "campaign" or "Schbang", so only meaning-based search could find it, and it came 15th behind link-list chunks of listing pages. ADR-067 had measured the same gap (all-words keyword leg 0% on natural questions) and found plain any-word matching worse.
- **Choice:** the keyword leg matches any word of the question and ranks a chunk by the summed IDF of the words it has (`ln(1 + (N − df + 0.5) / (df + 0.5))` over the website's chunks), plus half of `ts_rank_cd` as a tie-breaker. Words on more than half of the chunks are left out. Each word is looked up in its own LATERAL scan, so it still reaches the GIN index as a parameter (6 ms in the database on 885 chunks).
- **Measured** on the staging site (107 pages, 214 queries written by the answer model, method of ADR-067). Hit@1: the first chunk given to the model is from the right page; hit@8: the right page is among the 8 chunks given to it.

  | Keyword leg | Natural: hit@1 | Natural: hit@8 | Keyword: hit@1 | Keyword: hit@8 |
  | --- | --- | --- | --- | --- |
  | All words (before) | 86.0% | 99.1% | 84.1% | 100% |
  | Any word, IDF | 89.7% | 100% | 81.3% | 100% |
  | Any word, IDF × share of words matched + ½ ts_rank_cd | 89.7% | 100% | 86.9% | 99.1% |
  | **Any word, IDF + ½ ts_rank_cd (chosen)** | **89.7%** | **100%** | **86.9%** | **100%** |

  Generated questions reuse the passage's own subject, so hit@8 is near 100% either way; the QC failures were questions with words the passage lacks ("campaign", the site's name), which the all-words leg can't match at all.

- **Citations:** one per page, numbered c1, c2… in the order the answer first cites them; markers side by side sorted and without repeats. Snippets are plain text from a sentence start.
- **No answer:** a plainer reply ("I couldn't find an answer to that on this website."). When the model declines, it also names up to three given sources that are about what was asked (`related_ids`, e.g. the careers page for a jobs question); the server keeps only ids it supplied, one per page, and returns them as sources with "These pages may help.", `insufficientContext` still true. The model names none for off-topic questions or injection attempts, and isn't asked when nothing relevant was retrieved. A first version picked pages by shared rare words instead; on the live site it offered unrelated pages for "What is the capital of Peru?" ("TATA Capital") and for an injection attempt, so it was dropped.
- **Prompt:** answers follow the question's script as well as its language (Hinglish gets Hinglish), and answer only what was asked.
- **Consequences:** quoted phrases and `-word` exclusions in a question are no longer honoured by the keyword leg (visitors rarely type them). Small test sites with few chunks give low IDF, so they rarely get pages to try.

## ADR-069: Answers that read the whole site: routing, site analysis, fresher pages (Phase 13)

- **Problem:** AI-search QC on a client's staging site, 22 questions, 0 passing. Greetings other than a bare "hi" ended in "no answer"; replies named the website as the dashboard names it (its internal name, with "staging" in it) and linked to the staging host; the contact page had been read once, before four of its five offices were added, because the sitemap kept an old lastmod and incremental crawls trusted it; case studies lost their "Industry: FMCG" panel to Readability, so a list question found one brand of six; a follow-up couldn't find the page the previous answer came from.
- **Choice, all generic (no per-client code or files):**
  - **Site analysis** (`domain/siteAnalysis.ts`): the brand (og:site_name, else the common title suffix), the public origin (where most canonicals point, by clear majority), the contact page and email, help topics and starter questions (from page kinds), read from the site's indexed pages and cached a few minutes. Administrator settings (widget `brandName`, `helpTopics`, `contactUrl`, `contactEmail`; AI `tone`; indexing `publicBaseUrl`) override it.
  - **Routing** (`retrieval/intent.ts`): small talk and "who are you" are answered at once from fixed text; anything else gets one short model call, side by side with the first search, that gives the intent, a standalone and typo-fixed query, sub-queries, list filter terms, a period and a broader query. It replaces the follow-up rewrite. It counts against the provider's per-minute limit only, not the client's daily answers.
  - **Retrieval:** the extra queries are searched and fused; list questions see every page carrying the filter terms (pages tagged with them first) and few others; time questions see that period's pages; follow-ups see the pages the previous answer cited (kept in the sealed conversation token); a short page is given whole, a long one the matched section. One broader search before "not found".
  - **Answers:** the prompt is filled from the site profile (assistant name, brand, tone, contact, date), answers in the question's language (named outright when the router detects it), corrects wrong assumptions as `partial`, suggests up to three related questions, and never talks about "sources". The server corrects a list's count no page states, and rewrites "in the sources" to "on this website". `answerType` and `relatedQuestions` are in the API; `intent` and `answer_type` are logged.
  - **Extraction and freshness:** label/value panels kept (and stored as `facets`), Cloudflare-protected emails decoded, marquee and carousel repeats dropped, page kind, canonical URL and JSON-LD types stored. A sitemap lastmod vouches for a page for 7 days at most, and an extractor version (`EXTRACTOR_VERSION`) makes every page be read again in full after extraction changes.
- **Measured** with `npm run eval:answers` (real models, the staging index): 0/22 → 22/22, with no settings for the site. Small talk 10–90 ms; other answers median 3.1 s (routing 1.0 s alongside the first search 0.5 s, answer model 1.5 s). The first word can't arrive before the whole answer is checked (citations, sanitising), so "first token under 2 s" isn't met; streaming the model's text before checking it would give up that guarantee.
- **Consequences:** a search costs one more small model call. Test files with a site's own facts are kept outside the repository. Re-crawl a website (or wait for its next scheduled crawl) for its pages to get page kinds, facets and canonical URLs.

## ADR-070: Read what visitors see on script-heavy sites; per-kind answer rules; measured coverage (Phase 13)

- **Problem:** QC of a second client showed a different set of shared causes, invisible on the first: most of its About and Contact text sat inside scroll-in animations (`opacity:0; transform: translateY(…)` until scrolled into view) and was removed as hidden text; a site-wide blurb set in an `<h5>` left pages with only headings, which the chunker turns into zero passages; animated counters were stored as "0" (and "₹0 Cr"); a product catalogue was drawn in the browser, so its pages were empty HTML and no plain link led to them; CMS test entries were indexed. An older worker, not restarted, also failed every job on settings keys the new release had written.
- **Choice (all generic, nothing per client in code):**
  - An animation's first frame (opacity 0 with a transform, transition or animation) isn't hidden text. Every other way of hiding still is.
  - A sentence set in heading type is indexed as a paragraph; a page whose only text is headings gets them as one passage.
  - A counter takes its number from its data attributes or the page's own component data next to the same label; with no number found, it is dropped, never stored as 0. Currency and units are kept.
  - Pages titled like test entries ("Dummy…", "test-article", "Lorem ipsum") are skipped like noindex, and leave the index.
  - Crawl rules gain **start pages** (dashboard → Crawler), for sections no plain link or sitemap reaches. Automatic JavaScript rendering (`auto`, ADR-064) is now the default: only pages whose HTML has almost no text are rendered.
  - `EXTRACTOR_VERSION` 4: the next crawl reads every page again in full.
  - Stored settings are read leniently (unknown keys dropped), so an older release keeps working during an upgrade; writes stay strict.
  - Answer rules by kind of site, switched on by the site analysis: investor pages → financial figures with period, unit and basis, no forecasts or advice; product pages → no invented specifications, prices or stock.
  - The brand from titles needs the home page's title to carry the same suffix when many pages have bare titles.
  - Unanswered questions in analytics count only "not found", not declined off-topic ones.
  - A link to the website's own host over the other scheme (http:// on an https:// site, common in CMS content) is the same page: crawled and stored under the site's scheme, so pages aren't indexed twice. Phone numbers linked without `tel:` aren't followed as pages.
  - Fixed: a page leaving the index through noindex (or as a test entry) whose miss reached the deletion threshold left its URL stuck in "fetching" (the URL row still pointed at the deleted page), so the crawl never finished.
  - Evaluation: `npm run eval:generate` writes ~45 cases per site from its own pages (short exact facts, typo, Hinglish and follow-up variants, a quarter held out) to a file outside the repository; `npm run eval:answers` reports the held-out score and how often the right page reached the model. `npm run crawl:coverage` lists every page with its text size and passages and what the last crawl couldn't index.
- **Measured** (real models, staging indexes): second client, hand-written set 13/23 → 22/23 from extraction alone; generated sets 87% (held-out 91%) and 86% (held-out 91%) with most remaining "failures" correct answers worded differently (units, spellings).
- **Consequences:** workers should have Chromium's headless shell (DEPLOYMENT §4); without it, near-empty pages are kept as served and the crawl notes why. Text in an animation's first frame is now indexed, a small new surface for hidden text; the answer step still treats every source as data, not instructions. Settings written by this release stay readable by the previous one.

## ADR-071: Whole lists, kept answers, dated news and bounded waits (QA of the second client's search)

- **Problem:** QC of the second client's search page: "who is leader" named 4 to 12 of 12 leaders from one run to the next; two of the starter questions found nothing; a timeline entry was missing; "latest news" skipped the newest items; one address lookup took 27.8 s.
- **Causes:** all twelve leaders reached the model every time, but a singular question was read as asking for one person. The prompt's citation rule was sometimes met only in `cited_ids`, without [cN] in the text: correct answers were then thrown away and asked for again (4 of 12 first answers measured). No article had a stored date, so "latest" took undated posts in ID order. An embedding call had no time limit, and nothing was logged when one stalled or a model call failed.
- **Choice (all generic):**
  - **Lists:** questions that several people, products or places answer together are list questions however short. The best pages of a list question are given in full while the budget lasts, so a list on one page isn't cut. A list written out twice is given once.
  - **Citations:** an answer without markers is marked from its `cited_ids`, line by line, only where the source shares enough of the line's words; otherwise it is still refused.
  - **Two-part questions:** each query's best passage, by rank and by its rarest words, reaches the model.
  - **"Latest":** the pages that list news, then the newest articles with a known date. The date printed on an article is stored when its metadata has none.
  - **Follow-ups:** "share the source" is answered with the pages the previous answer cited, without a search or an answer call. A question that takes something untrue for granted gets what the site does say.
  - **Extraction:** words animated in one by one keep their spaces, and a faint copy behind each is read once; each card is an entry of its own; cards of test entries are dropped; a page with little text keeps it instead of the site's footer blurb. `EXTRACTOR_VERSION` 5: the next crawl reads every page again.
  - **Time limits:** a question's embedding is tried for 2, 3 and 5 s (0.8 s is usual, 1.8 s the most seen), an answer 20 s a try; failures are logged with their status.
- **Consequences:** list questions send more tokens (up to the list budget) and take longer to write. Text a page only loads in the browser after a click is still not read: the website has to put it in its HTML.
