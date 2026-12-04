# Production checklist

Tick every item before the first real client. "Verify" lines say how to check.

## Infrastructure
- [ ] PostgreSQL 18 with pgvector ≥ 0.8, encrypted at rest, automated backups and point-in-time recovery. A restore drill has been done once (RUNBOOK §4).
- [ ] The app's database role is `rag_app` (or equivalent): not a superuser, no `BYPASSRLS`, not the table owner used for migrations. Verify: `GET /api/ready` → `"rls": true`.
- [ ] The database is reachable only from the backend and worker hosts, never from the internet.
- [ ] Node.js matches `engines` in both `package.json` files.
- [ ] At least one worker runs permanently, and restarts on failure.

## Network and hostnames
- [ ] HTTPS everywhere, HTTP redirected. HSTS is sent by both apps in production.
- [ ] The **public** backend hostname exposes only `/api/v1/*` (search, tokens, config, feedback, usage, webhooks), `/widget/*` (the widget and SDK files) and `/api/health`.
- [ ] Proxies don't buffer `text/event-stream` on `/api/v1/search` and allow at least 60 s for it.
- [ ] `/api/admin/*`, `/api/users/*`, `/api/portal/*` and `/admin` are reachable only from the dashboard's network (or a VPN). This also blocks account-lockout attempts against admin and client emails.
- [ ] The dashboard's public hostname serves only `/portal/*` and `/_next/*`; its admin pages are reachable only through the VPN or SSO proxy (ADR-066).
- [ ] `PUBLIC_DASHBOARD_URL` is the dashboard's public origin. Verify: an invitation link created from the internal hostname opens on the public one.
- [ ] `RAG_TRUST_PROXY_HOPS` (backend) and `TRUST_PROXY_HOPS` (frontend) equal the number of proxies in front of each app. Verify: rate-limit log entries show real visitor IPs, not the proxy's.
- [ ] Neither app is reachable except through its proxy (otherwise a caller can choose its own IP for the per-IP limits; SECURITY_REVIEW A1).
- [ ] The dashboard reaches the backend directly on the internal network (so it can forward the visitor IP for the sign-in limit).
- [ ] `PUBLIC_SERVER_URL` is set to the backend's public origin (Payload admin CSRF check, and the address in the dashboard's embed snippets).

## Secrets
- [ ] All secrets come from the host's secret manager; `.env` files are not copied into images or repositories.
- [ ] `RAG_MASTER_SECRET`, `RAG_ENCRYPTION_KEY`, `PAYLOAD_SECRET` are freshly generated for production (never reused from development) and backed up separately from the database.
- [ ] Verify: the frontend build contains none of them (CI job "No server-side values in browser bundles").
- [ ] `gitleaks` passes on the repository history (CI job "secrets").

## Accounts
- [ ] The first Payload admin was created before the backend became public (the first-user screen is open until then).
- [ ] Each person has their own admin account with a strong password; no shared accounts.
- [ ] The dev admin account and the demo clients (`seed:demo`) don't exist in production.

## AI provider (AWS Bedrock, ADR-055)
- [ ] The server's IAM role allows `bedrock:InvokeModel` (and `InvokeModelWithResponseStream`) on the configured models only; no AWS keys are set on the server (RUNBOOK §9).
- [ ] Each client has accepted that questions and page excerpts may be processed in other AWS regions (global inference profiles, PRIVACY.md), or redaction before the model call is in place.
- [ ] `AI_CHAT_RPM/RPD`, `AI_EMBED_RPM/TPM/RPD` match the account's quotas and budget; `AI_CHAT_CLIENT_RPD`, `AI_QUERY_CLIENT_RPD` and `AI_INDEX_CLIENT_RPD` set each client's share (ADR-062).
- [ ] An alert fires on the log event `ai_budget_exhausted` (every client is refused until 00:00 UTC).
- [ ] Model prices entered in Settings → Model prices for every model in use (the `AI_PRICE_*` values are only the fallback), so analytics costs are meaningful.
- [ ] `npm run eval:injection` passes against the production model.

## Per client, before go-live
- [ ] Website crawled; the Documents tab shows the expected pages, none failed unexpectedly.
- [ ] CMS connected with a **read-only** API key (if the client uses Payload); test connection passes; webhook secret installed in the client's CMS.
- [ ] Similarity threshold calibrated with `npm run calibrate` on 30–50 real questions.
- [ ] Monthly quotas set (searches and tokens), alert percentage set.
- [ ] Domain verified (Verification tab) or an override recorded with a reason.
- [ ] Publishable key restricted to the client's exact origins; secret key handed over through a secure channel (shown once).
- [ ] Widget settings reviewed with the client; the embed snippet works on the client's staging site (and its CSP allows the platform).
- [ ] Log retention agreed with the client (default 30 days); "store full answers" only if agreed.

## v2 (multi-website)
- [ ] `/widget/*` is served from the public hostname with its own headers (CORS `*`, immutable caching for versioned paths); a CDN in front keeps them.
- [ ] The dashboard's embed snippets show the public origin (`PUBLIC_SERVER_URL`) and the current widget version's SRI hash (1.1.0).
- [ ] Each client website is verified by DNS, file or meta tag, or has an override whose reason names how ownership was confirmed.
- [ ] Token-mode sites mint tokens bound to their origin (the Integration tab snippet does) and keep the secret key on their server.
- [ ] Site webhooks: the secret is installed on the client's site; a test event shows in the website's audit trail.
- [ ] `maint.usage-rollup` runs (Overview → Activity shows today after the next hour, or after "Refresh now").
- [ ] [SECURITY_REVIEW.md](SECURITY_REVIEW.md): the accepted items (A1–A11) are agreed; follow-ups (A7 dashboard CSP nonce, A8 narrower project-scope policies) are scheduled.
- [ ] [DEPLOYMENT.md](DEPLOYMENT.md) followed: topology, first deployment, smoke test, alerts, restore drill.
- [ ] JavaScript rendering (ADR-064):
  - Chromium's headless shell is installed on the worker image;
  - the worker runs as non-root with Chromium's sandbox on (or the container is locked down as DEPLOYMENT.md §4 describes);
  - `CRAWLER_RENDER_CONCURRENCY` fits the worker's memory;
  - a test website set to Automatic shows rendered pages on its Crawler tab.

## Operations
- [ ] Log shipping and alerts: 5xx rate, `provider_unavailable` rate, worker not running, `/api/ready` failing.
- [ ] Someone owns the RUNBOOK incidents and secret rotation.
- [ ] CI is green on the deployed commit (lint, types, unit, integration, browser tests, audit, bundle scan, gitleaks).
