# Data handling and privacy

What the platform stores, where data goes, and for how long. Share the relevant parts with each client before onboarding.

## What is processed
- **Public website content** of the client's own site: pages a visitor could read, fetched while respecting robots.txt. Hidden text is removed.
- **Published CMS content** (if connected): only records the client's read-only API key can read and that are published. Drafts are skipped.
- **Search questions** from visitors of the client's site, and the answers.

No visitor accounts, cookies or tracking are used by the search API. The widget sets no cookies, uses no browser storage and makes no third-party requests; requests to the platform never carry cookies.

## Where data goes
- **AWS Bedrock** (our AWS account, region `ap-south-1`) receives page text (Cohere Embed v4, to create embeddings), visitor questions, and the retrieved page excerpts (Claude Haiku 5.5, to write answers).
  - **Global routing:** in Mumbai these models are available only through AWS global cross-region inference, so a request may be **processed in another AWS region**. Data at rest stays in our database.
  - **Client sign-off pending.** If a client does not accept processing outside India, personal details must be removed from visitor questions before the model call. Not built yet: the plan is to apply the existing log redaction (emails, phone and card numbers) to the prompt too, per client.
  - Model-invocation logging is off, so prompts and answers are not written to CloudWatch or S3.
  - AWS states that Bedrock does not store prompts and completions, does not use them to train models, and does not pass them to the model providers (Anthropic, Cohere).
- **Previously Google Gemini.** Until the switch to Bedrock (ADR-055), page text and questions went to the Gemini API. Embeddings created by Gemini stay in the database (space 1) until retired; no new content is sent to Google.
- **Domain verification** (Phase 5): the worker looks up DNS TXT records of the client's domain and fetches `/.well-known/sitewise-verification.txt` and the start page of the client's own site, with the crawler's user agent. Only the token match and a short result are stored.
- **Page-update webhooks:** the client's site sends us page URLs, never content. URLs wait in a queue until refreshed (unprocessed ones are dropped after 7 days); the request bodies aren't stored.
- No other third party receives client content.

## What is stored, and for how long

| Data | Stored | Kept |
| --- | --- | --- |
| Page and CMS text, chunks, embeddings | Postgres, per client, isolated by row-level security | Until the page disappears from the site/CMS, or the client is deleted |
| Search logs: redacted question, status, latency, token counts; for conversations (Phase 10) a random conversation ID, the turn and a follow-up's rewritten question, redacted the same way | Postgres | `log_retention_days` per client (default 30), then deleted daily |
| Full answers in search logs | Only if "store full answers" is on for the client | Same retention |
| Client API keys | Hash only (HMAC-SHA-256); the key is shown once | Until revoked or the client is deleted |
| CMS API key, webhook secret | Encrypted (AES-256-GCM) | Until disconnected or the client is deleted |
| Conversation token (follow-up questions, ADR-065) | Only with the caller (the widget's memory, or the client's server), sealed so it can't be read: the last three turns, answers shortened | 30 minutes after the last answer, 24 hours at most; never stored on the platform |
| Audit log (admin actions, refused requests) | Postgres, append-only; IP addresses of the actor; for playground searches, the admin's question (redacted) | Kept, also after a client is deleted (accountability) |
| Domain verifications: host, method, token, matched record, override reason | Postgres, per website | Until the website is deleted |
| Answer feedback: rating and comment (redacted like queries) | Postgres, per search | With its search log (log retention) |
| Daily analytics: counts of searches, outcomes, feedback, latency, tokens and cost per website, key and day (no questions or answers) | Postgres, per website | Until the website is deleted (they outlive log retention by design) |
| AI usage events: kind, model, token counts, key and channel per call | Postgres, per website | Until the website is deleted |
| Access tokens | Not stored. A visitor ID passed as `subject` is kept only as an HMAC inside the token | Token lifetime (at most 1 hour) |
| Webhook secret | Encrypted (AES-256-GCM) | Until rotated or the website is deleted |
| Admin accounts | Payload users table: email, password hash | Until removed |
| Client logins (ADR-066): email, optional name, role, password hash (scrypt), last sign-in, failed-attempt count | Postgres, per client, row-level security | Until the login is removed or the client is deleted |
| Client sessions and one-time links | HMAC of the token only, with times; no IP address or browser details | Deleted a day after they end (hourly clean-up) |

**Redaction:** questions are stored with email addresses, phone numbers, card-like numbers and similar patterns removed.

## Deletion
Deleting a client stops its keys at once and permanently deletes all its content, logs and keys after the grace period (default 7 days, 0–90). Audit entries remain. Backups follow the backup retention of the database host.

## Client checklist
- Agree on log retention and whether full answers may be stored.
- Agree that questions and page excerpts may be processed by AWS outside India (global routing, see above), or plan question redaction before the model call.
- The client's own privacy notice should mention that site search questions are processed by the platform and AWS.
