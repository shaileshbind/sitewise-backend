# Domain verification

Before a website is crawled for the first time, its owner proves they control the domain. Search is never blocked by this; crawls, scheduled recrawls and page-update webhooks are.

The website's **Verification** tab in the dashboard shows the exact values for each method, with copy buttons. Any one method is enough.

## Methods

| Method | What the site owner adds | Covers |
| --- | --- | --- |
| DNS TXT record | On the website's host or any parent domain: `sitewise-site-verification=<token>` | That domain **and every subdomain** |
| File | `https://<host>/.well-known/sitewise-verification.txt` containing the token (alone on a line) | That host |
| Meta tag | `<meta name="sitewise-site-verification" content="<token>">` in the `<head>` of the website's start page | That host |
| Admin override | A platform administrator records a reason (10–500 characters); audited | The whole website, including subdomains |

Notes:

- **Same site:** the `www.` and bare forms of a host count as the same site, as they do for crawling. A file on `example.com` also covers `www.example.com`.
- **Redirects:** the file and meta-tag checks follow redirects only within that host (and its `www.` or bare twin). A redirect to another host fails the check.
- **The token** is random and different for every website. It isn't a secret: it only proves who could publish it.
- **Example:** to verify `www.example.com` by DNS, add a TXT record on `example.com` (or on `www.example.com`):

  ```
  example.com.  TXT  "sitewise-site-verification=k3q…(32 characters)"
  ```

## Subdomains

- **"Also crawl subdomains" (every subdomain):** needs a DNS record on the site's domain, or an override. The Verification tab shows it as its own item, "Every subdomain of example.com", with DNS instructions only. A file or meta tag can't prove control of a whole domain.
- **Allowed subdomains (Crawler tab):** each listed host, e.g. `docs.example.com`, needs its own proof, unless a DNS record on a parent domain already covers it.

## When checks run

- **Check now** (dashboard): the check runs within seconds.
- **New records:** checked automatically every hour for their first week, so the first crawl starts on its own once the record appears.
- **Verified records:** re-checked weekly. Overrides are never re-checked.
  - After **two failed re-checks in a row** the record fails. Crawling pauses (search keeps working) and the dashboard shows the domain as failed.
  - Failed records are re-checked daily. When one passes again, the paused crawl resumes.
- **First crawl:** the website's first crawl starts by itself when its first verification succeeds.

## Revoking

An administrator can revoke a record, for example when a domain changes hands. If nothing else covers the website, crawling pauses and a new pending record appears.
