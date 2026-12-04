# Client API v1

For a site's own code: a custom search box, server-side search, or anything the widget doesn't cover. Base URL: the platform's address, e.g. `https://ai.example.com`.

## Credentials

| Credential | Where it may be used | Endpoints |
| --- | --- | --- |
| Secret key `rag_sk_…` | Servers only (no CORS) | All, including `auth/token` and `usage` |
| Publishable key `rag_pk_…` | Browsers, from the website's allowed origins | `config`, `search`, `feedback` |
| Access token `rag_at_…` | Browsers: minted by the site's backend, valid 1–60 minutes | `config`, `search`, `feedback` |

- **Header:** `Authorization: Bearer <credential>`.
- **Errors:** every error is `{ "error": { "code", "message", "requestId" } }`, with an `X-Request-Id` header. Quote the request ID when reporting a problem.
- **CORS:** browsers get CORS headers only for allowed origins. They can read `X-Request-Id` and `Retry-After`.

## POST /api/v1/search

```bash
curl -sS https://ai.example.com/api/v1/search \
  -H "Authorization: Bearer $AI_SEARCH_SECRET_KEY" -H 'content-type: application/json' \
  -d '{"query":"What is the return policy?"}'
```

```json
{
  "requestId": "req_…",
  "answer": "Returns are free within 30 days [c1].",
  "insufficientContext": false,
  "sources": [{ "id": "c1", "pageId": "123", "title": "Returns", "url": "https://shop.example/returns", "snippet": "…", "similarity": 0.82 }],
  "usage": { "inputTokens": 1210, "outputTokens": 64, "estimated": false },
  "conversation": { "id": "5f0c…", "turn": 1, "token": "cv1.…" }
}
```

- **Answer:** plain text. `[cN]` markers point at `sources`; render them as links only to `sources[].url`.
- **No answer:** `insufficientContext: true` comes with a fixed "not enough information" answer and no sources.
- **Usage:** the answer model's tokens as the provider reported them. For a follow-up, this includes the question rewrite.
- **Query:** at most 500 characters.

### Follow-up questions

Send the previous answer's `conversation.token` with the next question, and the platform reads that question in the light of the conversation ("and how much is it?").

```bash
-d '{"query":"And how much is it?","conversation":"cv1.…"}'
```

- **How it works:** the question is rewritten as a standalone question for the search. The answer sees the earlier turns only to understand the question; its facts and sources still come from the website. The response has a new `conversation.token` for the question after.
- **The token:** it is sealed by the platform, so it can't be read or changed. It works only on the website that issued it and holds the last three turns. Nothing about the conversation is stored on the platform.
- **Expiry:** 30 minutes after the last answer, or 24 hours after the first question. After that, the answer is `409 conversation_expired`: ask the question again without a token to start a new conversation (the widget does this by itself).
- **Optional:** a question without a token starts a new conversation.

### Streaming (`"stream": true`)

The response is `text/event-stream`. Every event's data is JSON:

```
event: status   data: {"stage":"retrieving"}
event: status   data: {"stage":"generating"}
event: answer   data: {"delta":"Returns are free within "}      ← pieces of the already-checked answer
event: sources  data: {"sources":[…]}
event: done     data: {"requestId":"req_…","insufficientContext":false,"usage":{…},"conversation":{…}}
event: error    data: {"error":{"code":"…","message":"…","requestId":"…"}}
```

- **What streams:** only text that has passed the same checks as a JSON answer. The early events are progress.
- **Errors before the stream:** authentication, rate-limit, quota, validation and `conversation_expired` errors come back as normal JSON errors before the stream opens.
- **Connection:** a `: ping` comment comes every 15 s, and the stream closes after 60 s.

## POST /api/v1/auth/token (secret key)

```bash
curl -sS https://ai.example.com/api/v1/auth/token \
  -H "Authorization: Bearer $AI_SEARCH_SECRET_KEY" -H 'content-type: application/json' \
  -d '{"ttlSeconds":600,"origin":"https://www.example.com","subject":"user-42"}'
# → 201 {"accessToken":"rag_at_…","tokenType":"Bearer","expiresAt":"2026-…Z"}
```

- **Limit:** 120 tokens a minute per key.
- **Stops at once:** a token stops working at the next request if its secret key is revoked, or if the website or client is deactivated.

## GET /api/v1/config

The widget's public settings: `{ website: { name }, widget: { … }, limits: { maxQueryChars }, streaming }`.

## POST /api/v1/feedback

```json
{ "requestId": "req_…", "rating": "up", "comment": "optional, at most 500 characters" }
```

- **Response:** `204`.
- **Which searches:** only this website's searches from the last 7 days. One rating per search; the last one counts.
- **Comments:** stored redacted.

## GET /api/v1/usage (secret key)

This calendar month (UTC), for the website and for the client across its websites, with the quotas and what is `remaining` (`null` means no limit).

## Page-update webhooks

See [site-webhooks.md](site-webhooks.md).

## Limits

- **Search, per minute:** set by the client's plan, separately for secret keys and browser credentials. Browser credentials also have a daily ceiling.
- **Access tokens:** they share their parent key's browser limit, plus 10 a minute per visitor when minted with a `subject`.
- **Over the limit:** answers are `429` with `Retry-After`.

## SDK

The SDK is plain ES modules with no dependencies and TypeScript types. It is served next to the widget: `https://<platform>/widget/1.1.0/sdk/browser.js` and `server.js`, with `.d.ts` files. Save them into your project, or import them by URL in a browser.

**Browser:**

```js
import { AISearch } from './ai-search/browser.js'

const search = new AISearch({ baseUrl: 'https://ai.example.com', siteKey: 'rag_pk_…' })
// or: new AISearch({ baseUrl, getToken: () => fetch('/api/ai-search-token', { method: 'POST' }).then((r) => r.json()) })
const result = await search.searchStream('What is the return policy?', {
  onStatus: (stage) => showProgress(stage),
  onDelta: (_piece, soFar) => showText(soFar),
})
await search.feedback(result.requestId, 'up')
```

**Server (Node ≥ 18):**

```js
import { AISearchServer } from './ai-search/server.js'

const ai = new AISearchServer({
  baseUrl: 'https://ai.example.com',
  secretKey: process.env.AI_SEARCH_SECRET_KEY,
  webhook: { sourceId: process.env.AI_SEARCH_WEBHOOK_SOURCE, secret: process.env.AI_SEARCH_WEBHOOK_SECRET },
})
const token = await ai.createAccessToken({ origin: 'https://www.example.com', subject: userId })
const answer = await ai.search('What is the return policy?')
const month = await ai.usage()
await ai.notifyPageChanged([{ event: 'page.updated', url: 'https://www.example.com/returns' }])
```
