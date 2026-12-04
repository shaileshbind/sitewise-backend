# Page-update webhooks

A website can tell the platform that pages were created, updated or deleted, so they are refreshed within minutes instead of at the next scheduled crawl. It works from any stack: a CMS hook, a deploy script, or a cron job.

- **Only URLs are sent.** The platform fetches each page from the site itself, with the same rules as a crawl:
  - robots.txt;
  - the website's scope and exclusion rules;
  - a polite request rate.
- **Nothing in the request body is stored as page content.**
- **Domain:** the website's domain must be verified ([domain verification](domain-verification.md)).

## Set up

1. **Create the secret:** dashboard → website → **Crawler** → **Page-update webhook** → **Create webhook secret**. The secret is shown once; store it in the sending system's secret settings.
2. **Find the URL:** the same card shows the webhook path, `/api/v1/webhooks/sites/<sourceId>`. The full URL is the backend's public address plus this path.

## Request

```
POST /api/v1/webhooks/sites/<sourceId>
Content-Type: application/json
X-Rag-Timestamp: <unix seconds>
X-Rag-Signature: v1=<hex HMAC-SHA-256(secret, "<timestamp>.<raw body>")>
```

**Body:** one event, or up to 50 in `events`:

```json
{ "event": "page.updated", "url": "https://www.example.com/pricing", "nonce": "8f2c…" }
```

```json
{ "events": [
  { "event": "page.created", "url": "https://www.example.com/blog/new-post" },
  { "event": "page.deleted", "url": "https://www.example.com/old-offer" }
], "nonce": "1b9e…" }
```

- **`event`:** `page.created`, `page.updated` or `page.deleted`.
- **`page.deleted` is checked, not trusted.**
  - A 404, 410 or `noindex` removes the page from search at once.
  - If the page still answers 200, it is treated as an update.
- **`nonce`:** optional, but recommended. It is a random value per request, so two identical events sent in the same second don't look like a replay.
- **Size:** the body is at most 8 KB, and no other fields are accepted.
- **Signing:** sign the exact bytes you send. The timestamp must be within ±5 minutes of the server's clock, and each signature is accepted once.

## Response

`202 Accepted` with a result per URL:

```json
{ "accepted": true, "queued": 1, "results": [
  { "url": "https://www.example.com/pricing", "outcome": "queued" },
  { "url": "https://partner.example.net/", "outcome": "ignored", "reason": "outside_site" }
] }
```

**Reasons a URL is ignored:**

| Reason | Meaning |
| --- | --- |
| `invalid_url` | Not an absolute http(s) URL |
| `outside_site` | Not on the website's host, its allowed subdomains, or its subdomains when all are crawled |
| `not_a_page` | A file type that is never a page (PDF, image, …) |
| `excluded` | Matches one of the website's exclusion rules |
| `not_verified` | The website's domain isn't verified |
| `website_inactive` | The website or its client is inactive |

**Errors:**

| Status | Meaning |
| --- | --- |
| `401` | The signature or timestamp is wrong, or the request is a replay. The body never says which. |
| `400` | The body isn't valid |
| `413` | The body is over 8 KB |
| `415` | The content type isn't JSON |
| `429` | Too many requests (120 a minute per website after the signature check), or more than 1,000 pages are already waiting. Wait for `Retry-After` seconds and resend. |

**Coalescing:** repeated events for one URL are merged while it waits.

## Examples

### cURL and OpenSSL

```bash
URL="https://rag-api.example.com/api/v1/webhooks/sites/<sourceId>"
BODY='{"event":"page.updated","url":"https://www.example.com/pricing","nonce":"'"$(openssl rand -hex 16)"'"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SITEWISE_WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "$URL" -H 'content-type: application/json' -H "x-rag-timestamp: $TS" -H "x-rag-signature: v1=$SIG" --data-binary "$BODY"
```

### Node.js (18+), e.g. Next.js, Payload or any Node backend

```js
import { createHmac, randomUUID } from 'node:crypto'

/** Reports changed pages. `events`: [{ event: 'page.updated', url: 'https://…' }, …] (at most 50). */
export async function notifyPagesChanged(events) {
  const body = JSON.stringify({ events, nonce: randomUUID() })
  const ts = Math.floor(Date.now() / 1000)
  const sig = createHmac('sha256', process.env.SITEWISE_WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex')
  const res = await fetch(process.env.SITEWISE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rag-timestamp': String(ts), 'x-rag-signature': `v1=${sig}` },
    body,
  })
  if (res.status === 429) return { retryAfter: Number(res.headers.get('retry-after') ?? 60) }
  if (!res.ok) throw new Error(`page webhook failed: HTTP ${res.status}`)
  return res.json()
}
```

### WordPress (must-use plugin)

Save as `wp-content/mu-plugins/sitewise-page-updates.php`. Put the URL and secret in `wp-config.php`:

```php
define('SITEWISE_WEBHOOK_URL', 'https://rag-api.example.com/api/v1/webhooks/sites/<sourceId>');
define('SITEWISE_WEBHOOK_SECRET', 'whsec_…');
```

```php
<?php
/**
 * Plugin Name: Sitewise page updates
 * Description: Tells the AI search platform when public posts and pages are published, updated or removed.
 */

function sitewise_notify(string $event, string $url): void {
    if (!defined('SITEWISE_WEBHOOK_URL') || !defined('SITEWISE_WEBHOOK_SECRET') || $url === '') return;
    $body = wp_json_encode(['event' => $event, 'url' => $url, 'nonce' => wp_generate_uuid4()]);
    $ts = (string) time();
    $sig = hash_hmac('sha256', $ts . '.' . $body, SITEWISE_WEBHOOK_SECRET);
    wp_remote_post(SITEWISE_WEBHOOK_URL, [
        'headers' => ['Content-Type' => 'application/json', 'X-Rag-Timestamp' => $ts, 'X-Rag-Signature' => 'v1=' . $sig],
        'body' => $body,
        'timeout' => 3,
        'blocking' => false,
    ]);
}

function sitewise_is_public($post): bool {
    return $post instanceof WP_Post && is_post_type_viewable($post->post_type) && !wp_is_post_revision($post) && !wp_is_post_autosave($post);
}

// Published for the first time, or updated while published.
add_action('transition_post_status', function ($new, $old, $post) {
    if (!sitewise_is_public($post)) return;
    if ($new === 'publish') sitewise_notify($old === 'publish' ? 'page.updated' : 'page.created', get_permalink($post));
    // Unpublished (draft, private, …). Trashing is reported by the hook below, which still sees the public URL.
    elseif ($old === 'publish' && $new !== 'trash') sitewise_notify('page.deleted', get_permalink($post));
}, 10, 3);

// Trashed or deleted: the permalink is read before WordPress changes it.
add_action('wp_trash_post', function ($post_id) {
    $post = get_post($post_id);
    if (sitewise_is_public($post) && $post->post_status === 'publish') sitewise_notify('page.deleted', get_permalink($post));
});
```
