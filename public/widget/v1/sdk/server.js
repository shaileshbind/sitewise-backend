// src/server.ts
import { createHmac, randomUUID } from "node:crypto";

// src/types.ts
var AISearchError = class extends Error {
  constructor(code, message, status, requestId = null, retryAfterSeconds = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
  code;
  status;
  requestId;
  retryAfterSeconds;
  name = "AISearchError";
};
async function errorFrom(res) {
  let code = "http_error";
  let message = `HTTP ${res.status}`;
  let requestId = res.headers.get("x-request-id");
  try {
    const body = await res.json();
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = body.error.message;
    requestId = body.error?.requestId ?? requestId;
  } catch {
  }
  const retry = Number(res.headers.get("retry-after"));
  return new AISearchError(code, message, res.status, requestId, Number.isFinite(retry) && retry > 0 ? retry : null);
}
function originOf(baseUrl) {
  const u = new URL(baseUrl);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("baseUrl must be an http(s) URL");
  return u.origin;
}

// src/server.ts
var MAX_EVENTS_PER_REQUEST = 50;
function signWebhook(secret, timestamp, body) {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;
}
var AISearchServer = class {
  #base;
  #key;
  #webhook;
  #fetch;
  constructor(o) {
    if (!/^rag_sk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/.test(o.secretKey)) throw new Error("secretKey must be a secret key (rag_sk_\u2026).");
    this.#base = originOf(o.baseUrl);
    this.#key = o.secretKey;
    this.#webhook = o.webhook ?? null;
    this.#fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  }
  async #call(method, path, body) {
    const res = await this.#fetch(`${this.#base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#key}`, ...body === void 0 ? {} : { "content-type": "application/json" } },
      body: body === void 0 ? void 0 : JSON.stringify(body)
    });
    if (!res.ok) throw await errorFrom(res);
    return res.json();
  }
  /**
   * A short-lived token for one page view. `origin` binds it to your site's origin (it must be on the website's
   * allowed origins); `subject` (e.g. your user ID) enables per-visitor limits and is stored only as an HMAC.
   */
  createAccessToken(o = {}) {
    return this.#call("POST", "/api/v1/auth/token", o);
  }
  /** One answer; pass the previous answer's `conversation.token` for a follow-up. */
  search(query, opts = {}) {
    return this.#call("POST", "/api/v1/search", { query, ...opts.conversation ? { conversation: opts.conversation } : {} });
  }
  usage() {
    return this.#call("GET", "/api/v1/usage");
  }
  /**
   * Reports created, updated or deleted pages, signed with the webhook secret. The platform fetches each page
   * itself; deleted pages are checked, not trusted. Sent in batches of 50; returns one result per URL.
   */
  async notifyPageChanged(events) {
    if (!this.#webhook) throw new Error("Pass webhook: { sourceId, secret } to the constructor to send page events.");
    const list = Array.isArray(events) ? events : [events];
    const results = [];
    for (let i = 0; i < list.length; i += MAX_EVENTS_PER_REQUEST) {
      const body = JSON.stringify({ events: list.slice(i, i + MAX_EVENTS_PER_REQUEST), nonce: randomUUID() });
      const ts = Math.floor(Date.now() / 1e3);
      const res = await this.#fetch(`${this.#base}/api/v1/webhooks/sites/${encodeURIComponent(this.#webhook.sourceId)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rag-timestamp": String(ts), "x-rag-signature": signWebhook(this.#webhook.secret, ts, body) },
        body
      });
      if (!res.ok) throw await errorFrom(res);
      results.push(...(await res.json()).results);
    }
    return results;
  }
};
export {
  AISearchError,
  AISearchServer,
  MAX_EVENTS_PER_REQUEST,
  signWebhook
};
