# Search widget

One script tag adds an AI search assistant to any website. It answers from the website's own indexed pages, with numbered links to its sources.

- **Copy-ready snippets:** the dashboard's **Integration** tab has snippets with this website's values.
- **Settings:** name, welcome text, suggested questions, colours, position and more are on the same tab, with no change to the site needed.

## Choose a mode

| | A. Publishable site key | B. Short-lived tokens |
| --- | --- | --- |
| Site needs a backend | No | Yes (one small route) |
| What is in the page | A publishable key `rag_pk_…`; it can only search, and only from the website's allowed origins | Nothing permanent: the widget fetches a 10-minute token from the site's own route |
| Who may search | Anyone on the site | Whoever the site's route decides (e.g. signed-in users only) |
| Per-visitor limits | No (per key) | Yes, when the route passes a `subject` |
| Typical use | Public marketing and shop sites | Portals, member areas, apps |

Either way:
- **Secret key:** a secret key `rag_sk_…` never goes in a page. The SDK refuses one.
- **Allowed origins:** add the site's exact origin (`https://www.example.com`) to the website's allowed origins first (dashboard → Keys & origins).

## A. Publishable site key

```html
<script src="https://<platform>/widget/v1/ai-search.js" data-site-key="rag_pk_…" async></script>
```

## B. Tokens from the site's backend

```html
<script src="https://<platform>/widget/v1/ai-search.js" data-token-url="/api/ai-search-token" async></script>
```

**What the widget does:**
- It `POST`s to `data-token-url` (sending the site's own cookies, same origin only) and expects `{ "accessToken": "rag_at_…", "expiresAt": "…" }`.
- It renews the token 60 s before it expires, and once more if the platform refuses it.

**The route** exchanges the website's secret key for a token with `POST /api/v1/auth/token`:

| Field | Meaning |
| --- | --- |
| `ttlSeconds` | 60–3600, default 600 |
| `origin` | Binds the token to one page origin; it must be one of the allowed origins |
| `subject` | Your user ID, for a limit of 10 searches a minute per visitor. It is stored only as an HMAC. |

### Next.js (App Router)

```ts
// app/api/ai-search-token/route.ts
export async function POST() {
  // Check your own session here if only signed-in visitors may search.
  const res = await fetch(`${process.env.AI_SEARCH_URL}/api/v1/auth/token`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.AI_SEARCH_SECRET_KEY}`, 'content-type': 'application/json' },
    // Binds the token to your site's pages (must be one of the website's allowed origins).
    body: JSON.stringify({ ttlSeconds: 600, origin: 'https://www.your-site.example' }),
    cache: 'no-store',
  })
  return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}
```

```tsx
// app/layout.tsx (or one page)
import Script from 'next/script'

<Script src={`${process.env.NEXT_PUBLIC_AI_SEARCH_URL}/widget/v1/ai-search.js`} data-token-url="/api/ai-search-token" strategy="afterInteractive" />
```

With the server SDK (`sdk/server.js`, see [rest-api.md](rest-api.md)) the route is:

```ts
const tokens = new AISearchServer({ baseUrl: process.env.AI_SEARCH_URL!, secretKey: process.env.AI_SEARCH_SECRET_KEY! })
return Response.json(await tokens.createAccessToken({ subject: session.userId }))
```

### React (any bundler)

```tsx
import { useEffect } from 'react'

export function AISearchWidget({ siteKey, platform }: { siteKey: string; platform: string }) {
  useEffect(() => {
    if (document.querySelector('script[data-ai-search-loader]')) return
    const s = document.createElement('script')
    s.src = `${platform}/widget/v1/ai-search.js`
    s.async = true
    s.dataset.siteKey = siteKey
    s.dataset.aiSearchLoader = ''
    document.body.appendChild(s)
  }, [siteKey, platform])
  return null
}
```

For a search box inside your own UI, use the browser SDK instead of the widget ([rest-api.md](rest-api.md)).

### WordPress

**Plugin snippet:** add to a small plugin or the theme's `functions.php`, and use the site key from the dashboard:

```php
add_action('wp_footer', function () {
    echo '<script src="https://<platform>/widget/v1/ai-search.js" data-site-key="rag_pk_…" async></script>';
});
```

**Page updates:** to have changed pages refreshed within minutes, add the snippet in [site-webhooks.md](site-webhooks.md#wordpress-must-use-plugin).

## Options (attributes on the script tag)

| Attribute | Meaning |
| --- | --- |
| `data-site-key` | Mode A: the publishable key |
| `data-token-url` | Mode B: the site's token route (relative or absolute URL) |
| `data-mode="inline"` + `data-target="#search"` | Render inside an element instead of as a floating button. The website's "Inline" position does the same. |
| `data-language` | `en`, `fr`, `de` or `es` for the widget's own labels; overrides the dashboard setting |
| `data-api` | The platform's address, if the script is served from somewhere else |

**Opening from the page's own buttons:** once loaded, `window.AISearch.open()`, `.close()` and `.ask("question")` work, e.g. from a site's own "Ask us" button.

## Versions and SRI

- **`/widget/v1/ai-search.js`:** always the newest 1.x, cached for 5 minutes.
- **`/widget/1.1.0/ai-search.js`** (or any published version): never changes. Pin it with the `integrity` hash shown on the Integration tab, and add `crossorigin="anonymous"`.

## Content Security Policy

If the site sends a CSP, it must allow the platform's origin:

```
script-src … https://<platform>;
connect-src … https://<platform>;
img-src … https:   (only if the widget shows a logo)
```

**Styles:** the widget's styles are applied as a constructed stylesheet, so `style-src` needs no change.

## What the widget does and doesn't do

- **Isolated:** it renders in a shadow root; the page's CSS can't reach in and the widget's can't leak out.
- **Text only:** answers, titles and settings are inserted as text, never as HTML. Source links go only to the pages' own http(s) addresses, with `rel="noopener noreferrer nofollow"`.
- **No tracking:** no cookies, no localStorage, no third-party requests. Tokens are held in memory only.
- **Follow-up questions (1.1.0):** each question continues the conversation, so a visitor can ask "and how much is it?". The conversation lives in the widget's memory: **New conversation** starts over, and so does a page reload. After 30 minutes without a question, the next one starts a new conversation and the widget says so.
- **No account:** visitors need no account. Their questions are stored redacted (emails, phone and card numbers removed) for the website's log retention.
