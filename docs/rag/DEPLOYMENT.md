# Deployment plan

How the platform goes to production, and how it is upgraded and rolled back. [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md) is the sign-off list; [RUNBOOK.md](RUNBOOK.md) covers day-to-day operation. The hosting provider isn't chosen yet, so this plan names roles, not products.

## 1. Topology

```
 visitors' browsers ─▶ [public proxy / TLS] ─▶ backend (public routes only)
 clients' servers   ─▶                         /api/v1/*, /widget/*, /api/health
                                                      │
 admins ─▶ [VPN or SSO proxy] ─▶ dashboard ─▶ backend (internal hostname: /api/admin/*, /api/users/*, /admin,
 client users ─▶ [public proxy] ─▶ dashboard /portal/*          /api/portal/*)
                                                      │
                                   worker(s) ─────────┤
                                                      ▼
                                       PostgreSQL 18 + pgvector (private network)
                                                      │
                     backend + worker ─▶ AWS Bedrock (IAM role, ap-south-1, no keys on the servers)
```

- **Two hostnames for the backend**, one process:
  - Public: only `/api/v1/*` (search, tokens, config, feedback, usage, webhooks), `/widget/*` and `/api/health`.
  - Internal: `/api/admin/*`, `/api/users/*`, `/api/portal/*` and `/admin`, reachable only from the dashboard's network or a VPN.
- **Two hostnames for the dashboard** (Phase 11, ADR-066), one process:
  - Public (for client users): only `/portal/*` and `/_next/*` (its scripts and styles).
  - Internal (for administrators, behind the VPN or SSO proxy): everything else.
  - `PUBLIC_DASHBOARD_URL` is the public origin, so invitation and reset links made on the internal hostname point clients to the right place.
- **The apps are reachable only through their proxies.** Per-IP limits trust exactly `RAG_TRUST_PROXY_HOPS` (backend) and `TRUST_PROXY_HOPS` (dashboard) entries of `X-Forwarded-For`. A direct path to the app would let a caller choose its IP (SECURITY_REVIEW A1).
- **Proxy settings:**
  - TLS everywhere, HSTS, HTTP redirected.
  - The proxy appends to `X-Forwarded-For`.
  - No buffering of `text/event-stream` on `/api/v1/search`, with a read timeout of at least 65 s (streams close at 60 s).
  - Request bodies up to 64 KB (the API caps them lower per route).
- **Database:** private network only. Migrations run as the owner role; the apps connect as `rag_app` (no superuser, no `BYPASSRLS`).

## 2. Services and sizing

| Service | Start | Count | Notes |
| --- | --- | --- | --- |
| Backend | `npm run start:web` (port 3003; `npm run start` also starts a worker) | 2 behind the proxy | Stateless; limits and jobs live in Postgres |
| Worker | `npm run worker` | 1, a second for headroom | Crawls, indexing, refreshes, verification, roll-ups and all scheduled jobs. Several are safe (pg-boss). With JavaScript rendering, add about 200 MB per `CRAWLER_RENDER_CONCURRENCY` |
| Dashboard | in `frontend/`: `npm run start` (port 3001) | 1 | Talks to the backend's internal hostname |
| PostgreSQL 18 + pgvector ≥ 0.8 | managed | 1 primary with point-in-time recovery | Start at 2 vCPU / 8 GB and adjust from monitoring; not measured on server hardware |

**Measured** on a laptop with fake AI providers, so these figures are the platform's own cost (PROGRESS.md, Phase 8):
- **Searches:** about 50 a second at p50 150 ms with 8 concurrent, on 2,400 chunks across 3 clients.
- **Token minting:** about 365 a second.
- **Streamed token searches:** about 80 a second at 32 concurrent, first event p50 124 ms.
- **Open streams:** 100 held open at once without errors.
- **Ceiling:** real answers take seconds, so the AI budgets (`AI_CHAT_RPM/RPD`), not the platform, set the limit.

## 3. Configuration

Secrets come from the host's secret manager, never from files in images or the repository.

