# Connecting a client's Payload CMS

This guide connects a client's own Payload CMS so its **published** blogs, pages, case studies and other public collections are indexed for that client's search. It is model B from ADR-002: the platform reads the client's CMS through its REST API with a read-only key. The client's CMS keeps running on its own infrastructure and database (Postgres or MongoDB).

## 1. In the client's CMS: a read-only API user

1. Add a user (or a dedicated auth collection) for the platform, with **API keys enabled** (`auth: { useAPIKey: true }`).
2. Give it **read access only**, and only to the collections that should be searchable. Access control is enforced by the client's CMS. The platform also filters to `_status: published` and never requests drafts.
3. Generate its API key. The administrator enters it in the platform dashboard (step 2). Never send it over chat or email.

## 2. In the platform: connect the CMS

`PUT /api/admin/v1/clients/:projectId/cms` (dashboard: Client → CMS):

```json
{
  "apiKey": "<read-only key>",
  "config": {
    "baseUrl": "https://cms.client.com",
    "authCollection": "users",
    "collections": [
      {
        "slug": "posts",
        "titleField": "title",
        "slugField": "slug",
        "bodyFields": ["content"],
        "urlPattern": "https://www.client.com/blog/{slug}",
        "publishedAtField": "publishedAt",
        "publication": "status"
      },
      {
        "slug": "pages",
        "slugField": "slug",
        "bodyFields": ["hero.richText", "layout"],
        "urlPattern": "https://www.client.com/{slug}"
      }
    ]
  }
}
```

**Checks the platform applies:**
- `baseUrl` passes the same SSRF checks as a website URL: public addresses only, ports 80/443, no credentials in the URL. Every request goes only to that exact origin, and the key is never sent anywhere else, not even after a redirect.
- Every `urlPattern` must be on the client's own website, so CMS content can never cite another domain.
- `bodyFields` can be rich text (Lexical in Payload 3, Slate in Payload 2), blocks/arrays, textarea or HTML. Within blocks, only text is kept; IDs, URLs, media and settings are dropped.
- `publication: "status"` (the default) indexes only records whose `_status` is `published`. Use `"always"` only for a collection without drafts whose records are all public.

**What the response gives you:**
- The **webhook URL path** (`/api/v1/webhooks/payload/<source id>`).
- On first connection only, the **webhook secret**. Store it in the client CMS immediately (step 3); it is never shown again. `POST …/cms/rotate-webhook-secret` issues a new one, and the old secret stops working at once.

**Then:**
- `POST …/cms/test` checks reachability and published counts, and whether the first record of each collection maps to an indexable document. It returns no content.
- `POST …/cms/syncs` runs the **backfill**, a full index of everything published. Progress and per-record errors are shown on the run.

## 3. In the client's CMS: the change notification hook

Copy `backend/src/rag/cms/clientHook.ts` into the client's Payload project (for example `src/hooks/ragWebhook.ts`) and add it to each indexed collection:

```ts
import { ragWebhookHooks } from '../hooks/ragWebhook'

const rag = ragWebhookHooks({
  url: process.env.RAG_WEBHOOK_URL!, // https://<platform-api>/api/v1/webhooks/payload/<source id>
  secret: process.env.RAG_WEBHOOK_SECRET!, // from step 2, server-side env only
})

export const Posts: CollectionConfig = {
  slug: 'posts',
  // ...
  hooks: {
    afterChange: [rag.afterChange],
    afterDelete: [rag.afterDelete],
  },
}
```

**What the hook does:**
- It sends only `{ collection, id, operation, nonce }`, signed with HMAC-SHA-256 over `<timestamp>.<body>`. Content is never sent; the platform re-reads the record with the read-only key and decides what to do.
- It **never blocks or fails a save**. It is fire-and-forget with a 3-second timeout, and errors are swallowed.
- If a notification is lost (network, deploy, a bulk operation that skipped hooks), the platform's **reconciliation**, which runs every 6 hours, compares the published records with what is indexed and repairs the difference.

| Event in the CMS | What the platform does |
| --- | --- |
| First publish | Indexes the record |
| Published record updated | Re-indexes it; skipped if the content hash is unchanged |
| Draft saved | Nothing (the published version is unchanged) |
| Unpublish | Removes it from search |
| Delete | Removes it from search |
| Slug change | Updates the URL, and therefore the citations |

**Webhook security:**
- Signatures older or newer than 5 minutes are refused, and each signature is accepted only once.
- Bad, stale and replayed requests all get the same `401`.
- Events for inactive clients, disabled connections or collections that aren't configured are accepted (`202`) and dropped.

## CMS copy and crawled copy of the same page

When a CMS record's URL is also found by the website crawler, the **CMS copy wins**:
- The crawled copy is kept but marked `superseded` and left out of search.
- If the record is unpublished or deleted, or its slug changes, the crawled copy comes back automatically.

## Disconnecting

`DELETE /api/admin/v1/clients/:projectId/cms` removes:
- all CMS documents from search (crawled copies they replaced come back);
- the sync history and the encrypted key and secret.

Then remove the hook and the API user from the client's CMS.

## Assumptions to confirm per client CMS

- **Drafts behaviour:** Payload keeps the last published version in the main record and the newer draft separately, and REST reads without `draft=true` return the published version. This is how Payload 2 and 3 behave with drafts enabled. Test connection (step 2) confirms the mapping for each collection.
- **Hooks:** collection hooks run for admin, REST, GraphQL and Local API changes. For bulk operations or scripts that bypass hooks, reconciliation is the backstop.
