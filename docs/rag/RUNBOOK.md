# Runbook

How to run, watch and repair the platform. Commands run in `backend/` unless noted. Never paste secrets into tickets, chats or logs; the platform itself never logs them.

## 1. Processes

| Process | Command | Notes |
| --- | --- | --- |
| Backend (admin API, search API, webhooks, Payload sign-in) | `npm run build && npm run start:web` (port 3003; `npm run start` also starts a worker) | Stateless; run several behind a load balancer if needed |
| Worker (crawls, CMS sync, indexing, scheduled jobs) | `npm run worker` | Run at least one. Several are safe: pg-boss shares jobs through Postgres |
| Dashboard | in `frontend/`: `npm run build && npm run start` (port 3001) | Talks only to the backend, server to server |
| PostgreSQL 18 + pgvector ≥ 0.8 | managed service or `docker compose up -d` locally | The app connects as `rag_app`, never as a superuser |

Scheduled jobs (inside the worker, UTC):

| Job | When | What |
| --- | --- | --- |
| `maint.recover` | every 5 min | Releases crawl pages and documents stuck in progress after a crash |
| `maint.hard-delete` | every 15 min | Permanently deletes clients whose deletion grace period has ended |
| `maint.schedule-recrawls` | every 15 min | Starts incremental crawls for clients past their recrawl interval (default 168 h) |
| `maint.prune` | hourly at :07 | Old rate-limit windows and webhook nonces |
| `maint.cms-reconcile` | hourly at :20 | Full CMS reconcile for sources not synced in 6 h (catches missed webhooks) |
| `maint.retention` | daily 03:40 | Deletes search logs older than each client's `log_retention_days` (default 30) |
| `maint.verify-domains` | hourly at :25 | Queues due domain checks: weekly, daily after a failed re-check, hourly for new records |
| `maint.usage-rollup` | hourly at :12 | Recomputes yesterday's and today's usage and search roll-ups (section 12) |

## 2. Health

- `GET /api/health`: liveness (the process answers). Use for restarts.
- `GET /api/ready`: database reachable, migrations applied, pgvector present, row-level security enforced. Returns `503` with the failing check names; details are in the server log. Use for load-balancer readiness. **If `rls` fails, stop traffic:** the app is connected as a role that bypasses tenant isolation.
- Every response carries `x-request-id`; logs are JSON lines with the same `requestId`. Ask users for the request ID shown in error messages.

What to watch (from logs or the dashboard overview):
- `status` 5xx rate on `search` and `admin:*` routes.
- `provider_unavailable` (503) on search: AI budget used up or Gemini down (section 5).
- `indexing error` / `crawl` warnings in worker logs; failed documents and crawls on the overview page.
- `audit rows throttled` warnings: someone is repeatedly using a wrong key or webhook signature.

## 3. Deploy and migrate

1. Back up the database (section 4).
2. `npm ci && npm run build` in both apps.
3. `npm run migrate:status`, then `npm run migrate`. Migrations only add or drop what they own; Payload never pushes schema (`push: false`).
4. Restart the worker first, then the backend, then the dashboard. Workers finish their current job on SIGTERM.
5. Check `/api/ready`, sign in to the dashboard, run one playground search.

Rollback: redeploy the previous build. If a migration must be undone, `npm run migrate:down` reverts the latest one (each `down` drops exactly what its `up` created). Restore from backup if data was written in a shape the old code can't read.

## 4. Backups and restore

- Back up the whole database: Payload's tables, all `rag_*` tables and the pg-boss schema.
  `pg_dump --format=custom --no-owner --file=rag-$(date +%F).dump "$ADMIN_DATABASE_URL"`
- Managed Postgres: enable point-in-time recovery as well. Keep backups encrypted; they contain encrypted CMS keys and webhook secrets, and search logs.
- Vectors are in per-model tables (`rag_chunk_vectors_s<N>`). They're part of the dump; if lost, re-index with "Re-index all" per client (costs embedding quota).
- **Restore drill (quarterly):** restore into a scratch database, point a backend at it with the same `RAG_MASTER_SECRET` and `RAG_ENCRYPTION_KEY`, check `/api/ready` and one search with an existing key. Without those two secrets, restored API keys and stored CMS keys can't be used.
- After restoring to an earlier point, deletions done after that point are undone: re-run them (the audit log lists them).

