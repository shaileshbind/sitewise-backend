import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { chatProviderFor } from '../rag/ai/chat'
import { embedQueryWithUsage } from '../rag/ai/embeddings'
import { embeddingProviderFor, type SpaceInfo } from '../rag/ai/registry'
import { assertSpaceTable, getSpace } from '../rag/db/repositories/chunks'
import { getOwnWebsite } from '../rag/db/repositories/websites'
import { getPool } from '../rag/db/pool'
import { withProjectTx, type ProjectDb } from '../rag/db/tx'
import { hybridSql, projectTextConfigs, selectChunks, type RetrievedChunk } from '../rag/retrieval/hybrid'
import { pgHybridSearchProvider, type SearchProvider } from '../rag/retrieval/provider'
import { createRushDbClient, rushDbSearchProvider, syncWebsiteToRushDb } from '../rag/retrieval/rushdb'
import { createProjectContext, type ProjectContext } from '../rag/tenancy/context'

/**
 * Phase 12 (ADR-067): Postgres hybrid search against RushDB on one website's real pages, retrieval only.
 *
 *   RUSHDB_URL=http://127.0.0.1:3100 RUSHDB_TOKEN=… npm run eval:rushdb -- --website <id> [--questions 120]
 *
 * 1. Copies the website's live chunks and vectors into its RushDB tenant (timed).
 * 2. Writes test questions once with the answer model: for sampled chunks, a natural question the chunk answers and
 *    a short keyword search. The chunk's page is the right answer. Cached in .eval/ (git-ignored: it is client
 *    content); delete the file to write new ones.
 * 3. Embeds each question once; every system gets the same vector.
 * 4. Runs each system twice (the second pass is timed), then the hybrid systems again with 8 searches at once.
 *
 * Metrics: page hit@k after the same selection the answer step uses (8 chunks, at most 2 per page), mean
 * reciprocal rank of the first chunk of the right page among the 24 retrieved, chunk hit@8, latency, and how far
 * the two hybrid systems agree. Prints a summary and writes the raw results to .eval/.
 */

