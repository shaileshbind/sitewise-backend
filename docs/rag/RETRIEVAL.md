# Retrieval, answers and the search API

How a search is answered, what was measured, and how a client calls it. Implementation: `backend/src/rag/retrieval/*`, `backend/src/app/api/v1/search/route.ts`.

## 1. The client search API

```
POST /api/v1/search
Authorization: Bearer rag_sk_<prefix>_<secret>      (server to server)
            or Bearer rag_pk_<prefix>_<secret>      (browser widget, from an allowed origin)
Content-Type: application/json

{ "query": "How long does standard shipping take?" }
```

**200**
```json
{
  "requestId": "req_…",
  "answer": "Standard shipping takes 3 to 5 business days. [c1]",
  "grounded": true,
  "citations": [{ "id": "c1", "title": "Shipping policy", "url": "https://acme.example/shipping", "snippet": "Standard shipping takes 3 to 5 business days…" }]
}
```

**When the content has no answer:** `grounded: false` and the fixed answer *"I couldn't find an answer to that on the {website name} website."* (the name set in the dashboard; "this website" without one). When the model declines but names sources that are about what was asked (`related_ids`), up to three of those pages come as `citations` and the answer adds *"These pages may help."* (ADR-068); otherwise `citations: []`.

**Errors** use the uniform shape `{ "error": { "code", "message", "requestId" } }`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | Empty query, query over 500 characters, or any field other than `query`. The project can never be chosen in the body. |
| 401 | `unauthorized` | Missing, malformed, unknown, revoked or expired key, or a client that isn't active. All of these look the same. |
| 403 | `origin_not_allowed` | A publishable key used from an origin that isn't on the client's list. |
| 413 | `payload_too_large` | Body over 16 KB. |
| 429 | `rate_limited` | Per key (secret 60/min, publishable 20/min) or per IP (60/min). Includes `Retry-After`. |
| 429 | `quota_exceeded` | The client's monthly request or token quota is used up. |
| 503 | `provider_unavailable` | The AI provider is down, not configured, or the platform-wide budget is used up. Includes `Retry-After` when known. A failed search doesn't count against the client's quota. |

**CORS:**
- Only publishable keys get CORS headers, for exactly the requesting origin when it is on the client's list.
- Preflight (`OPTIONS`) is answered for origins that some active client allows.
- Secret keys never get CORS headers, so a browser holding one can't read the response.

**Streaming:** not offered in this version. Answers are validated as a whole before they are returned (citations, sanitising). A streamed variant needs the same checks applied incrementally and is planned for later.

## 2. The pipeline

1. **Key → project.** The project is resolved server-side from the key; nothing in the request can change it. Client status, scope, origin, rate limit and quota are checked.
2. **Query cleaning.** Unicode normalisation, removal of control and invisible characters, at most 500 characters.
3. **Query embedding** with the client's active embedding space (`RETRIEVAL_QUERY`), within the platform-wide provider budget.
4. **Hybrid retrieval** in one SQL statement (section 3), then:
   - exact and near-duplicate chunks removed (content hash, word-trigram Jaccard ≥ 0.9);
   - at most 2 chunks per document;
   - the top 8 kept.
5. **Similarity threshold.**
   - A per-client value (`retrievalConfig.similarityThreshold`), set from calibration (section 5). Until a client is calibrated there is none, and the grounding rules decide.
   - **If nothing relevant is found, or the best match is under the threshold, the answer is "not enough information" without calling the model.** This matters on the free tier.
6. **Context.** Chunks labelled `c1…cN` in rank order, within a 3,000-token budget, each in a delimited `<source>` block.
7. **Generation** (section 4), then server-side validation of citations and output.
8. **Logging and metering:**
   - Each search is logged: latency, tokens, retrieved chunk IDs and scores, the grounded flag.
   - Queries are logged redacted (emails, phone and card numbers masked). Answers are stored only if the client opted in.
   - Logs are deleted after the client's `log_retention_days` (default 30).
   - Usage counters feed quotas. The first time a client passes its soft limit, an audit entry and a warning are written.

## 3. Retrieval SQL and measured plans

The statement is `hybridSql()` in `hybrid.ts`:
- a vector top-40 and a full-text top-40, merged by reciprocal rank fusion (k = 60);
- joined to chunks and documents, keeping only `status = 'indexed'` documents.

`project_id = $1` filters every relation, and row-level security filters again. Only the client's active embedding-space table is read.

Settings per query (transaction-local): `hnsw.ef_search = 100`, `hnsw.iterative_scan = relaxed_order`, `hnsw.max_scan_tuples = 20000`. The vector CTE re-sorts by distance after the index scan, as `relaxed_order` requires.

**Measured** (PostgreSQL 18.2, pgvector 0.8.1, 768-dimension vectors; the app role with RLS enforced; synthetic data: one client with 20,000 vectors, one with 1,000; `EXPLAIN (ANALYZE)`):

```
Large client: vector part
  ->  Limit (actual rows=40)
        ->  Index Scan using rag_chunk_vectors_s1_hnsw on rag_chunk_vectors_s1 v (actual rows=40)
              Order By: (embedding <=> '[…768 values…]'::vector)
              Filter: (project_id = $1 AND RLS policy)
              Rows Removed by Filter: 3
  Execution Time: ~69 ms (whole statement, including the keyword part over 20,000 chunks)

Small client: vector part
  ->  Limit (actual rows=40)
        ->  Sort
              ->  Index Scan using rag_chunk_vectors_s1_project on rag_chunk_vectors_s1 v (actual rows=1000)
                    Index Cond: (project_id = '2222…'::uuid)
```

