# RushDB evaluation (v2 Phase 12)

Should search move from PostgreSQL + pgvector to RushDB? This page records what was measured on Dec 2, 2026, and the recommendation (ADR-067). Nothing was switched: search still runs on Postgres.

## Recommendation

**Stay on PostgreSQL + pgvector.** On a real website, RushDB found the right page no more often than today's search (slightly less, within noise), returned the same vector results, and was faster only by milliseconds that a search doesn't notice. Adopting it would add a second datastore to run, back up, secure and keep in sync, with a young engine and no stated hosting region for its cloud. The evaluation code stays in the repository, so the comparison can be repeated when the numbers below change.

**Re-evaluate when any of these happens:**
- Retrieval inside the database takes more than about 50 ms at p95 for a website (today about 8 ms), for example because one website has hundreds of thousands of chunks or the vector table holds millions of rows.
- Keyword-heavy search (product codes, names, exact phrases) becomes a priority. Then first try a BM25 ranking inside Postgres (an extension), since RushDB's advantage here is its keyword ranking, not its vectors.
- Graph features (relationships between pages, entities, agent memory) become a requirement.

## What RushDB is today

- **RushDB 3.x** (image `rushdb/rushdb:3.0.16`, built Nov 29, 2026): one Rust binary under **Apache-2.0**. It no longer needs Neo4j; the Neo4j-based 2.x line is legacy, with security fixes until 2027-10-28.
- **Search:** it stores vectors computed by us (it never calls a model): cosine, dot or Euclidean, exact or HNSW (cosine only). Keyword search is BM25 (tantivy defaults, no stemming, no stop words). Hybrid search fuses both by reciprocal rank or score (DBSF), filtered before ranking.
- **Isolation:** in multitenant mode every request names a tenant in a header and in the envelope; each tenant has its own keyspace. Signed capability tokens can be limited to one tenant and to reading.
- **Hosting:** self-hosting is free. RushDB Cloud has Free, Pro ($49 a month), Team ($199) and Enterprise plans, but publishes **no regions and no data-residency statement**, so this evaluation used a local server only and sent no client content to a third party. Windows needs Docker or WSL 2.
- Sources: [repository](https://github.com/rush-db/rushdb) (README, LICENSE), [engine docs](https://docs.rushdb.com/engine/indexes-and-search/) (vector, full-text, hybrid, tenants, authentication, limits, configuration), [pricing](https://rushdb.com/pricing).

## How it was measured

- **Corpus:** the schbang.com website on the dev database: 142 indexed pages, **893 live chunks**, Bedrock Cohere embed v4 vectors (1,536 dimensions), English full-text configuration.
- **RushDB:** 3.0.16 in Docker on this machine, multitenant, bound to `127.0.0.1`. One tenant per website. The website's live chunks and their existing vectors were copied in **1.4 s**.
- **Questions:** 120 pages sampled evenly; for one substantial chunk of each, the answer model (Claude Haiku 5.5 on Bedrock) wrote a natural question in its own words and a 2–5 word keyword search: **240 questions**. The chunk's page is the right answer. About 91,000 model tokens and 240 query embeddings. The questions stay in the git-ignored `backend/.eval/` folder: they come from client content.
- **Same input for everyone:** each question was embedded once; every system got the same vector and text, the same 40 candidates and 24 results, and the same selection the answer step uses (8 chunks, at most 2 per page).
- **Metrics:** *page@k*: the right page is among the first k selected chunks' pages; *MRR*: reciprocal rank of the right page's first chunk among the 24 results; *chunk@8*: the exact chunk is among the 8 selected.
- **RushDB results are read back from Postgres** in the website's own scope (the provider's design), so they had to be live in Postgres to count, like Postgres's own.

## Results

### Quality (240 questions)

| System | page@1 | page@3 | page@8 | MRR | chunk@8 |
| --- | --- | --- | --- | --- | --- |
| **Postgres hybrid (today)** | **90.0%** | 96.7% | **99.2%** | **0.931** | **93.8%** |
| Postgres vector only | 87.5% | 97.1% | 99.2% | 0.915 | 94.6% |
| Postgres keyword only | 36.3% | 40.0% | 40.4% | 0.378 | 35.8% |
| Postgres hybrid, any-word keyword leg | 78.8% | 90.0% | 96.3% | 0.844 | 87.5% |
| RushDB hybrid (RRF, k = 60) | 86.7% | 95.4% | 99.2% | 0.911 | 90.8% |
| RushDB hybrid, keyword weight 0.5 | 87.1% | **97.1%** | 98.8% | 0.915 | 93.3% |
| RushDB hybrid, DBSF fusion | 88.8% | 95.8% | 98.8% | 0.923 | 92.9% |
| RushDB vector (exact and HNSW) | 87.5% | 97.1% | 99.2% | 0.915 | 94.6% |
| RushDB keyword (BM25) | 84.6% | 93.3% | 96.7% | 0.890 | 86.7% |

By question type, page@1:

