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
  "answerType": "answer",
  "sources": [{ "id": "c1", "pageId": "123", "title": "Returns", "url": "https://shop.example/returns", "snippet": "…", "similarity": 0.82 }],
  "relatedQuestions": ["How do I start a return?", "Do you refund shipping costs?"],
  "usage": { "inputTokens": 1210, "outputTokens": 64, "estimated": false },
  "conversation": { "id": "5f0c…", "turn": 1, "token": "cv1.…" }
}
```

- **Answer type:** `chat` (greetings, thanks, "who are you": a fixed reply), `answer`, `partial` (answered in part, or a wrong assumption corrected: "I couldn't find an office in that city; the offices are…"), `not_found` and `off_topic`. Show a "no answer found" card only for `not_found`, and always show the answer text. `insufficientContext` is kept for older callers: true for `not_found` and `off_topic`.
- **Related questions:** up to three questions the visitor might ask next, answerable from the same pages and not already asked; empty for small talk and when nothing was found.
- **Source links:** when the crawled site is a copy of another (a staging site whose pages declare `www.example.com` as canonical), links point to the public site.
- **Answer:** plain text. `[cN]` markers point at `sources`; render them as links only to `sources[].url`.
- **Sources:** one per page, numbered `c1`, `c2`… in the order the answer first cites them. Markers side by side are in ascending order, without repeats.
- **No answer:** `insufficientContext: true` comes with a fixed reply naming the website as it is named in the dashboard ("I couldn't find an answer to that on the Acme website."). When the site has pages about the topic that don't answer the question (e.g. the careers page for a question about one job), up to three of them come as `sources` to try, and the reply adds "These pages may help." Otherwise `sources` is empty.
- **Small talk:** a greeting, thanks or goodbye gets a short fixed reply (a greeting gets the website's welcome message) with no sources, `insufficientContext: false`, no AI tokens, and it isn't counted against the quota.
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
event: done     data: {"requestId":"req_…","insufficientContext":false,"answerType":"answer","relatedQuestions":[…],"usage":{…},"conversation":{…}}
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

The widget's public settings: `{ website: { name }, widget: { … }, assistant: { brandName, assistantName, helpTopics, contactUrl, contactEmail }, limits: { maxQueryChars }, streaming }`.

- **`assistant`:** who the assistant speaks for, read from the site's own pages (its `og:site_name` or page-title suffix, its contact page and email, the kinds of pages it has) unless an administrator set them. Use it for a greeting before the first question.
- **`widget.suggestedQuestions`:** the administrator's questions, or, when none are set, starter questions made from the kinds of pages the site has ("What services does Acme offer?").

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