const OUT = path.join(process.cwd(), '.eval')
const PARAMS = { candidates: 40, limit: 24 }
const SELECT = { perDocument: 2, topK: 8 }
const CONCURRENCY = 8

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`)
  const v = i >= 0 ? process.argv[i + 1] : fallback
  if (!v) throw new Error(`missing --${name}`)
  return v
}

type Question = { chunkId: string; documentId: string; kind: 'natural' | 'keyword'; text: string }
const questionsFile = z.array(z.object({ chunkId: z.string(), documentId: z.string(), kind: z.enum(['natural', 'keyword']), text: z.string().min(1).max(500), vector: z.array(z.number()) }))

// --- Postgres single-leg variants (the two legs of hybridSql, each on its own) --------------------------------------

const LIVE = `c.generation = d.live_generation AND d.status IN ('indexed', 'pending', 'failed')`

async function pgLeg(db: ProjectDb, space: SpaceInfo, leg: 'vector' | 'text', vector: number[], text: string, configs: string[]): Promise<RetrievedChunk[]> {
  const cfgs = configs.length ? configs : ['simple']
  // $1 the website; then the vector ($2), or the text ($2) and its configurations ($3…).
  const tsq = cfgs.map((_, i) => `websearch_to_tsquery($${3 + i}::regconfig, $2)`).join(' || ')
  await db.query(`SET LOCAL hnsw.ef_search = 100`)
  await db.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
  const ranked =
    leg === 'vector'
      ? `SELECT v.chunk_id AS id, 1 - (v.embedding <=> $2::vector) AS score FROM ${assertSpaceTable(space.tableName)} v WHERE v.project_id = $1 ORDER BY v.embedding <=> $2::vector LIMIT ${PARAMS.candidates}`
      : `SELECT c.id, ts_rank_cd(c.tsv, (${tsq})) AS score FROM rag_document_chunks c WHERE c.project_id = $1 AND c.tsv @@ (${tsq}) ORDER BY score DESC LIMIT ${PARAMS.candidates}`
  const { rows } = await db.query<{ chunk_id: string; document_id: string; content: string; heading_context: string | null; title: string | null; source_url: string; content_hash: string; score: number }>(
    `WITH r AS MATERIALIZED (${ranked})
     SELECT c.id::text AS chunk_id, c.document_id::text AS document_id, c.content, c.heading_context, d.title, d.source_url, encode(c.content_hash, 'hex') AS content_hash, r.score
     FROM r JOIN rag_document_chunks c ON c.project_id = $1 AND c.id = r.id
     JOIN rag_documents d ON d.project_id = $1 AND d.id = c.document_id AND ${LIVE}
     ORDER BY r.score DESC, c.id LIMIT ${PARAMS.limit}`,
    leg === 'vector' ? [db.ctx.projectId, `[${vector.join(',')}]`] : [db.ctx.projectId, text, ...cfgs],
  )
  return rows.map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    content: r.content,
    headingContext: r.heading_context,
    title: r.title,
    sourceUrl: r.source_url,
    sourceType: 'website',
    contentHash: r.content_hash,
    similarity: leg === 'vector' ? Number(r.score) : null,
    keywordRank: leg === 'text' ? Number(r.score) : null,
    rrf: Number(r.score),
  }))
}

type HybridRow = {
  chunk_id: string
  document_id: string
  content: string
  heading_context: string | null
  title: string | null
  source_url: string
  source_type: string
  content_hash: string
  similarity: number | null
  keyword_rank: number | null
  rrf: string
}

/**
 * Today's hybrid SQL with an any-word keyword leg. websearch_to_tsquery requires every word of the question, which a
 * natural question rarely meets; here the question's terms are OR-ed (`&` becomes `|`). Same vector leg and fusion.
 */
const pgHybridAnyWord: SearchProvider = {
  name: 'pgvector-hybrid-or',
  async search(db, space, vector, text, p) {
    const cfgs = p.textSearchConfigs.length ? p.textSearchConfigs : ['simple']
    const sql = hybridSql(space, cfgs.length).replace(/websearch_to_tsquery\((\$\d+)::regconfig, \$3\)/g, "replace(plainto_tsquery($1::regconfig, $$3)::text, '&', '|')::tsquery")
    await db.query(`SET LOCAL hnsw.ef_search = 100`)
    await db.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
    await db.query(`SET LOCAL hnsw.max_scan_tuples = 20000`)
    const { rows } = await db.query<HybridRow>(sql, [db.ctx.projectId, `[${vector.join(',')}]`, text, p.candidates, p.limit, ...cfgs])
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      documentId: r.document_id,
      content: r.content,
      headingContext: r.heading_context,
      title: r.title,
      sourceUrl: r.source_url,
      sourceType: r.source_type,
      contentHash: r.content_hash,
      similarity: r.similarity === null ? null : Number(r.similarity),
      keywordRank: r.keyword_rank === null ? null : Number(r.keyword_rank),
      rrf: Number(r.rrf),
    }))
  },
}

/** Postgres's own execution time for today's hybrid query (EXPLAIN ANALYZE), without the network. */
async function pgServerMs(db: ProjectDb, space: SpaceInfo, vector: number[], text: string, configs: string[]): Promise<number> {
  const cfgs = configs.length ? configs : ['simple']
  await db.query(`SET LOCAL hnsw.ef_search = 100`)
  await db.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
  await db.query(`SET LOCAL hnsw.max_scan_tuples = 20000`)
  const { rows } = await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, TIMING OFF) ${hybridSql(space, cfgs.length)}`, [
    db.ctx.projectId,
    `[${vector.join(',')}]`,
    text,
    PARAMS.candidates,
    PARAMS.limit,
    ...cfgs,
  ])
  const line = rows.map((r) => r['QUERY PLAN']).find((l) => l.startsWith('Execution Time'))
  return Number(/([\d.]+) ms/.exec(line ?? '')?.[1] ?? NaN)
}

const pgLegProvider = (leg: 'vector' | 'text'): SearchProvider => ({
  name: `pgvector-${leg}`,
  search: (db, space, vector, text, p) => pgLeg(db, space, leg, vector, text, p.textSearchConfigs),
})

// --- test questions ------------------------------------------------------------------------------------------------

const SYSTEM = `You write test queries for a website search engine. Given one passage from the website, write:
- "natural": a question a visitor would ask that this passage answers. Use your own words: do not copy distinctive phrases from the passage.
- "keyword": a short search of 2 to 5 words a visitor would type to find this passage (names and product terms are fine).
Both must be answerable from this passage alone. Plain text, no quotes.`

