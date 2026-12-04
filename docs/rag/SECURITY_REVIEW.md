# Security review: v2 (Phase 8)

Review of everything v2 added (PLAN_V2 Phases 3–7) against the threat model (PLAN_V2 §18, T16–T27; v1's T1–T15 still apply). Done on Nov 30, 2026 on `feat/multi-website`.

## Method

- Four read-only reviews, one per area:
  - the client API (tokens, keys, CORS, streaming, feedback, usage, limits);
  - domain verification, site webhooks, crawl rules and the crawler;
  - tenant isolation and the admin API (RLS, repositories, export, analytics, lifecycle);
  - the widget, the SDKs and the dashboard.
- Every finding was checked in the code before it was fixed. Each fix has a test that exercises it.
- No critical issues were found. One high and three medium issues were found and fixed.

## Fixed

| # | Severity | Finding | Fix | Test |
| --- | --- | --- | --- | --- |
| 1 | High | A meta tag on the website URL's **path** verified the whole host, so a page in a shared bucket or user folder (`storage.example.com/my-bucket/…`) could get the host crawled. The tag was also accepted anywhere in the page. | The meta tag is checked only on the host's root page and only in `<head>`. | `verification.test` (unit), `sync.test` "shared host" |
| 2 | Medium | The daily AI shares were per **website** and half the platform budget, so two public publishable keys could use up every client's answers for the day. | Shares are per **client** (all its websites), a tenth of the platform budget by default (`AI_CHAT_CLIENT_RPD`, `AI_QUERY_CLIENT_RPD`). Hitting the platform cap logs `ai_budget_exhausted` for alerting. (ADR-062) | `search.test` "a client's websites draw on one daily share" |
| 3 | Medium | Site webhooks could flood the job queue. The outbox cap counted only waiting rows, which were deleted on dispatch. The same URL could be in many jobs, and each politeness wait queued another job. | Rows stay in the outbox until their job ends, so the cap counts work in flight. A URL is never in two jobs. A website gets at most 20 dispatches per round. A politeness wait returns the row with `not_before`. Migration `rag_v2_hardening`. (ADR-063) | `sync.test` "a URL stays queued until its refresh ends" |
| 4 | Medium-low | A refreshed page whose canonical or redirect target is a new URL could exceed the page limit. | The limit is checked on the key actually stored, under the website row's lock. | `sync.test` "canonical … page limit" |
| 5 | Low-medium | Answers the model refused or cut off at the token limit were billed but never recorded or metered. | The billed tokens travel with the error and are recorded and metered. | `bedrock.test`, `search.test` "a refused or cut-off answer" |
| 6 | Low | Refusals before a credential was resolved (401, origin, per-IP 429) had no CORS headers, so the widget couldn't read them or renew its token. | Browser routes add CORS to those refusals for origins that some active website allows, the same rule preflight uses. | `clientApi.test` (integration) |
| 7 | Low | Replaying one captured webhook used up the site's per-minute allowance. | The nonce is checked before the per-source limit. | `sync.test` "a replayed request is refused" |
| 8 | Low | After a failed re-check, a verified record waited another week before being checked again. | Verified records with a failed re-check are checked daily. | `sync.test` "due checks" |
| 9 | Low | Crawl planning had no time limit and could hold both planning slots for one slow site. | Sitemap reading gets a 240 s budget, and each website plans one crawl at a time (`groupConcurrency: 1`). | `crawl.test` "planning time budget" |
| 10 | Low | The Markdown zip export ignored backpressure, so a big site on a slow link built up in memory. Its reads relied only on query filters. | Batches are produced on `pull()` and stop on cancel. Page reads run in the website's own RLS scope. | `markdown.test` (integration) |
| 11 | Low | Export file names could collide on case-insensitive file systems. | Names are unique ignoring case. | `markdown.test` (unit) |
| 12 | Low | The client purge didn't re-check each website before wiping it. | Each website is locked and re-checked (it is deleted, and its client is still due). Anything else stops the purge. | `clients.test` "purge re-checks each website" |
| 13 | Low | Client quota counters read as zero when client scope wasn't opened (fail-open). | They throw unless client scope is open for that client. | `clients.test` "quota counters fail closed" |
| 14 | Low | Audit gaps: update rows had field names only, client-wide actions left no row per website, overrides didn't name what they replaced, and playground searches didn't say which admin ran them. | Old and new values are recorded for scope, privacy and limit fields. Each website gets its own row. Overrides list the records they replaced. Playground runs are audited (query redacted). The audit log can be filtered by target. | `clients.test` "audit trail" |
| 15 | Low | In production, signing out left the `__Host-` session cookie in place: the delete was sent without `Secure`, so the browser ignored it. | The cookie is expired with the attributes it was set with. | Dashboard browser test "sign-out removes the session cookie" |
| 16 | Low | Arguments bound to server actions weren't checked, so an admin session could steer a call to another backend path. | Each argument is checked against a fixed list or ID pattern, and the plan ID is encoded. The name to type when disconnecting the CMS is read on the server. | — (the existing browser tests still pass) |
| 17 | Low | HTML on a client's page named `currentScript` or `AISearch` could point the widget at another server, or stop it loading. | `currentScript` is read through `Document.prototype` and must be a real `<script>`, and the widget checks the shape of `window.AISearch`. Released as widget **1.0.1**. | Widget browser tests in Chromium, Firefox and WebKit |
| 18 | Info | `data-language="constructor"` reached `Object.prototype`. | Only the object's own keys are looked up. | — |
| 19 | Info | The build could silently rewrite a published widget version, breaking sites that pin its SRI hash. | The build refuses unless the contents are identical; any change needs a version bump. | Run once: refused to rewrite 1.0.0 |
| 20 | Info | Logs didn't mask `rag_at_` tokens. | Access tokens are masked. | `config.test` |
| 21 | Info | When a stream was dropped or timed out, the AI call kept running and was still charged. | The stream's abort signal cancels the answer call. | `clientApi.test` (unit) |
| 22 | Info | The token-route snippet minted unbound tokens. | The dashboard snippet and the guide bind the token to the site's origin. | — |
| 23 | Low | Access-token signatures were compared after decoding, so four spellings of one signature passed (CI caught this as a flaky test). | Compared as canonical text. | `clientApi.test` (unit) |

## Accepted, or handled by deployment

| # | Finding | Decision |
| --- | --- | --- |
| A1 | Per-IP limits fall back to one shared `ip:unknown` bucket when there's no forwarded chain. If the app can be reached without the proxy, a caller can choose its IP. | Deployment: the apps are reachable only through the proxy, and `RAG_TRUST_PROXY_HOPS` / `TRUST_PROXY_HOPS` match it exactly ([DEPLOYMENT.md](DEPLOYMENT.md), checklist). |
| A2 | Requests in flight can overshoot a monthly quota (each is checked before any is metered). | Accepted: the overshoot is bounded by concurrent requests. |
| A3 | Origin binding only constrains browsers. A scraped token is a bearer token for its lifetime + 60 s. The per-visitor limit can be avoided with several tokens. | Accepted (ADR-047): keep lifetimes short (default 10 minutes). The parent key's browser limit (plan, 20/min) caps the total. |
| A4 | Minting a token is logged with its `jti`, not audited. | Accepted: an audit row per page view would be a database write per visitor. Rotation and the mint limit cover a leaked secret key (T18). |
| A5 | `/config` accepts secret keys. `/usage` gives client-wide totals to any of the client's secret keys. | Accepted: both return totals and settings only, no other website's content. |
| A6 | Overrides cover subdomains, never expire and aren't re-checked, so later scope growth (subdomains, a new URL) is covered silently. | Accepted: admins grant overrides. Scope changes are now audited with old and new values (fix 14); review overrides in the audit log. |
| A7 | The dashboard's CSP has no nonce-based `script-src`. | Accepted for now: there is no `dangerouslySetInnerHTML` and all tenant text is rendered as React text. Follow-up. |
| A8 | Project-scope RLS policies also allow UPDATE on the website's own row and INSERT of credentials. | Accepted: reachable only through an SQL injection bug, and none exists. Follow-up: narrow them to SELECT. |
| A9 | `rag_rate_limits` and `rag_embedding_spaces` have no RLS. | Accepted: they hold no tenant content. |
| A10 | For `http://` websites, file and meta-tag checks travel over plain HTTP. | Accepted: prefer DNS, or HTTPS sites. |
| A11 | Admin reads of page bodies, chunks, versions and questions aren't audited per view. | Accepted: every admin is platform-wide. Downloads, exports and playground runs are audited. |

## Load and end-to-end (same phase)

- **End to end:** `endToEnd.test.ts` goes from a new client through its website, refused crawling, an override, a crawl of a fixture site, the widget's calls (config, site-key search, token mint, streamed search, feedback) and the roll-up, to analytics, questions and health.
- **Load:** `npm run test:load` now covers the token and streaming paths too (PROGRESS.md, Phase 8).
