# User guide

How to use the AI search platform day to day: the **admin dashboard** your team uses to run clients and websites, the **client dashboard** your clients' people use, and the **search widget** visitors see on a website.

Technical references live next to this guide:
- [Widget](integration/widget.md): embedding and options.
- [REST API and SDKs](integration/rest-api.md).
- [Domain verification](integration/domain-verification.md).
- [Page-update webhooks](integration/site-webhooks.md).
- [CMS connector](rag/CMS_CONNECTOR.md).
- [Runbook](rag/RUNBOOK.md): running and repairing the platform.

## Contents

1. [How the platform works](#1-how-the-platform-works)
2. [Quick start: onboard a new client](#2-quick-start-onboard-a-new-client)
3. [Admin dashboard](#3-admin-dashboard)
4. [Client dashboard (`/portal`)](#4-client-dashboard-portal)
5. [The search widget on a website](#5-the-search-widget-on-a-website)
6. [Everyday tasks](#6-everyday-tasks)
7. [Troubleshooting](#7-troubleshooting)
8. [Limits and defaults](#8-limits-and-defaults)
9. [Glossary](#9-glossary)

---

## 1. How the platform works

The platform reads a client's website, stores its pages as text, and answers visitors' questions **only from those pages**, with numbered links to the pages it used. If the pages don't contain the answer, it says so instead of guessing.

```
client's website ──crawl──▶ pages (Markdown) ──split──▶ chunks ──embed──▶ search index
                                                                              │
visitor asks in the widget ──▶ search (meaning + keywords) ──▶ best chunks ──▶ AI answer with sources
```

### Building blocks

| Thing | What it is |
| --- | --- |
| **Client** | A company you serve. It has a **plan** (limits), a **status**, and one or more websites. |
| **Website** | One site of a client, e.g. `https://www.example.com`. Each website has its own isolated search index, keys, widget settings and analytics. |
| **Page** | One page of the website (or one CMS record), stored as Markdown, with up to 10 older versions kept. |
| **Chunk** | A short passage of a page. Search finds chunks; the answer is written from the best ones. |
| **Key** | Lets a site use search. A **secret key** (`rag_sk_…`) is for the site's server only. A **publishable key** (`rag_pk_…`) can go in a web page, can only search, and only works from the website's **allowed origins**. |
| **Widget** | The search assistant added to a site with one `<script>` tag. |
| **Plan** | Limits shared by clients: searches and AI tokens a month, websites, pages per website, the shortest recrawl interval, answer models. A client can override any limit. |
| **Login** | A person at a client who can sign in to the client dashboard, as an **owner** (also manages the team) or a **member**. |

### Statuses: what is allowed when

Public search works only when **both** the client and the website are **active**.

| State | Public search (widget, API) | Crawling and indexing | Admin playground |
| --- | --- | --- | --- |
| Client **active**, website **active** | Yes | Yes, once the domain is verified | Yes |
| Client **pending** (every new client starts here) | No | Yes, once verified, so the index is ready at launch | Yes |
| Client **inactive** or **suspended**, or website **inactive** | No (keys are refused) | Paused | Yes |
| Client or website **pending deletion** | No | Cancelled | No |

**Domain verification:** nothing is crawled until the domain is verified, but search keeps working either way. See [Verification tab](#verification-tab).

### Who uses what

| Person | Uses | Address |
| --- | --- | --- |
| Your team (platform administrators) | Admin dashboard | The dashboard's internal address, e.g. `http://localhost:3001` in development. In production it sits behind your VPN or SSO. |
| People at a client | Client dashboard | `https://<dashboard>/portal` (the public address) |
| Visitors of a client's site | The widget | On the client's own site |

### Things that work the same everywhere

- **Shown once:** secret keys, publishable keys, webhook secrets, invitation links and reset links appear once, in a box with a **Copy** button. They are stored only as a hash or encrypted, and are gone when you reload the page. Copy them before leaving.
- **Times are UTC**, e.g. "2 Dec 2026, 14:05 UTC".
- **Risky actions ask first**, in the browser's own OK/Cancel dialog. Deleting a client or website asks you to type its name instead.
- **Errors** appear in a red box above the form. When one includes `(request req_…)`, quote that ID when you report it: it finds the exact log entry.
- **While something runs** (a crawl, a domain check, a CMS sync) the page shows "Updating every 3 s…" and refreshes itself.

---

## 2. Quick start: onboard a new client

The whole path from nothing to a live search on a client's site. Each step links to its details.

1. **Create the client.** Go to *Clients* and click **New client**. Enter the name, pick a plan, then **Create client**. It starts as **pending**. [Details](#new-client)
2. **Add the website.** On the client's page, click **Add website**. Enter a name and the website URL, then **Add website**. **Copy the secret key now**: it is shown once. Give it to the client's developer only if their server will call the API. [Details](#add-a-website)
3. **Prove domain ownership.** Open the website's **Verification** tab and send the client one of the three methods with its exact values: a DNS TXT record, a file or a meta tag. If they can't add one yet but you know they own the site, use **Verify by override** with a reason. [Details](#verification-tab)
4. **The first crawl starts by itself** once the domain is verified. Watch it on the **Crawler** tab. [Details](#crawler-tab)
5. **Check the result.** The **Pages** tab lists every page; the **Analytics** tab's *Index health* shows indexed, waiting and failed pages. A site built entirely in the browser (React, Vue, Angular) may need **JavaScript rendering** in Settings. [Details](#pages-tab)
6. **Try it.** On the **Playground** tab, ask what a visitor would ask. Check the answer and its sources, and try a follow-up question. [Details](#playground-tab)
7. **Set up the widget.** On the **Integration** tab, set the assistant's name, welcome message, colour and suggested questions. [Details](#integration-tab)
8. **Allow the site and create a browser key.** On **Keys & origins**:
   - add the site's exact origin (e.g. `https://www.example.com`) under *Allowed origins*;
   - create a **Publishable** key.

   [Details](#keys--origins-tab)
9. **Embed.** Copy snippet A from the **Integration** tab, put the publishable key in it, and send it to the client to paste before `</body>`. [Details](#5-the-search-widget-on-a-website)
10. **Go live.** On the client's page, *Status* → **Active (go live)** → **Change status**. Public search is now on.
11. **Give the client access.** On the client's page, under *Invite someone*, enter the client's contact as **Owner**, then **Create invitation**. Copy the link and send it to them yourself; no email is sent. [Details](#dashboard-logins)
12. **Follow up.** Watch *Analytics* → *Unanswered or not helpful* questions: they show what the site's pages don't cover yet.

---

## 3. Admin dashboard

### Signing in

- Open the dashboard and sign in with your administrator email and password. A wrong password shows "Email or password is incorrect, or the account is locked."
- **Lockouts:** five wrong passwords lock the account for 15 minutes. Ten failed attempts from one network block it for up to 15 minutes ("Too many sign-in attempts. Wait 15 minutes and try again.").
- **Sessions** last 2 hours. When yours ends you are sent back to sign in with "Your session ended. Sign in again."
- **Sign out** (top right) ends the session on the platform too.
- **Administrator accounts** are managed in the backend's Payload admin at `/admin`, on the backend's internal address. The first administrator is created there when the platform is installed.

The top bar has **Overview**, **Clients**, **Websites**, **Plans**, **Settings** and **Audit log**.

### Overview

The platform at a glance.

- **Tiles:** clients by status, websites by status, documents (indexed, pending), chunks, active crawls, failed jobs in the last 30 days, and searches this month.
- **Websites with problems:** active websites whose domain isn't verified, that have failed pages, or whose last crawl failed. Each links to its Analytics tab.
- **Activity:** pick **Last 7 / 30 / 90 days**. Figures are recomputed hourly; **Refresh now** recomputes today and yesterday immediately.
  - Tiles: *Searches* (answered, no answer, errors), *Answer rate*, *Feedback* (helpful vs not), *Latency* p50 and p95, *AI tokens*, *Cost*. "≈" marks figures that include an estimate.
  - Charts: searches by outcome, AI tokens, cost in USD, latency. Hover a chart (or use the arrow keys) to read each day; *Table view* shows the numbers.
  - *Busiest clients* and *Busiest websites*: click a name for its analytics.
  - *AI calls by kind and channel*: indexing embeddings, question embeddings, answers and follow-up rewrites, by channel (secret key, publishable key, access token, playground, indexing).
  - *AI usage this month*: provider requests, tokens and the estimated cost. **Model prices →** sets prices.

**Cost** comes from the prices on the *Settings* page. "$0 every day: no model prices are set (Settings)" means none are set yet.

### Clients

#### Client list

*Clients* lists every client with plan, status, websites (used / limit), searches this month (used / limit) and creation date. Search by name, company or email, and filter by status.

#### New client

*Clients* → **New client**.

| Field | Notes |
| --- | --- |
| Name | Required. How the client appears everywhere. |
| Company name, Contact name, Contact email, Contact phone | Optional. For your records. |
| Plan | Which limits apply. |
| *Override the plan's limits for this client* | Optional. Leave a field empty to use the plan's value. Overrides: searches per month, tokens per month, websites, pages per website, shortest recrawl interval (hours), allowed answer models (comma-separated). |

**Create client** → "Client created as pending. Add its websites, then activate it when it should go live." → **Open the client →**.

#### The client page

- **Header:** status, plan, the client ID (**Copy ID**), **Analytics →** and **Add website**. *Add website* is hidden while the client is being deleted or has reached its website limit.
- **A line explaining the status**, and the reason if one was recorded.
- **Tiles:** websites, searches this month and AI tokens this month, each against its limit, and pages per website with the shortest recrawl interval.
- **Websites:** each website with its URL, status, domain verification and creation date.
- **Dashboard logins:** see [Dashboard logins](#dashboard-logins).
- **Status:** choose **Active (go live)**, **Inactive (pause, keep data)** or **Suspended (needs a reason)**, then **Change status**. A reason (3–500 characters) is required to suspend and is recorded in the audit log.
  - Inactive and suspended clients keep all their data. Every key of every website is refused, and crawls pause.
- **Details and plan:** the same fields as *New client*. **Save client**. A plan change takes effect from the client's next check; nothing is copied.
- **Delete client:** type the client's exact name and choose a grace period (0–90 days, default 7), then **Delete client**.
  - Every website stops serving at once.
  - After the grace period, all documents, chunks, vectors, crawls, logs, keys and logins are permanently deleted, then the client.
  - Until then, the page shows only **Restore client**, which brings back the client with the websites deleted with it.

#### Dashboard logins

People at the client sign in at `/portal` to see their websites, pages and analytics, and to manage keys, origins and the widget. Owners also manage their team. Plan, status, crawler and verification stay with you.

- **Invite someone**: Email, Name (optional), Role, then **Create invitation**.
  - The role defaults to **Owner** for a client's first login, and to **Member** after that.
  - A link appears once, labelled "Invitation link for … (send it yourself; it works once, until …)". Copy it and send it yourself: **no email is sent**. It works once, for 72 hours; the person chooses their own password with it.
- **New sign-in link**: for someone whose invitation expired, or who forgot their password.
  - Pick the login, then **Create link**. You get a new invitation (not yet accepted) or a **password reset** link (active login).
  - A reset link works once, for 24 hours, and signs the person out everywhere when used.
  - Creating a link makes the person's older links stop working.
- **The logins table** shows each login's role, status (invited, active, disabled; "signed in (n)" while sessions are open), last sign-in, and any open link. Buttons:
  - **Make owner** / **Make member**
  - **Disable**: ends their sessions at once; **Enable** lets them sign in again.
  - **Sign out everywhere**: ends their open sessions.
  - **Remove**: deletes the login with its sessions and links.

#### Client analytics

The client page's **Analytics →** link: the same tiles and charts as the Overview, for all of this client's websites, plus *By website*, *By key*, and *AI calls by kind and channel*.

### Websites

#### Website list

*Websites* lists every website across all clients, with its client, status and domain verification. Search by website, URL or client name, and filter by status. **Websites are added from their client's page**, not here.

#### Add a website

On the client's page, click **Add website**.

| Field | Notes |
| --- | --- |
| Name | Required. |
| Website URL | Required. Its public `https://` (or `http://`) address, e.g. `https://www.example.com`. The platform checks the address first. |
| Technical contact name, email | Optional: who to ask about the site. |
| Also crawl subdomains of this site | Off by default. On: every subdomain is crawled too, which needs a **DNS** verification record (or an override). To add only a few subdomains, leave this off and list them on the Crawler tab later. |

**Add website** ("Checking the website and creating…") then shows:
- the website's first **Secret API key**, once;
- "Website added. Next, prove ownership of … on its Verification tab: the first crawl starts once the domain is verified."

#### A website's tabs

Every website page shows its name and status, its address, its ID (**Copy ID**), and warnings when:
- its client isn't active, so public search is off;
- its domain isn't verified, so nothing is crawled (**Verify the domain →**);
- it is scheduled for deletion.

Tabs: **Overview · Verification · Crawler · CMS · Pages · Playground · Integration · Analytics · Keys & origins · Settings**.

##### Overview tab

- **Tiles:** documents (indexed, pending, failed), chunks, searches this month against the website's quota, and active keys.
- **Website crawl:** the last crawl with its progress.
- **CMS content:** what a connected CMS contributed.
- **Usage and quota:** answered, no answer and errors this month, tokens, and whether the soft-limit alert has fired.
- **Details:** contact, subdomains, allowed origins, answer model.

##### Verification tab

Proves the client controls the domain before anything is crawled. Any **one** method is enough.

- The top card says whether the domain is **verified** and what is still to prove.
- One card per host shows the exact values to send the client, each with **Copy**:
  1. **DNS TXT record** on the domain, value `sitewise-site-verification=<token>`. It covers that domain **and every subdomain**. DNS changes can take a while to appear.
  2. **File** at `https://<host>/.well-known/sitewise-verification.txt` containing the token.
  3. **Meta tag** in the `<head>` of the site's start page: `<meta name="sitewise-site-verification" content="<token>">`.
- **Check now** runs the check within seconds ("Check queued…"). Otherwise new records are checked every hour for a week.
- **The first crawl starts on its own** when the first record is verified.
- **Verify by admin override:** for a site you know the client controls, where they can't add a record yet. It needs a reason of 10–500 characters, covers the whole website including subdomains, is never re-checked, and is recorded in the audit log.
- **Revoke:** use it when a domain changes hands. If nothing else covers the website, crawling pauses until it is verified again.
- **Re-checks:** verified records are re-checked weekly. After two failed checks in a row, crawling pauses (search keeps working) and the domain shows as failed. It resumes when a check passes again.

More detail: [domain-verification.md](integration/domain-verification.md).

##### Crawler tab

- **Start a crawl:**
  - **Incremental** (the default) skips pages unchanged since the last crawl; **Full** fetches every page again. Click **Start crawl**.
  - Before verification the tab says "Crawling waits until the domain is verified".
- **The current crawl:**
  - **Pause**, **Resume**, **Cancel** (pages not yet fetched are skipped; indexed content is kept), and **Retry n failed** after it ends.
  - It counts pages discovered, processed, unchanged, skipped, failed and "rendered with JavaScript".
  - The URL table shows each address with its status (pending, fetching, done, unchanged, skipped, failed, blocked, gone), HTTP code, link depth, where it was found, and the reason it was skipped or failed. Filter it by **URL status**.
- **History:** earlier crawls.
- **Schedule and crawl rules:**
  - **Recrawl**: Off, every 6 or 12 hours, every day, every week, or a custom number of hours. Scheduled recrawls are incremental.
  - The client's plan sets the shortest interval; a shorter choice is raised to it. The tab shows the next scheduled crawl.
  - **Extra sitemaps**: up to 10 sitemap URLs on this website, read along with `robots.txt` sitemaps and `/sitemap.xml`.
  - **Allowed subdomains**: up to 20 hosts, e.g. `docs.example.com`. Each needs its own verification, unless a DNS record on the parent domain already covers it.
  - **Save crawl rules**.
- **Page-update webhook:** lets the client's site report changed pages so they refresh within minutes instead of at the next crawl.
  - **Create webhook secret** (or **Rotate webhook secret**) shows the secret once. Give it with the webhook URL to the site's developer.
  - Setup: [site-webhooks.md](integration/site-webhooks.md).
- **Exclusion rules:** pages never crawled or indexed, one rule per line, at most 100.
  - Each rule is an exact page URL or a path starting with `/` (e.g. `/careers/`).
  - **Save rules** removes matching pages from search **at once**. Removing a rule brings its pages back at the next crawl.

The crawler respects `robots.txt`, stays on the website's own address (and its allowed subdomains), and refuses private or internal addresses.

##### CMS tab

For a client whose content lives in a **Payload CMS**: published records are indexed directly and refreshed through the CMS's webhook.

- **Connect a Payload CMS:**

  | Field | Notes |
  | --- | --- |
  | CMS base URL | The Payload server, without `/api`. |
  | Auth collection | The collection of the read-only API user (default `users`). |
  | Read-only API key | Stored encrypted, never shown again. |
  | Collections and field mapping (JSON) | Per collection: `slug`, `titleField`, `slugField`, `bodyFields`, `urlPattern` (with `{slug}` or `{id}`, on this website), and optionally `publishedAtField`, `languageField`, `publication`. |
  | Enabled | |

- **Connect** shows the CMS **webhook secret** once; give it with the webhook URL to the CMS's developer.
- **Test connection** shows, for each collection, how many records are published and how the first one maps to a URL.
- **Run backfill** indexes everything published now.
- **Sync history** lists past syncs and their errors.
- **Disconnect CMS** (type the website's name) removes CMS pages from search; the crawled copies they replaced come back.

Details: [CMS_CONNECTOR.md](rag/CMS_CONNECTOR.md).

##### Pages tab

Every page of the website, with its source (website or CMS), status, version, number of chunks and when it was last indexed. Search by title or URL; filter by status.

- **Page statuses:**
  - **indexed**: searchable.
  - **pending**: waiting to be indexed.
  - **failed**: could not be indexed (see the reason).
  - **tombstoned**: gone from the site.
  - **superseded**: replaced.
- **"(live: n)"**: the page changed and is being re-indexed. Search keeps answering from the previous version until the new one is ready, so a page never drops out of search.
- **Re-index** (one page) or **Re-index all**: unchanged chunks keep their vectors, so this is cheap.
- **Download all as Markdown (.zip)**.

Click a page to see:
- its details;
- its **Markdown** text: what search actually knows;
- its **Versions**, each downloadable (the 10 newest are kept, plus the live one);
- its **searchable chunks**.

**Exclude page** removes it from search and keeps it out of future crawls, by adding its URL to the exclusion rules.

##### Playground tab

The same search a visitor gets, with your admin session. It works for pending clients too, so you can check a site before it goes live.

- Type a **Question** (up to 500 characters) and click **Ask**.
- **Answer:**
  - It is marked **grounded** when it is built from the site's pages, or **not answered** when the pages don't cover the question.
  - Sources are numbered as in the widget.
- **Follow-ups:** after an answer, **Ask as a follow-up to this answer** is ticked. The next question is read in the light of the conversation, e.g. "and how much is it?". The answer then shows "Turn n of a conversation · searched as: …", the question as rewritten for the search. Untick it to start over.
- **Retrieved chunks:**
  - What search found, with similarity, keyword and fused (RRF) scores.
  - The header shows the model, tokens used and the similarity threshold.
  - "Nothing relevant was retrieved, so the model wasn't called" means the site has nothing on the topic.

Playground searches **don't count** against the client's quota, but they use the platform's AI budget.

##### Integration tab

Everything a developer needs to add search to the site:
- **Before embedding**: a checklist covering allowed origins, a publishable key, the website and client being active, and the site's Content-Security-Policy.
- **Embed A (publishable site key)** and **Embed B (short-lived tokens)**: copy-ready snippets with this website's values. See [section 5](#5-the-search-widget-on-a-website).
- **Widget settings:**

  | Setting | Notes |
  | --- | --- |
  | Assistant name | Required, up to 60 characters. |
  | Input placeholder | Up to 100. |
  | Language | Labels in `en`, `fr`, `de` or `es`; other language tags get English labels. Answers follow the visitor's language. |
  | Colour | The main colour. |
  | Logo URL | Optional, `https://` only. |
  | Theme | Follow the visitor (light or dark), Light or Dark. |
  | Position | A button bottom right or bottom left, or inline inside an element of the page. |
  | Welcome message | Up to 300 characters. |
  | Suggested questions | One per line, at most 6. |
  | Show sources under each answer | |
  | Ask visitors whether the answer helped (thumbs up/down) | Feeds *Feedback* in Analytics. |
  | Show "Powered by Sitewise" | |

  **Save widget settings**. Sites pick them up on their next page load, with no change to the site.
- **API for the site's own code**: the endpoints, for developers. See [rest-api.md](integration/rest-api.md).

##### Analytics tab

- **Index health:**
  - Pages indexed, waiting, **stale** (search still answers from an older version), failed and removed.
  - Domain status, last and next crawl.
  - Tables of failed pages, stale pages, and addresses the last crawl couldn't fetch, each with its reason.
- **Activity:** the same tiles and charts as the Overview for this website. Filter by **Key** to see one key's traffic (tokens minted from a secret key count towards it).
- **Questions:** from the redacted search log (emails, phone and card numbers removed), for as long as the website keeps its logs (30 days by default). The playground is left out.
  - **Unanswered or not helpful:** what visitors asked that the site doesn't cover, or where they gave a thumbs-down. This is the client's to-do list for their content.
  - **Most asked:** follow-up questions are grouped by their rewritten form.

##### Keys & origins tab

- **API keys:** each key's kind, status, label, last use and expiry.
  - Keys are shown only as `rag_sk_abcd…` or `rag_pk_abcd…`; the full key exists only at the moment it is created.
  - **Revoke** refuses it immediately.
- **Rotate a key:** issues a replacement (shown once) while the old key keeps working for an overlap (0–168 hours, default 24), so the site can switch without downtime. 0 revokes the old key at once.
- **Create a key:**
  - **Secret (server to server)**: for the site's own backend; never put it in a web page.
  - **Publishable (browser widget, search only)**: for the widget's mode A.
  - Optional label and expiry date (the end of that day, UTC).
- **Allowed origins:** the browser origins that may use the publishable keys, one per line, at most 50.
  - Each must be exact: `https://www.example.com`, with no paths and no wildcards.
  - `https://example.com` and `https://www.example.com` are different origins; add both if the site uses both.

##### Settings tab

One form, **Save settings**. An empty field in *Answers*, *Retrieval* or *Crawling and indexing* goes back to the default shown as its placeholder.

| Section | Settings |
| --- | --- |
| **Website** | Name. Website URL (changing it re-checks the address, and a new host needs new proof of ownership). Technical contact. **Also crawl subdomains** (needs DNS verification). **Store full answers in search logs** (off: only redacted questions are kept). |
| **Quotas** | Monthly searches, Monthly AI tokens (empty = no limit for this website; the client's plan limits still apply), Alert at % of quota. |
| **Answers** | Answer model (empty = the platform default; must be allowed by the client's plan). Temperature (default 0, so the same question gets the same answer). Max answer tokens (default 512). **Extra instructions**: style guidance such as tone or brand name; it can't override the grounding or safety rules. |
| **Retrieval** | **Similarity threshold** (off until calibrated with `npm run calibrate`). **Sources per answer** (default 8). **Max chunks per page** (default 2). |
| **Crawling and indexing** | Max pages, Max link depth, Misses before a removed page is deleted (default 3), Full-text language (automatic from the page language by default), **JavaScript rendering** (see below). The schedule, sitemaps, subdomains and exclusions are on the Crawler tab. |

- **JavaScript rendering** is for sites built in the browser (React, Vue or Angular without server rendering), whose pages arrive almost empty.
  - **Off**: read pages as the server sends them.
  - **Automatic**: render pages that have almost no text without it.
  - **Always**: render every page that has scripts.
  - Rendering is slower. The page's scripts run in an isolated browser that can only load public scripts and data.
- **Status:** **Deactivate** refuses the website's keys immediately and pauses crawls, keeping its data. **Activate** turns it back on; resume a paused crawl from the Crawler tab.
- **Delete website:** type its exact name and choose a grace period (0–90 days, default 7). Keys stop working at once; after the grace period every page, chunk, crawl, log and key is permanently deleted. Until then, **Restore website** brings it back.

### Plans

*Plans* lists each plan's limits. Edit a plan in its own card (**Save plan**) or add one under *New plan* (**Create plan**). Changes apply to every client on the plan from its next check.

| Setting | Notes |
| --- | --- |
| Code, Name | Code: lowercase letters, digits and dashes. |
| Searches per month, Tokens per month, Websites | Empty = unlimited. |
| Pages per website | Empty = the server's limit. |
| Shortest recrawl interval (hours) | Default 24. |
| Allowed answer models | Comma-separated; empty = the platform default only. |
| Over the monthly quota | **Refuse searches**, or **Keep serving a few a minute** (throttled, default 2 a minute). |
| Secret key / Browser key requests per minute | Defaults 60 and 20. |
| Alert at (% of quota) | Default 80. |
| Archived | No new client can choose it; existing clients keep it. |

The three plans shipped (Starter, Growth, Enterprise) are placeholders; set real numbers before launch.

### Settings: model prices

What the AI costs in US dollars per million input and output tokens, per provider and model, from a date (UTC).

- **How cost is calculated:** each day's cost uses the price in force that day. Where no price is set, the backend's fallback prices are used.
- **Unpriced models:** models used without a price of their own are listed, and the spare rows are pre-filled with them.
- **Save prices** recalculates the stored daily costs from the earliest change.

### Audit log

Every administrative action, key event and refused request, newest first. Entries can never be changed or deleted, and they outlive deleted clients.

- **Filters:** website ID, action (e.g. `credential.revoke`), actor ID, and a date range.
- **Each entry** shows who (an admin, a key, the system, or a **client user**, with their IP), what, on which target, and its details.

---

## 4. Client dashboard (`/portal`)

This section is written for the client's people. You can share it with them.

### Getting in

- **Your invitation:** your platform administrator, or an owner of your team, sends you a link like `https://<dashboard>/portal/link#rag_cl_…`.
  - Open it, check the organisation and email it shows, enter your name and choose a password (at least 12 characters; a few unrelated words make a good one), and click **Set password and sign in**.
  - The link works **once**, for **72 hours**. If it has expired, ask for a new one.
- **Signing in later:** go to `https://<dashboard>/portal/login` and use your email and password.
- **Forgot your password:** ask an owner of your team, or your platform administrator, for a **reset link**. It works once, for 24 hours, and signs you out of every other session.
- **Lockouts:** five wrong passwords lock your login for 15 minutes; it unlocks by itself.
- **Sessions** end after **2 hours** without activity and **12 hours** after signing in. **Sign out** (top right) ends your session immediately.
- **Inactive accounts:** if your organisation's account is suspended or being deleted, signing in shows "Your organisation's account is not active."

The top bar shows your organisation's name, **Overview**, **Team**, **Account**, your email and **Sign out**.

### Overview

- **This month against your plan:** searches, AI tokens, websites, and pages per website, each with its limit.
- **Status notices:**
  - **pending:** "Not live yet: … visitors can't search until your account is activated."
  - **inactive:** "Paused: visitors can't search your websites right now."
- **Your websites:**
  - whether visitors can search it;
  - domain verification;
  - pages indexed;
  - the last crawl.

  Click a website to open it.

### A website

Tabs: **Overview · Pages · Analytics · Integration**.

- **Overview:**
  - Index health: pages indexed, waiting, stale, failed and removed.
  - The last and next crawl.
  - Failed and stale pages, and addresses the last crawl couldn't fetch, each with its reason.
- **Pages:** every page the search knows, with its status and when it was last indexed. Search by title or address.
- **Analytics:**
  - Searches, answer rate, feedback, speed and AI tokens over 7, 30 or 90 days, with charts and a breakdown by key.
  - **Unanswered or not helpful** questions show what your pages don't cover yet. Adding that content to your site is the quickest way to better answers.
- **Integration:**
  - **Before embedding** (checklist) and the **embed snippets**.
  - **API keys:** create, rotate and revoke keys. "Created by" shows *Your team* or *Platform*.
  - **Allowed origins** and **widget settings**: they work exactly as described in [section 3](#integration-tab) and [section 5](#5-the-search-widget-on-a-website).

Crawl settings, domain verification, the answer model and your plan are managed by your platform administrator; ask them for changes.

### Team

Everyone who can sign in to your organisation's dashboard, with role, status, last sign-in and any open link.

- **Members** can do everything above but can't change the team.
- **Owners** can also:
  - **Invite someone** (Email, Name, Role → **Create invitation**). Send the link shown yourself; it works once, for 72 hours.
  - Create a **New sign-in link** for a teammate whose invitation expired or who forgot their password.
  - **Make owner** / **Make member**, **Disable** / **Enable**, **Sign out everywhere**, **Remove**.
- **Your own login:** you can't change it on this page ("Change your own login under Account"). Another owner or your platform administrator can.

### Account

- **Change password:** current password, then the new one twice. Your other sessions end.
- **Sign out everywhere else:** use it after signing in on a shared or lost device.

---

## 5. The search widget on a website

### Two ways to add it

| | A. Publishable site key | B. Short-lived tokens |
| --- | --- | --- |
| The site needs a backend | No | Yes, one small route |
| What goes in the page | A publishable key `rag_pk_…` (search only, allowed origins only) | Nothing permanent: the widget asks the site's own route for a 10-minute token |
| Who may search | Anyone on the site | Whoever the site's route allows (e.g. signed-in users) |
| Typical use | Public marketing and shop sites | Member areas, portals, apps |

**Mode A in three steps:**
1. **Allowed origins** (Keys & origins): add the site's exact origin, e.g. `https://www.example.com`.
2. **Create key** → **Publishable**, and copy it.
3. Paste snippet A from the Integration tab before `</body>`, with the key in place of `rag_pk_…`:

   ```html
   <script src="https://<platform>/widget/v1/ai-search.js" data-site-key="rag_pk_…" async></script>
   ```

**Mode B:** the Integration tab has the page snippet and a ready-made token route for Next.js; [widget.md](integration/widget.md) has React and WordPress versions and the server SDK.

The **secret key never goes in a web page**: the widget refuses it.

### Versions

- **`/widget/v1/ai-search.js`** is always the newest 1.x and updates within 5 minutes of a release.
- **The pinned snippet** (`/widget/1.1.0/…` with an `integrity` hash) never changes. Use it if the site requires Subresource Integrity, and update it deliberately.

### What visitors see

- **The assistant:** a button in a corner (or the assistant inside the page, in inline mode) with the assistant's name, welcome message and suggested questions.
- **Answers:** streamed as they are written, with **numbered sources** linking to the site's own pages. When the pages don't contain the answer, it says so rather than guessing.
- **Follow-ups:** visitors can ask things like "and for sale items?" in context.
  - **New conversation** starts over, and so does reloading the page.
  - After 30 minutes without a question, the next one starts a new conversation, with a note saying so.
- **Feedback:** thumbs up/down under each answer, if enabled.
- **Labels** in English, French, German or Spanish. The widget is accessible by keyboard and screen reader.
- **Privacy:** no cookies, no local storage and no tracking. Questions are stored redacted (emails, phone and card numbers removed) for the website's log retention.

### The site's Content-Security-Policy

If the site sends one, it must allow the platform's address in `script-src` and `connect-src` (and `img-src https:` for a logo). The widget's styles need no change.

### From the page's own buttons

Once loaded, `window.AISearch.open()`, `.close()` and `.ask("question")` work, for example from a site's own "Ask us" button. For a search box built into the site's own design, use the browser SDK instead ([rest-api.md](integration/rest-api.md)).

---

## 6. Everyday tasks

| I want to… | Do this |
| --- | --- |
| **Refresh content that changed on the site** | Crawler tab → **Start crawl** (Incremental). For one page: Pages → the page → **Re-index**. To have changes picked up within minutes automatically, set up the [page-update webhook](integration/site-webhooks.md). |
| **Crawl on a schedule** | Crawler tab → *Schedule and crawl rules* → **Recrawl** → **Save crawl rules**. |
| **Take a page out of search** | Pages → the page → **Exclude page**, or Crawler → *Exclusion rules* (a path such as `/careers/` covers a whole section). It's immediate. |
| **Add a subdomain such as `docs.example.com`** | Crawler → *Allowed subdomains*, then prove ownership of it on the Verification tab, unless a DNS record on `example.com` already covers it. |
| **Index a site built with React or Vue** | Settings → *JavaScript rendering* → **Automatic**, save, then start a **Full** crawl. |
| **Index content from the client's Payload CMS** | CMS tab → *Connect a Payload CMS*, then **Test connection** and **Run backfill**. |
| **Change the answers' tone or brand name** | Settings → *Answers* → *Extra instructions*. Check the result in the Playground. |
| **Use a different answer model** | Allow it in the plan (or the client's override), then Settings → *Answer model*. |
| **A key leaked** | Keys & origins → **Rotate a key** with overlap 0, or **Revoke** it. Then check the Audit log for its use. |
| **Change a key without downtime** | **Rotate a key** with an overlap (e.g. 24 h); the site switches to the new key within that time. |
| **Give one client higher limits** | Client page → *Details and plan* → *Override the plan's limits*. |
| **Pause a client** (e.g. unpaid) | Client page → *Status* → **Inactive**, or **Suspended** with a reason. Their data is kept; turn it back on with **Active**. |
| **A person left the client's team** | Client page → *Dashboard logins* → **Disable** or **Remove** (owners can do this in their Team page too). |
| **A client user forgot their password** | Client page → *New sign-in link* → the login → **Create link**, and send it. |
| **Download a site's pages** | Pages → **Download all as Markdown (.zip)**, or one page's **Download Markdown**. |
| **See who changed something** | Audit log, filtered by action, actor or date. |
| **Find what the site doesn't answer** | Analytics → *Unanswered or not helpful*. |
| **Check AI costs** | Overview → *AI usage this month*. Settings → *Model prices* must hold real prices. |

---

## 7. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| **The widget doesn't appear** | Wrong script address, or the site's Content-Security-Policy blocks it | Check the snippet's address; allow the platform in `script-src` and `connect-src`. |
| **Every search answers with an error, or the browser console shows "origin not allowed"** | The page's origin isn't in *Allowed origins* (`www.` and no-`www` count as different) | Keys & origins → add the exact origin. |
| **Searches are refused ("client inactive")** | The client isn't **active**, or the website is inactive | Client page → *Status* → **Active**; website Settings → **Activate**. |
| **Searches are refused with "quota exceeded"** | The client used its monthly searches or tokens | Raise the plan or the client's override, or wait for the new month. Searches throttle instead of stopping if the plan says so. |
| **"Not enough information" for things the site covers** | Those pages aren't indexed (excluded, failed, never crawled), or the similarity threshold is too strict | Pages tab: find the page and its status. Crawler: start a crawl. Settings: clear *Similarity threshold* to test. |
| **Answers are out of date** | The site changed since the last crawl | Start an incremental crawl; set a recrawl schedule or the page-update webhook. |
| **A crawl never starts** | The domain isn't verified | Verification tab: complete one method, or **Check now** after the client adds it. |
| **Crawling stopped after working before** | Two failed verification re-checks (the record was removed), or the website or client is inactive | Verification tab; status on the client page and in Settings. |
| **Pages show as failed or empty** | Blocked by `robots.txt`, server errors, or a site rendered in the browser | Crawler → the URL table's *Reason*. For empty pages, turn on *JavaScript rendering*. |
| **A crawl stopped at a page limit** | The plan's or website's *Max pages* | Raise *Pages per website* (plan or override) or *Max pages* (Settings). |
| **Admin: "Too many sign-in attempts"** | Ten failed sign-ins from your network | Wait 15 minutes. |
| **Client user can't sign in** | Wrong password (locks after five), disabled login, or the client is suspended | Wait 15 minutes; check the login on the client page; check the client's status. Send a reset link if needed. |
| **An invitation or reset link says it is invalid** | Already used, expired, or replaced by a newer link | Create a new link. |
| **"Search is temporarily unavailable. Try again shortly."** (in the widget or the Playground) | The platform's daily AI budget, or the client's share of it, is used up, or Bedrock is unreachable | It recovers by itself when the budget resets or the provider is back; see the [Runbook](rag/RUNBOOK.md) §5 and §9. |
| **Cost shows $0** | No model prices are set | Settings → *Model prices*. |
| **Any other error with a request ID** | | Send the request ID (`req_…`) to whoever runs the platform; it locates the exact log entry. |

---

## 8. Limits and defaults

| What | Value |
| --- | --- |
| Question length | 500 characters |
| Follow-up conversation | Last 3 turns; ends 30 minutes after the last answer, 24 hours at most |
| Sources per answer | 8 by default, at most 2 per page (Settings → Retrieval) |
| Admin session | 2 hours |
| Client session | 2 hours idle, 12 hours at most |
| Password (client users) | At least 12 characters |
| Sign-in lockout | 5 wrong passwords → 15 minutes; 10 failures from one network → 15 minutes |
| Invitation link / reset link | 72 hours / 24 hours, single use |
| Key rotation overlap | 0–168 hours, default 24 |
| Allowed origins | 50 per website, exact origins only |
| Extra sitemaps / allowed subdomains / exclusion rules | 10 / 20 / 100 |
| Suggested questions in the widget | 6 |
| Page versions kept | 10 per page, plus the live one |
| Search log retention | 30 days by default (questions redacted) |
| Deletion grace period | 0–90 days, default 7 |
| Domain checks | New records hourly for a week; verified records weekly; two failures pause crawling |
| Scheduled recrawls | Every week by default; never more often than the plan's shortest interval (the scheduler runs every 15 minutes) |
| Logins per client | 50 |
| Placeholder plans | Starter: 2 websites, 500 pages each, 5,000 searches and 5M tokens a month, recrawl at most every 24 h. Growth: 5 / 2,000 / 25,000 / 25M, every 12 h. Enterprise: unlimited websites, 10,000 pages, unlimited searches and tokens, every 6 h. Replace before launch. |

---

## 9. Glossary

| Term | Meaning |
| --- | --- |
| **Allowed origin** | A browser origin (`https://host`) allowed to use a website's publishable keys. |
| **Answer rate** | Answered searches out of all searches without an error. |
| **Chunk** | A short passage of a page; the unit search finds and the answer quotes. |
| **Crawl (full / incremental)** | Reading the website's pages: all of them again, or only those that changed. |
| **Embedding** | A list of numbers that captures a passage's meaning, so questions can find passages by meaning, not just matching words. |
| **Exclusion rule** | A URL or path that is never crawled or searched. |
| **Grounded** | An answer built only from the site's pages, with sources. |
| **Hybrid search** | Finding chunks by meaning and by keywords together. |
| **Live version** | The version of a page search answers from while a newer one is being indexed. |
| **Origin** | Scheme and host of a web address, e.g. `https://www.example.com`. |
| **Owner / Member** | Client dashboard roles; owners also manage the team. |
| **Pending (client)** | Set up but not live: crawling and the playground work, public search doesn't. |
| **Publishable key** | `rag_pk_…`: safe in a web page, search only, allowed origins only. |
| **Redacted** | With emails, phone numbers and card numbers removed. |
| **Secret key** | `rag_sk_…`: for the site's server only; never in a web page. |
| **Stale page** | A page that changed on the site while search still answers from its previous version. |
| **Tombstoned** | A page that disappeared from the site and was removed from search. |
| **Verification** | Proof that the client controls the domain, needed before crawling. |