async function writeQuestions(ctx: ProjectContext, space: SpaceInfo, count: number): Promise<z.infer<typeof questionsFile>> {
  // One substantial chunk per page first, evenly spread, so no page dominates.
  const sample = await withProjectTx(ctx, async (db) => {
    const { rows } = await db.query<{ chunk_id: string; document_id: string; title: string | null; content: string }>(
      `SELECT DISTINCT ON (c.document_id) c.id::text AS chunk_id, c.document_id::text AS document_id, d.title, c.content
       FROM rag_document_chunks c JOIN rag_documents d ON d.project_id = c.project_id AND d.id = c.document_id AND ${LIVE}
       WHERE c.project_id = $1 AND length(c.content) >= 400
       ORDER BY c.document_id, c.chunk_index`,
      [db.ctx.projectId],
    )
    const step = Math.max(1, rows.length / count)
    return Array.from({ length: Math.min(count, rows.length) }, (_, i) => rows[Math.floor(i * step)]!)
  })
  const chat = chatProviderFor({ provider: 'bedrock' })
  const embedder = embeddingProviderFor(space)
  const out: z.infer<typeof questionsFile> = []
  let tokens = 0
  for (let i = 0; i < sample.length; i += 4) {
    const batch = await Promise.all(
      sample.slice(i, i + 4).map(async (c) => {
        const r = await chat.generate({
          system: SYSTEM,
          user: `<passage>\n${c.title ? `${c.title}\n` : ''}${c.content.slice(0, 3000)}\n</passage>`,
          temperature: 0.3,
          maxOutputTokens: 300,
          jsonSchema: { type: 'object', properties: { natural: { type: 'string' }, keyword: { type: 'string' } }, required: ['natural', 'keyword'] },
        })
        tokens += r.promptTokens + r.completionTokens
        const q = z.object({ natural: z.string().min(3).max(500), keyword: z.string().min(2).max(200) }).parse(JSON.parse(r.text))
        const items: Question[] = [
          { chunkId: c.chunk_id, documentId: c.document_id, kind: 'natural', text: q.natural.trim() },
          { chunkId: c.chunk_id, documentId: c.document_id, kind: 'keyword', text: q.keyword.trim() },
        ]
        return Promise.all(items.map(async (it) => ({ ...it, vector: (await embedQueryWithUsage(embedder, it.text)).vector })))
      }),
    )
    out.push(...batch.flat())
    process.stdout.write(`\rquestions: ${out.length}/${sample.length * 2}`)
  }
  console.log(`\nwrote ${out.length} questions (${tokens.toLocaleString('en')} answer-model tokens)`)
  return out
}

// --- running and scoring -------------------------------------------------------------------------------------------

type Run = { system: string; question: number; ms: number; chunkIds: string[]; selected: string[]; selectedDocs: string[]; docRank: number | null }

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

async function runOnce(ctx: ProjectContext, space: SpaceInfo, provider: SearchProvider, questions: z.infer<typeof questionsFile>, configs: string[], concurrency = 1): Promise<Run[]> {
  const runs: Run[] = new Array(questions.length)
  let next = 0
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++
        if (i >= questions.length) return
        const q = questions[i]!
        const started = performance.now()
        const results = await withProjectTx(ctx, (db) => provider.search(db, space, q.vector, q.text, { ...PARAMS, textSearchConfigs: configs }))
        const ms = performance.now() - started
        const selected = selectChunks(results, SELECT)
        const firstOfDoc = results.findIndex((c) => c.documentId === q.documentId)
        runs[i] = {
          system: provider.name,
          question: i,
          ms,
          chunkIds: results.map((c) => c.chunkId),
          selected: selected.map((c) => c.chunkId),
          selectedDocs: selected.map((c) => c.documentId),
          docRank: firstOfDoc < 0 ? null : firstOfDoc + 1,
        }
      }
    }),
  )
  return runs
}