## 5. Incidents

**Search returns 503 `provider_unavailable`**
1. Check the worker/backend logs for the Bedrock status: 429 / `ThrottlingException` = account quota (Haiku 5.5 10M tokens/min, Cohere 2,000 requests/min and 300k tokens/min); 403 / `AccessDeniedException` = the server's IAM role is missing, or its policy lacks `bedrock:InvokeModel` on that model; 5xx = AWS side.
2. Platform budget used up (`AI_CHAT_RPD`, `AI_EMBED_RPD`; the log says `ai_budget_exhausted`): it resets at 00:00 UTC. One client's daily share is capped (`AI_CHAT_CLIENT_RPD`, `AI_QUERY_CLIENT_RPD`, default a tenth each, ADR-062), so a single noisy client only blocks itself. If one client legitimately needs more, raise its share together with the platform budget.
3. Persistent errors from one answer model: set `BEDROCK_CHAT_MODEL` (or one client's answer model in Settings) to another model the IAM policy allows, e.g. `global.anthropic.claude-sonnet-5-5`.
4. Long term: raise the `AI_*` budgets (they're cost guards below the Bedrock quotas; mind the $50/month budget alert).

**A client's key leaked**
Dashboard → client → Keys & origins → Rotate with overlap 0 (or Revoke). Takes effect on the next request. Check the audit log for `credential.auth_failed` and the search logs for unusual volume.

**An admin account is compromised**
In Payload admin (`/admin`), change the password (or delete the user). Issued tokens stay valid until they expire (2 hours); to end every session at once, change `PAYLOAD_SECRET` and restart. Review the audit log filtered by that actor ID. Rotate any client key the attacker could have created (they're listed with their creation in the audit log).

**An admin is locked out**
Payload locks an account for 15 minutes after 5 wrong passwords; another admin can unlock it in `/admin`. The sign-in endpoint also refuses an IP after 10 failed attempts in 15 minutes.

**Crawl stuck or failing**
Dashboard → Crawler: the URL table shows each page's error. Pause/resume or cancel the crawl. Common causes: robots.txt disallows us, the site blocks our user agent, pages need JavaScript (only server-rendered sites are supported), or the site resolves to a private address (refused on purpose).

**CMS webhooks not arriving**
Dashboard → CMS → Test connection. Check the sync history; `cms.webhook_rejected` in the audit log means a wrong secret or a clock skew over 5 minutes. The hourly reconcile repairs missed webhooks within ~6 hours; "Run backfill" does it now.

**Cross-tenant data suspected**
Treat as a security incident: stop the backend, preserve logs, check `/api/ready` (`rls`), and check that `DATABASE_URL` uses `rag_app`. The isolation test suite (`npm run test:int`) must pass on the deployed commit.

## 6. Secret rotation

| Secret | How | Effect |
| --- | --- | --- |
| `RAG_ENCRYPTION_KEY` | Move the current value to `RAG_ENCRYPTION_KEY_PREVIOUS`, set a new `v<n+1>:…` key, restart. Then, per CMS connection: re-enter the API key (Edit connection) and rotate the webhook secret, which re-encrypts both with the new key. Remove the previous key once every connection is done | No downtime |
| `RAG_MASTER_SECRET` | Changing it **invalidates every client API key** (key hashes are peppered with it). Only do this after a suspected leak: change it, restart, then issue new keys to every client | All clients need new keys |
| `PAYLOAD_SECRET` | Change and restart | All admins are signed out |
| AWS access (servers) | Servers have no AWS keys: they use the IAM role attached to the instance. Change permissions in IAM; nothing to rotate on the host | None |
| AWS key (developer machine) | Create a new access key in IAM, put it in `backend/.env.local` (git-ignored, never copied to a server), restart, deactivate and delete the old key | None |
| CMS webhook secret | Dashboard → CMS → Rotate webhook secret, then update the client's CMS | Webhooks fail until the CMS is updated; the hourly reconcile covers the gap |

Generate values with the commands in `backend/.env.example`. Store them in the host's secret manager, never in the repository.

## 7. Client lifecycle

- **Offboarding:** Settings → Delete client (typed confirmation, grace period 0–90 days, default 7). Keys stop at once; `maint.hard-delete` removes every document, chunk, vector, crawl, log and key after the grace period. Audit entries are kept.
- **Restore** within the grace period: Settings → Restore client.
- **Change of answer model:** Settings → Answer model.
- **Change of embedding model** is a planned operation (ADR-021): a migration adds the new embedding space, each client is re-embedded in the background (costs quota), and search switches over only when a client's re-embedding is complete.

## 8. Load test

`npm run test:load` (Docker required) measures, with fake AI providers on a throwaway database:
- the search path (`tests/load/search.load.ts`): latency at rising concurrency, isolation, the per-key burst limit;
- the widget paths (`tests/load/widget.load.ts`): token minting, streamed token searches, 100 open streams, the browser burst limit, and the roll-up over the result.

Reports go to `load-report.txt` and `load-report-widget.txt` (git-ignored). Reference numbers are in PROGRESS.md (Phase 8). Run it after changes to retrieval SQL, rate limiting, credential lookup, tokens or streaming.

## 9. AWS Bedrock (ADR-055)

- **Models** (region `ap-south-1`, global inference profiles; requests may be processed in other AWS regions):
  - answers: Claude Haiku 5.5, `global.anthropic.claude-haiku-5-5` (`BEDROCK_CHAT_MODEL`); Claude Sonnet 5.5 `global.anthropic.claude-sonnet-5-5` is allowed for testing;
  - embeddings: Cohere Embed v4, `global.cohere.embed-v4:0`, 1536 dimensions (embedding space 2).
- **Endpoint:** bedrock-runtime (`InvokeModel`), not Mantle. Answers use `AnthropicBedrock` (`@anthropic-ai/bedrock-sdk`), embeddings `BedrockRuntimeClient` + `InvokeModelCommand`.
- **IAM policy:** `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on those three models only. `ListFoundationModels` and `bedrock-mantle:*` are not needed.
- **Credentials:** the AWS default chain.
  - Servers: an IAM role attached to the instance, with the policy above. Set no `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` there; if they were set they would win over the role.
  - Local: a personal key in `backend/.env.local` (git-ignored). `npm run worker` and the scripts load it after `.env`; `next dev` loads it itself.
  - Check on a server: `aws sts get-caller-identity` should show the assumed role.
- **Quotas:** Haiku 5.5 10M tokens/min; Sonnet 5.5 6M tokens/min; Cohere Embed v4 2,000 requests/min and 300k tokens/min. The worker's `AI_EMBED_*` budget (default 1,500 / 240k / 50k per day) keeps all workers together under the Cohere quota.
- **Switching from Gemini** (migration `20261128_170000_rag_bedrock`): existing websites re-embed into space 2 in the background, up to 96 chunks per call; about 3,000 chunks take a few minutes at 240k tokens/min. Search keeps using the Gemini vectors (space 1) until a website's re-embed completes, then switches in one transaction, so the Gemini key is needed for search on not-yet-switched websites during that window. Progress: Dashboard → website → Index, or `SELECT project_id, active_embedding_space, reembed_target_space FROM rag_websites`. The switch clears a calibrated similarity threshold (it belonged to Gemini's score scale): run calibration again for websites that had one.
- **Cost:** model-invocation logging is off. A $50/month AWS budget alert is in place; `AI_CHAT_RPD` (3,000) is the main lever.

## 10. Domain verification and page updates (Phase 5)

- **A website doesn't crawl:**
  1. Check its **Verification** tab: crawls, scheduled recrawls and page-update webhooks need a verified domain (search doesn't).
  2. "Check now" queues a check that the worker runs within seconds; the last result says what each method found.
  3. DNS changes can take time to appear.
- **A verified domain failed:** two weekly re-checks in a row failed (record removed, file deleted, site moved).
  - Crawling paused with "Paused: domain ownership is not verified"; search keeps answering from what is indexed.
  - Failed records are re-checked daily. When one passes, the paused crawl resumes by itself.
  - Or override with a reason if the client confirms ownership another way.
- **Overrides** are in the audit log (`verification.override`, with the reason); `verification.verified`, `verification.failed` and `verification.revoke` too.
- **Webhook senders get 401:** wrong secret, a clock more than 5 minutes off, or a replayed signature. `site.webhook_rejected` audit entries name the reason (missing, malformed, stale, mismatch; at most 10 a minute per source). Rotate the secret on the Crawler tab if it may have leaked.
- **Webhook senders get 429:** either 120 requests a minute per website, or 1,000 pages already waiting. Resending after `Retry-After` is safe.
- **Queued page refreshes don't run:** the dispatcher only takes refreshes of active websites of active or pending clients; the task skips unverified websites. Requests left behind are pruned after 7 days.
- **Jobs:** `domain.verify` (one check), `page.refresh` (one URL), `maint.verify-domains` (hourly: queues the checks that are due).
- **Indexing share:** one client may use at most `AI_INDEX_CLIENT_RPD` embedding requests a day (default half of `AI_EMBED_RPD`). Documents over the share wait until the next day; raise the variable for a large first import.

## 11. Client integration (Phase 6)

- **Widget doesn't appear on a site:**
  1. Open the browser console: `[ai-search] not loaded: …` gives the reason (usually "This origin is not allowed to use this key").
  2. Add the site's exact origin on Keys & origins.
  3. Check the website and client are active.
  4. If the site has a CSP, it must allow the platform in `script-src` and `connect-src`.
- **Token mode fails:** the site's token route must answer the widget's `POST` with `{ accessToken, expiresAt }` from `POST /api/v1/auth/token`. A 401 there means a wrong or revoked secret key; 429 means more than 120 tokens a minute per key.
- **Revoking access fast:**
  - revoke the secret key (every token minted with it stops at the next request);
  - revoke the publishable key;
  - or deactivate the website.
  - Rotating `RAG_MASTER_SECRET` voids all tokens and keys (§6).
- **Widget updates:**
  - Change `sdk/`, bump `version` in `sdk/package.json`, run `npm run build` in `sdk/`, and commit `backend/public/widget/`. CI fails if the committed files differ from the build.
  - Sites on `/widget/v1/` get the new version within 5 minutes; pinned sites keep theirs until they change the URL and hash.
- **Streaming behind a proxy:** answers stream with `X-Accel-Buffering: no`. A proxy that buffers `text/event-stream` makes streamed answers arrive in one piece (still correct). Allow at least 60 s on `/api/v1/search`.
- **Feedback:** stored per search for the website's log retention; ratings are in `rag_search_feedback` (Phase 7 adds the dashboard view).

## 12. Usage and analytics (Phase 7)

- **Roll-ups:** `maint.usage-rollup` runs hourly at minute 12 in the worker and recomputes yesterday and today (UTC). To see today's figures sooner, use **Refresh now** on the Overview (or `POST /api/admin/v1/analytics/refresh`, once a minute).
- **Backfill:** if `rag_usage_daily` or `rag_search_daily` is empty (the first run after the migration, or after emptying it on purpose), the next run fills every day with raw rows, up to 400 days back. Search days already past a website's log retention can't be rebuilt; their stored figures are kept.
- **Model prices:** Settings → Model prices. Enter USD per million tokens and the date the price applies from. Saving re-prices stored daily costs from the earliest change and writes an audit entry. Without a row, `AI_PRICE_INPUT_PER_1M` / `AI_PRICE_OUTPUT_PER_1M` apply (0 if unset).
- **Numbers look wrong:**
  - Check that the worker is running and `maint.usage-rollup` isn't failing (worker log, `maintenance` lines).
  - Compare one day in platform scope: `sum(requests)` from `rag_usage_events` for that UTC day against `sum(requests)` from `rag_usage_daily WHERE day = <day>`. A difference for today or yesterday fixes itself at the next run.
  - "≈" means the figure includes our own token estimate (the provider didn't report a count).

## 13. Page refreshes piling up (Phase 8, ADR-063)

- Each URL a site webhook sends waits in `rag_page_refresh_requests` until its refresh ends. A website can have at most 1,000 waiting or in flight; beyond that, the webhook gets 429 with `Retry-After: 60`.
- Rows with `dispatched_at` older than 30 minutes are dispatched again (a crashed worker). Rows with `not_before` in the future are waiting for the site's politeness slot.
- Rows of an inactive website are dropped after 7 days (`maint.prune`).
- Check one website: `SELECT count(*) FILTER (WHERE dispatched_at IS NULL) AS waiting, count(*) FILTER (WHERE dispatched_at IS NOT NULL) AS in_flight FROM rag_page_refresh_requests WHERE project_id = '<website id>'` (platform scope).

## 14. JavaScript rendering (Phase 9, ADR-064)

- **Turn it on for a website:** Settings → Crawling and indexing → JavaScript rendering. `Automatic` is the usual choice: only pages with almost no text without scripts are rendered. Then start a crawl.
- **See what happened:** the Crawler tab shows how many pages were rendered and marks each one. A page that should have been rendered but wasn't has the reason in its Reason column (timed out, browser unavailable, rendering off on the worker).
- **Logs:**
  - `page rendered` gives the text length before and after, requests made, cache hits, refused requests, bytes and milliseconds;
  - `page rendering failed` gives the reason;
  - `browser for JavaScript rendering could not start` means Chromium is missing or can't start its sandbox (see DEPLOYMENT.md).
- **Turn it off everywhere at once:** `CRAWLER_RENDER_CONCURRENCY=0` on the workers, then restart them. Websites set to render are then crawled from their HTML, with the reason noted.
- **Memory:** each concurrent page needs about 100–200 MB. The browser closes after a minute without work, and is replaced after 200 pages.

## 15. Follow-up questions (Phase 10, ADR-065)

- **Spotting follow-ups:** search logs have `turn` above 1 and a `conversation_id`. `standalone_query_redacted` is what was searched. In the playground, the answer shows "Turn n of a conversation" and the rewritten question.
- **Usage:** the rewrite appears as kind `rewrite_query` in analytics. It counts against the client's daily answer share. When the share or the platform budget is used up, follow-ups still work: the earlier and new questions are searched together.
- **`409 conversation_expired` from callers:** expected after 30 minutes idle, after 24 hours, or for a token from another website. The widget restarts the conversation on its own. Many of them right after a deployment mean `RAG_MASTER_SECRET` changed.

## 16. Client logins (Phase 11, ADR-066)

- **Onboarding a client:** on the client's page in the dashboard, under *Dashboard logins*, invite the client's first person as **owner**. Copy the link shown once and send it yourself (email, chat). It works once, for 72 hours; the person chooses their password with it and is signed in at `/portal`.
- **"I forgot my password" / "my invitation expired":** an owner of their team (Team page) or you (client page, *New sign-in link*) creates a new link. A reset link lasts 24 hours, and using it signs the person out everywhere else. Older links stop working.
- **"I can't sign in":** five wrong passwords lock a login for 15 minutes; it unlocks by itself, or when you disable and enable it. Ten failures from one IP block that IP for up to 15 minutes. A suspended client, or one being deleted, can't sign in at all ("account not active").
- **Someone leaves:** disable or remove their login (owners can do this too). Their sessions end at once.
- **What a client changed:** the audit log shows actor type `client_user` with the login's ID; filter by website for key, origin and widget changes.
- **Clean-up:** ended sessions and used or expired links are deleted hourly (`maint.prune`).