| System | Natural (120) | Keyword (120) |
| --- | --- | --- |
| Postgres hybrid (today) | 90.8% | 89.2% |
| Postgres keyword only | 0.0% | 72.5% |
| RushDB hybrid | 87.5% | 85.8% |
| RushDB hybrid, DBSF | 88.3% | 89.2% |
| RushDB keyword (BM25) | 82.5% | 86.7% |

What this shows:
- **Vectors are the same in both:** Postgres and RushDB returned identical top-10 chunks for every question (agreement 1.000), and RushDB's HNSW matched its exact search (1.000).
- **Hybrid quality is level.** Today's search has the best page@1, page@8 and MRR; RushDB's best settings come within about one point on each measure, and are ahead at page@3. With 240 questions one point is two or three questions, so neither is meaningfully better. The two hybrids share about 5 of their 8 selected chunks (agreement 0.45), yet find the right page equally often.
- **RushDB's keyword search is much better than Postgres's** (natural questions: 82.5% against 0%). Postgres's keyword leg requires every word of the question (`websearch_to_tsquery`), so it almost never matches a natural question; it adds a precise boost when a search names something exactly. Letting any word match in Postgres made today's search *worse* (78.8%): Postgres's ranking (`ts_rank_cd`) is weaker than BM25 at ranking partial matches. That points to a BM25 ranking inside Postgres as the cheaper experiment if keyword search ever matters more.
- The comparison stops where the answer step starts: the chunks handed to it, not the answers.

### Speed

| Measure | Postgres hybrid | RushDB hybrid |
| --- | --- | --- |
| Inside the database, p50 / p95 | 6.3 / 7.8 ms | 1.0 / 2.0 ms |
| End to end on this machine, p50 / p95 | 55 / 59 ms | 7 / 11 ms |
| 8 searches at once on this machine | 133 searches/s, p95 67 ms | 347 searches/s, p95 28 ms |

- **The end-to-end gap is this machine, not Postgres.** Any query with a parameter over about 16 KB took 44 ms more on every call through Docker Desktop's port forwarding on Windows (`SELECT length($1)`: 0.7 ms with 8 KB, 44 ms with 30 KB). A 1,536-dimension query vector is about 30 KB as text. RushDB received the same vector over HTTP without the delay. Production runs on Linux with the database on a private network, where this is not expected (not measured).
- **Inside the database** RushDB is about 5 ms faster per search. A search also embeds the question and generates an answer with Bedrock, which take far longer, so visitors wouldn't notice.
- **Footprint for this website:** RushDB used about 79 MB of memory and 44 MB of disk; Postgres holds the same chunks and vectors in about 26 MB.

### Isolation (tests, real local RushDB)

- A website's tenant never returns another website's chunks, in every mode (`rushdb.test`).
- A missing or mismatched tenant is refused (`missing_scope`, `scope_mismatch`, HTTP 403); a read-only capability token for one website can't read another tenant or write.
- A stale copy (a page re-indexed in Postgres) and a record planted in the wrong tenant were both dropped, because results are re-read from Postgres in the website's scope. In production that read-back would be the safety net if the copy ever diverged.

## What adopting it would take (not built)

- **Keeping the copy in step:** every index generation swap, page removal, exclusion rule, re-embedding and website deletion would also have to reach RushDB, through the outbox and a worker, with retries and a reconciliation job. Search would briefly answer from a stale copy after each change, or fall back to Postgres.
- **A second datastore** to deploy, monitor, back up (its replication is asynchronous with manual promotion) and secure (TLS, a signing secret for tenant tokens, the bootstrap token).
- **Isolation would rest on RushDB's tenant keyspaces** plus the Postgres read-back, instead of row-level security plus SQL filters.
- **A young engine:** 3.x replaced the Neo4j-based 2.x this year; the image used was three days old.
- **RushDB Cloud** would send client page content to a provider with no stated region (no India region listed).

## Limits of this evaluation

- One English website of 893 chunks: it says nothing about scale (millions of vectors), where per-tenant indexes could favour RushDB and a shared HNSW index needs care in Postgres.
- The questions were written by a model from the chunks themselves (known-item search), not taken from real visitors.
- Speeds come from a Windows laptop with Docker Desktop.
- Answers were not compared, only what retrieval hands to the answer step.

## Repeating it

```bash
docker run -d --name rag-ai-search-rushdb -p 127.0.0.1:3100:3000 -v rag-ai-search-rushdb:/data \
  -e RUSHDB_TOKEN=<random> -e RUSHDB_CAPABILITY_SECRET=<64 hex> \
  rushdb/rushdb@sha256:cbd29608e033f8d43f6a1e122580095a6ec6a13051c4f606e46423ffb08ed91c --multitenant --pgwire-port 0
cd backend
RUSHDB_URL=http://127.0.0.1:3100 RUSHDB_TOKEN=<random> npm run eval:rushdb -- --website <websiteId> [--questions 120]
RUSHDB_URL=… RUSHDB_TOKEN=… RUSHDB_CAPABILITY_SECRET=… npx vitest run --project integration tests/integration/rushdb.test.ts
```

The script copies the website's live chunks into its tenant, writes questions once (cached in `backend/.eval/`; delete the file for new ones), and prints the tables above. The integration test is skipped when `RUSHDB_URL` isn't set, as in CI.