function score(runs: Run[], questions: z.infer<typeof questionsFile>, kind?: Question['kind']) {
  const rs = runs.filter((r) => !kind || questions[r.question]!.kind === kind)
  const docHit = (k: number) => mean(rs.map((r) => (r.selectedDocs.slice(0, k).includes(questions[r.question]!.documentId) ? 1 : 0)))
  return {
    n: rs.length,
    pageHit1: docHit(1),
    pageHit3: docHit(3),
    pageHit8: docHit(8),
    mrr: mean(rs.map((r) => (r.docRank ? 1 / r.docRank : 0))),
    chunkHit8: mean(rs.map((r) => (r.selected.includes(questions[r.question]!.chunkId) ? 1 : 0))),
    p50: pct(rs.map((r) => r.ms), 50),
    p95: pct(rs.map((r) => r.ms), 95),
  }
}

const jaccard = (a: string[], b: string[]) => {
  const A = new Set(a)
  const B = new Set(b)
  const inter = [...A].filter((x) => B.has(x)).length
  return A.size + B.size === 0 ? 1 : inter / (A.size + B.size - inter)
}

async function main() {
  const projectId = z.uuid().parse(arg('website'))
  const count = z.coerce.number().int().min(10).max(300).parse(arg('questions', '120'))
  let lastServerMs = Number.NaN
  const rushdb = createRushDbClient({
    url: z.string().url().parse(process.env.RUSHDB_URL),
    token: z.string().min(8).parse(process.env.RUSHDB_TOKEN),
    onServerTiming: (t) => (lastServerMs = t),
  })
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'eval-rushdb' }, scopes: ['search:read'], meta: { requestId: 'eval-rushdb', ip: null } })
  const { space, configs, liveChunks } = await withProjectTx(ctx, async (db) => {
    const website = await getOwnWebsite(db)
    if (!website) throw new Error('website not found')
    const s = await getSpace(db, website.activeEmbeddingSpace)
    if (!s) throw new Error('embedding space not found')
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM rag_document_chunks c JOIN rag_documents d ON d.project_id = c.project_id AND d.id = c.document_id AND ${LIVE} WHERE c.project_id = $1`,
      [projectId],
    )
    return { space: s, configs: await projectTextConfigs(db), liveChunks: rows[0]!.n }
  })
  console.log(`website ${projectId}: ${liveChunks} live chunks, space ${space.id} (${space.model}, ${space.dimensions} dims), text configs ${configs.join(',') || 'simple'}`)

  const t0 = performance.now()
  const copied = await withProjectTx(ctx, (db) => syncWebsiteToRushDb(db, space, rushdb))
  const syncMs = performance.now() - t0
  console.log(`copied ${copied} chunks to RushDB in ${(syncMs / 1000).toFixed(1)} s`)

  mkdirSync(OUT, { recursive: true })
  const qFile = path.join(OUT, `questions-${projectId}.json`)
  const questions = existsSync(qFile) ? questionsFile.parse(JSON.parse(readFileSync(qFile, 'utf8'))) : await writeQuestions(ctx, space, count)
  if (!existsSync(qFile)) writeFileSync(qFile, JSON.stringify(questions))

  const systems: SearchProvider[] = [
    pgHybridSearchProvider,
    pgLegProvider('vector'),
    pgLegProvider('text'),
    rushDbSearchProvider(rushdb, 'hybrid'),
    rushDbSearchProvider(rushdb, 'vector-exact'),
    rushDbSearchProvider(rushdb, 'vector-ann'),
    rushDbSearchProvider(rushdb, 'text'),
    pgHybridAnyWord,
    rushDbSearchProvider(rushdb, 'hybrid', { textWeight: 0.5 }, 'rushdb-hybrid-w0.5'),
    rushDbSearchProvider(rushdb, 'hybrid', { fusion: 'dbsf' }, 'rushdb-hybrid-dbsf'),
  ]
  const results: Record<string, Run[]> = {}
  for (const s of systems) {
    await runOnce(ctx, space, s, questions, configs)
    results[s.name] = await runOnce(ctx, space, s, questions, configs)
  }
  // Time inside each database for the hybrid query, without this machine's network: Postgres's EXPLAIN ANALYZE
  // execution time, and RushDB's serverTimingMs (whole milliseconds) for its hybrid request alone.
  const serverMs: Record<string, number[]> = { 'pgvector-hybrid': [], 'rushdb-hybrid': [] }
  for (const q of questions) {
    serverMs['pgvector-hybrid']!.push(await withProjectTx(ctx, (db) => pgServerMs(db, space, q.vector, q.text, configs)))
    lastServerMs = Number.NaN
    await rushdb.execute(`website:${projectId}`, {
      kind: 'query',
      query: {
        kind: 'hybrid',
        query: {
          labels: ['Chunk'],
          vector: { property: 'embedding', vector: q.vector, index: `chunk-vec-s${space.id}`, prefetchLimit: PARAMS.candidates },
          text: { index: 'chunk-text', query: q.text, prefetchLimit: PARAMS.candidates },
          limit: PARAMS.candidates,
          rrfK: 60,
        },
      },
    })
    serverMs['rushdb-hybrid']!.push(lastServerMs)
  }
  const concurrent: Record<string, { qps: number; p95: number }> = {}
  for (const s of [systems[0]!, systems[3]!]) {
    const t = performance.now()
    const runs = await runOnce(ctx, space, s, questions, configs, CONCURRENCY)
    concurrent[s.name] = { qps: questions.length / ((performance.now() - t) / 1000), p95: pct(runs.map((r) => r.ms), 95) }
  }

  const f = (x: number) => (x * 100).toFixed(1).padStart(5)
  const ms = (x: number) => x.toFixed(1).padStart(6)
  console.log(`\n${questions.length} questions (${questions.filter((q) => q.kind === 'natural').length} natural, ${questions.filter((q) => q.kind === 'keyword').length} keyword)\n`)
  console.log('system               | kind     | page@1 | page@3 | page@8 |   MRR | chunk@8 | p50 ms | p95 ms')
  const summary: Record<string, unknown> = {}
  for (const s of systems) {
    for (const kind of [undefined, 'natural', 'keyword'] as const) {
      const sc = score(results[s.name]!, questions, kind)
      summary[`${s.name}:${kind ?? 'all'}`] = sc
      console.log(`${s.name.padEnd(20)} | ${(kind ?? 'all').padEnd(8)} | ${f(sc.pageHit1)}% | ${f(sc.pageHit3)}% | ${f(sc.pageHit8)}% | ${sc.mrr.toFixed(3)} | ${f(sc.chunkHit8)}% | ${ms(sc.p50)} | ${ms(sc.p95)}`)
    }
  }
  const agree = mean(results['pgvector-hybrid']!.map((r, i) => jaccard(r.selected, results['rushdb-hybrid']![i]!.selected)))
  const vecAgree = mean(results['pgvector-vector']!.map((r, i) => jaccard(r.chunkIds.slice(0, 10), results['rushdb-vector-exact']![i]!.chunkIds.slice(0, 10))))
  const annAgree = mean(results['rushdb-vector-exact']!.map((r, i) => jaccard(r.chunkIds.slice(0, 10), results['rushdb-vector-ann']![i]!.chunkIds.slice(0, 10))))
  console.log(`\nagreement (Jaccard): selected 8, pg hybrid vs RushDB hybrid ${agree.toFixed(3)}; top 10, pg vector vs RushDB exact ${vecAgree.toFixed(3)}; RushDB exact vs ANN ${annAgree.toFixed(3)}`)
  for (const [name, c] of Object.entries(concurrent)) console.log(`${CONCURRENCY} at once: ${name} ${c.qps.toFixed(1)} searches/s, p95 ${c.p95.toFixed(1)} ms`)
  const server = Object.fromEntries(Object.entries(serverMs).map(([k, v]) => [k, { p50: pct(v, 50), p95: pct(v, 95), mean: mean(v) }]))
  for (const [name, s] of Object.entries(server)) console.log(`inside the database, hybrid query: ${name} p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms, mean ${s.mean.toFixed(1)} ms`)

  const report = { at: new Date().toISOString(), projectId, liveChunks, copied, syncMs, space: { id: space.id, model: space.model, dimensions: space.dimensions }, summary, agree, vecAgree, annAgree, concurrent, server }
  writeFileSync(path.join(OUT, `report-${projectId}-${Date.now()}.json`), JSON.stringify({ ...report, runs: results }))
  console.log(`\nsummary JSON:\n${JSON.stringify(report)}`)
  await getPool().end()
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.stack : err)
  await getPool().end()
  process.exit(1)
})