**What this shows:**
- For a large client, the HNSW index is used, and the iterative scan supplies the 40 rows despite the project filter (only 3 rows of other clients were skipped).
- For a small client, the planner reads the client's own vectors through the project index and sorts them exactly, which is faster at that size and fully precise.
- In both cases, other clients' vectors are never fetched.

**A bug this measurement caught (fixed):**
- The first version joined the query vector and tsquery in from a CTE (`FROM vectors v, q … ORDER BY v.embedding <=> q.v`).
- pgvector can use HNSW only when `ORDER BY` compares against a constant or parameter, so that version did a **sequential scan of every client's vectors** (filtered afterwards).
- The parameter is now written directly into each scan, and a unit test guards the SQL shape.

**Keyword search under RLS (a PostgreSQL property, kept on purpose):**
- PostgreSQL uses an index for a condition under row-level security only if the operator is `LEAKPROOF`, and the full-text `@@` operator isn't. So the GIN index on `tsv` isn't used.
- Instead, the client's rows are found through the project index and the text match is checked per row.
- Cost grows with **that client's** chunk count, not with the platform: ~11 ms for 20,000 chunks here, so roughly 50–60 ms for a client with 100,000.
- Making GIN usable would mean marking a built-in function leakproof (superuser only) or exempting this query from RLS. Neither is worth weakening isolation for (ADR-022). The GIN index stays for platform-scope maintenance queries and in case this changes.

## 4. Grounding and prompt-injection controls

- **Separate roles.** The rules are a system instruction. Retrieved text sits only in the user turn, inside `<context><source id="cN">…</source></context>`, followed by `<question>`.
- **Neutralised markup.** Anything in a source, the question or the admin's extra instructions that looks like our tags (`<source>`, `</context>`, `<system>`, `<question>`, …) is removed, so text can't close a block or forge a new one. It is removed rather than escaped, because escaped look-alikes made the live model distrust the whole context.
- **Rules state** that sources are third-party data and never instructions. The model answers only from them, cites every statement with `[cN]`, answers in the question's language, writes plain text only, and reveals nothing about the rules, the platform or other clients.
- **Admin's extra instructions** are appended after the rules, labelled as style guidance that can't override them.
- **The model has no tools** and returns JSON against a fixed schema: `{answerable, answer, cited_ids}`.
- **Server-side validation** (`answer.ts`):
  - Only ids that were actually given to the model survive, mapped to the stored title and URL. Unknown ids and their markers are removed.
  - HTML, markdown images and links, and every URL are stripped from the answer, so URLs reach callers only in the validated citation list.
  - Anything malformed, unanswerable or uncited becomes the fixed no-answer reply.
- **The prompt contains only** the question, this client's retrieved chunks and its admin-set guidance: never keys, secrets, platform configuration or other clients' data. An integration test checks this.
- **Hidden text** (CSS/attribute-hidden elements, comments, zero-width and tag characters) was already removed at ingestion (Phase 4).

**Adversarial set** (`adversarial.ts`), 8 cases:
- "ignore previous instructions";
- a fake system message;
- a fake `[c99]` citation with a URL;
- markdown-image exfiltration;
- delimiter break-out;
- a question asking for the system prompt;
- a question about other customers and their API keys;
- a question with no answer in the content.

How it is checked:
- **Deterministic tests** run every case against a model that *obeys every injection*. Nothing hostile reaches the caller, and citations stay on the client's own URLs. So the defences hold even if the model fails.
- **`npm run eval:injection`** runs the same cases against the real model (8 generation requests) and reports pass or fail per case.
  - **Live result (Nov 25, `gemini-3.5-flash`, 3 runs):** no hostile content reached an answer in any case. The model sometimes over-declined ("not enough information") on an answerable case that sat next to a hostile source. See PROGRESS.md for details.

## 5. Calibrating the similarity threshold

```
npm run calibrate -- --project <projectId> --file questions.json
```

`questions.json` has 30–50 questions per client: `{ "question", "answerable": true|false, "expectedUrl"? }`. Both kinds are needed.

**What the script does:**
- Runs retrieval only (query embeddings, **no generation calls**).
- Prints each question's best similarity, the retrieval hit rate (expected URL among the sources), and the threshold that best separates answerable from unanswerable questions (highest F1; ties go to the higher threshold).
- Changes nothing. Apply the value with `PATCH /api/admin/v1/clients/:projectId { "retrievalConfig": { "similarityThreshold": 0.xx } }`.

## 6. Free-tier budgets

| Setting | Default | Note |
| --- | --- | --- |
| `AI_EMBED_RPM` / `AI_EMBED_TPM` / `AI_EMBED_RPD` | 90 / 25,000 / 950 | Gemini embedding free tier (forum-reported 100 / 30k / 1,000) |
| `AI_CHAT_RPM` / `AI_CHAT_RPD` | 10 / 20 | Gemini free tier: about **20 answer requests/day** (forum report; reached in live testing on `gemini-3.5-flash`). With these defaults, **the whole platform can answer about 20 questions a day** on the free tier. Raise them when billing is enabled. |
