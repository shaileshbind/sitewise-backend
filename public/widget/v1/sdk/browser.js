var __defProp = Object.defineProperty;
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateAdd = (obj, member, value) => member.has(obj) ? __typeError("Cannot add the same private member more than once") : member instanceof WeakSet ? member.add(obj) : member.set(obj, value);
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// src/sse.ts
async function* readEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      if (done) buffer += decoder.decode();
      buffer = buffer.replace(/\r\n?/g, "\n");
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const parsed = parseBlock(block);
        if (parsed) yield parsed;
      }
      if (done) {
        const last = parseBlock(buffer);
        if (last) yield last;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
function parseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (data.length === 0) return null;
  try {
    return { event, data: JSON.parse(data.join("\n")) };
  } catch {
    return null;
  }
}

// src/types.ts
var AISearchError = class extends Error {
  constructor(code, message, status, requestId = null, retryAfterSeconds = null) {
    super(message);
    __publicField(this, "code", code);
    __publicField(this, "status", status);
    __publicField(this, "requestId", requestId);
    __publicField(this, "retryAfterSeconds", retryAfterSeconds);
    __publicField(this, "name", "AISearchError");
  }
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

// src/browser.ts
var searchBody = (query, opts, stream = false) => JSON.stringify({ query, ...stream ? { stream: true } : {}, ...opts.conversation ? { conversation: opts.conversation } : {} });
var TOKEN_REFRESH_MARGIN_MS = 6e4;
var _base, _fetch, _siteKey, _getToken, _token, _renewing, _AISearch_instances, credential_fn, send_fn;
var AISearch = class {
  constructor(o) {
    __privateAdd(this, _AISearch_instances);
    __privateAdd(this, _base);
    __privateAdd(this, _fetch);
    __privateAdd(this, _siteKey);
    __privateAdd(this, _getToken);
    __privateAdd(this, _token, null);
    __privateAdd(this, _renewing, null);
    if (o.siteKey?.startsWith("rag_sk_")) {
      throw new Error("Never put a secret key (rag_sk_\u2026) in a browser: use a publishable site key (rag_pk_\u2026) or access tokens from your backend.");
    }
    if (!!o.siteKey === !!o.getToken) throw new Error("Pass either siteKey or getToken.");
    if (o.siteKey && !/^rag_pk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/.test(o.siteKey)) throw new Error("siteKey must be a publishable key (rag_pk_\u2026).");
    __privateSet(this, _base, originOf(o.baseUrl));
    __privateSet(this, _fetch, o.fetch ?? globalThis.fetch.bind(globalThis));
    __privateSet(this, _siteKey, o.siteKey ?? null);
    __privateSet(this, _getToken, o.getToken ?? null);
  }
  /** The website's public widget settings. */
  async config() {
    return (await __privateMethod(this, _AISearch_instances, send_fn).call(this, "/api/v1/config", { method: "GET" })).json();
  }
  /** One answer with its sources. Pass the previous answer's `conversation.token` as `conversation` for a follow-up. */
  async search(query, opts = {}) {
    const res = await __privateMethod(this, _AISearch_instances, send_fn).call(this, "/api/v1/search", { method: "POST", headers: { "content-type": "application/json" }, body: searchBody(query, opts), signal: opts.signal });
    return res.json();
  }
  /**
   * The same answer, streamed: progress, then the checked answer in pieces, then sources. Resolves with the full
   * result; rejects with AISearchError (also for an error that arrives after the stream opened).
   */
  async searchStream(query, handlers = {}, opts = {}) {
    const res = await __privateMethod(this, _AISearch_instances, send_fn).call(this, "/api/v1/search", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: searchBody(query, opts, true),
      signal: opts.signal
    });
    if (!res.headers.get("content-type")?.startsWith("text/event-stream") || !res.body) {
      const r = await res.json();
      handlers.onDelta?.(r.answer, r.answer);
      handlers.onSources?.(r.sources);
      return r;
    }
    let answer = "";
    let sources = [];
    for await (const { event, data } of readEvents(res.body)) {
      const d = data;
      if (event === "status") handlers.onStatus?.(d.stage);
      else if (event === "answer" && typeof d.delta === "string") {
        answer += d.delta;
        handlers.onDelta?.(d.delta, answer);
      } else if (event === "sources") {
        sources = d.sources;
        handlers.onSources?.(sources);
      } else if (event === "error") {
        const e = d.error;
        throw new AISearchError(e.code, e.message, 200, e.requestId ?? null);
      } else if (event === "done") {
        return {
          requestId: d.requestId,
          answer,
          insufficientContext: d.insufficientContext,
          sources,
          usage: d.usage,
          conversation: d.conversation
        };
      }
    }
    throw new AISearchError("stream_closed", "The answer stream ended early", 200, res.headers.get("x-request-id"));
  }
  /** Rates an answer (one rating per answer; the last one counts). */
  async feedback(requestId, rating, comment) {
    await __privateMethod(this, _AISearch_instances, send_fn).call(this, "/api/v1/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, rating, ...comment ? { comment } : {} }) });
  }
};
_base = new WeakMap();
_fetch = new WeakMap();
_siteKey = new WeakMap();
_getToken = new WeakMap();
_token = new WeakMap();
_renewing = new WeakMap();
_AISearch_instances = new WeakSet();
credential_fn = async function(renew = false) {
  if (__privateGet(this, _siteKey)) return __privateGet(this, _siteKey);
  const t = __privateGet(this, _token);
  if (!renew && t && (t.expiresAt === null || t.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now())) return t.value;
  __privateGet(this, _renewing) ?? __privateSet(this, _renewing, (async () => {
    try {
      const r = await __privateGet(this, _getToken).call(this);
      const value = typeof r === "string" ? r : r.accessToken;
      if (!value?.startsWith("rag_at_")) throw new AISearchError("token_error", "The token route did not return an access token", 0);
      const expiresAt = typeof r === "string" || !r.expiresAt ? null : Date.parse(r.expiresAt);
      __privateSet(this, _token, { value, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null });
      return value;
    } finally {
      __privateSet(this, _renewing, null);
    }
  })());
  return __privateGet(this, _renewing);
};
send_fn = async function(path, init, retried = false) {
  const credential = await __privateMethod(this, _AISearch_instances, credential_fn).call(this);
  const res = await __privateGet(this, _fetch).call(this, `${__privateGet(this, _base)}${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${credential}` },
    credentials: "omit"
  });
  if (res.status === 401 && __privateGet(this, _getToken) && !retried) {
    await __privateMethod(this, _AISearch_instances, credential_fn).call(this, true);
    return __privateMethod(this, _AISearch_instances, send_fn).call(this, path, init, true);
  }
  if (!res.ok) throw await errorFrom(res);
  return res;
};
export {
  AISearch,
  AISearchError,
  TOKEN_REFRESH_MARGIN_MS
};