| Variable | Service | Notes |
| --- | --- | --- |
| `DATABASE_URL` | backend, worker | As `rag_app` |
| `PAYLOAD_SECRET`, `RAG_MASTER_SECRET`, `RAG_ENCRYPTION_KEY` | backend, worker | Freshly generated for production and backed up apart from the database. Changing `RAG_MASTER_SECRET` voids every key and token, and ends open conversations |
| `PUBLIC_SERVER_URL` | backend | The public origin (embed snippets, Payload CSRF) |
| `RAG_TRUST_PROXY_HOPS` / `TRUST_PROXY_HOPS` | backend / dashboard | Number of proxies in front, exactly |
| `BACKEND_URL` | dashboard | The backend's internal hostname |
| `PUBLIC_DASHBOARD_URL` | dashboard | The dashboard's public origin for client users (`https://…`, no path): the address in invitation and reset links |
| `AWS_REGION`, `BEDROCK_CHAT_MODEL` | backend, worker | The IAM role supplies credentials; set no AWS keys |
| `AI_CHAT_RPM/RPD`, `AI_EMBED_RPM/TPM/RPD` | backend, worker | Platform-wide cost guards below the Bedrock quotas |
| `AI_CHAT_CLIENT_RPD`, `AI_QUERY_CLIENT_RPD`, `AI_INDEX_CLIENT_RPD` | backend, worker | One client's daily share (defaults: a tenth, a tenth and half of the platform budget) |
| `AI_PRICE_INPUT_PER_1M`, `AI_PRICE_OUTPUT_PER_1M` | backend, worker | Fallback prices; set real ones in Settings → Model prices |
| `CRAWLER_USER_AGENT`, `CRAWLER_MAX_PAGES`, `CRAWLER_MAX_DEPTH` | worker | The user agent names the product and a contact URL |
| `CRAWLER_RENDER_CONCURRENCY`, `CRAWLER_RENDER_SANDBOX` | worker | JavaScript rendering (ADR-064): pages at once (0 = off) and Chromium's sandbox (keep `true`) |

## 4. First deployment

1. Provision Postgres (PITR on). Create the owner role and `rag_app`, and enable `vector`.
2. Run `npm run migrate` from `backend/` as the owner. `migrate:status` should list every migration up to `rag_v2_hardening`.
3. Start the backend, on the internal hostname only. Create the first admin (`/admin` first-register) **before** the public hostname is opened. Check that `GET /api/ready` returns `rls: true`.
4. On the worker's image, install Chromium's headless shell for JavaScript rendering: `npx playwright-core install --with-deps --only-shell chromium` in `backend/`. Rendering is automatic by default (ADR-070): only pages whose HTML has almost no text are rendered, so without Chromium those pages stay nearly empty in the index. Run the worker as a non-root user. Chromium's sandbox needs unprivileged user namespaces, or a seccomp profile that allows them. Where the platform can't provide that, set `CRAWLER_RENDER_SANDBOX=false` only if the worker's container is itself locked down (non-root, no added capabilities, read-only file system, egress limited to the internet). Start the worker, and check its log for `worker started` (it shows `renderConcurrency`). Then start the dashboard.
5. Open the public hostname.
6. **Smoke test:**
   - create a test client and website;
   - verify it (or record an override with a reason);
   - let the first crawl finish, and ask in the playground;
   - embed the widget on a staging page from an allowed origin and ask a question;
   - check Overview → Activity after **Refresh now**;
   - delete the test client.
7. Set the model prices, and go through [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md).

## 5. Upgrades

1. Take a database snapshot.
2. Run `npm run migrate` with the new code. Migrations are additive; code from the previous release keeps working on the new schema, so the database can go first.
3. Deploy the worker, then the backends (one at a time), then the dashboard. Workers finish their current job on SIGTERM.
4. Check `/api/ready` and run the smoke test above, without creating data.

**Widget releases:**
- Each widget version lives under `/widget/<version>/` and never changes; sites that pin it (with its SRI hash) keep working.
- `/widget/v1/` points to the newest 1.x within 5 minutes.
- The build refuses to rewrite a published version; bump `sdk/package.json` for every change. The current version is 1.1.0.

## 6. Rollback

1. Redeploy the previous build of each service (worker first).
2. Schema: keep it. The previous code runs on the newer schema. Use `npm run migrate:down` only when a migration itself is the problem; each `down` removes exactly what its `up` added.
   - `rag_v2_analytics` moves token estimates back into `input_tokens`.
   - `rag_v2_hardening` drops two outbox columns.
3. If data was written in a shape the old code can't read, restore the snapshot (RUNBOOK §4).

## 7. Monitoring and alerts

| Signal | Source | Alert when |
| --- | --- | --- |
| 5xx rate | proxy or JSON logs (`status`) | above 1% for 5 minutes |
| `provider_unavailable` on search | logs | above 5% for 10 minutes |
| `ai_budget_exhausted` | logs (`event`) | any (every client is refused until 00:00 UTC) |
| `/api/ready` | load balancer | failing; on `rls`, stop traffic |
| Worker alive | process manager; `maintenance` log lines | no line for 30 minutes |
| Dead-letter queue | `pgboss` schema, queue `rag.dead-letter` | growing |
| Roll-ups fresh | `SELECT max(day) FROM rag_usage_daily` | older than yesterday |
| `audit rows throttled` | logs | repeated (someone is trying keys or signatures) |

## 8. Backups

Point-in-time recovery with at least 7 days, plus a daily snapshot kept for 30 days. Do a restore drill before go-live (RUNBOOK §4). Secrets are backed up separately: a restored database without `RAG_ENCRYPTION_KEY` can't decrypt CMS keys or webhook secrets.
