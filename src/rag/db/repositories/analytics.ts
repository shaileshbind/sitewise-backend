import type { PlatformDb, ProjectDb } from '../tx'

/**
 * Analytics reads (PLAN_V2 §13), per platform, client, website and key. Charts and totals come from the daily
 * roll-ups (rag_usage_daily, rag_search_daily), so they outlive search-log retention; questions come from the
 * search logs and so only cover the retention period.
 *
 * Latency over several websites, keys or days is the search-weighted average of the daily percentiles: exact for
 * one website, key and channel on one day, an approximation otherwise.
 */

export type AnalyticsScope = { clientId?: string; projectId?: string; credentialId?: string }
export type DayRange = { from: string; to: string }

export type Searches = { answered: number; noAnswer: number; errors: number; total: number }
export type Tokens = { requests: number; input: number; output: number; estimatedInput: number; unreportedRequests: number }
export type DayFigures = {
  day: string
  searches: Searches
  feedback: { up: number; down: number }
  latency: { p50Ms: number | null; p95Ms: number | null }
  tokens: Tokens
  costUsd: number
}

/** WHERE conditions for a roll-up table, given the scope; parameters start at $3 ($1, $2 are the range). */
function scoped(s: AnalyticsScope): { where: string; params: unknown[] } {
  const conds = ['day >= $1::date', 'day <= $2::date']
  const params: unknown[] = []
  const add = (sql: string, v: unknown) => {
    params.push(v)
    conds.push(sql.replace('?', `$${params.length + 2}`))
  }
  if (s.clientId) add('client_id = ?::uuid', s.clientId)
  if (s.projectId) add('project_id = ?::uuid', s.projectId)
  if (s.credentialId) add('credential_id = ?::bigint', s.credentialId)
  return { where: conds.join(' AND '), params }
}

const searchSums = `sum(answered)::int AS answered, sum(no_answer)::int AS no_answer, sum(errors)::int AS errors,
  sum(feedback_up)::int AS feedback_up, sum(feedback_down)::int AS feedback_down,
  sum(latency_p50_ms::numeric * (answered + no_answer + errors)) / nullif(sum(answered + no_answer + errors) FILTER (WHERE latency_p50_ms IS NOT NULL), 0) AS p50,
  sum(latency_p95_ms::numeric * (answered + no_answer + errors)) / nullif(sum(answered + no_answer + errors) FILTER (WHERE latency_p95_ms IS NOT NULL), 0) AS p95,
  sum(answered + no_answer + errors) FILTER (WHERE latency_p50_ms IS NOT NULL)::int AS timed`
const usageSums = `sum(requests)::bigint AS requests, sum(input_tokens)::bigint AS input_tokens, sum(output_tokens)::bigint AS output_tokens,
  sum(estimated_input_tokens)::bigint AS estimated_input_tokens, sum(unreported_requests)::bigint AS unreported_requests, sum(cost_micros)::bigint AS cost_micros`

type SearchRow = { answered: number | null; no_answer: number | null; errors: number | null; feedback_up: number | null; feedback_down: number | null; p50: string | null; p95: string | null; timed: number | null }
type UsageRow = { requests: string | null; input_tokens: string | null; output_tokens: string | null; estimated_input_tokens: string | null; unreported_requests: string | null; cost_micros: string | null }

const searchesOf = (r: SearchRow | undefined): Searches => {
  const answered = r?.answered ?? 0
  const noAnswer = r?.no_answer ?? 0
  const errors = r?.errors ?? 0
  return { answered, noAnswer, errors, total: answered + noAnswer + errors }
}
const tokensOf = (r: UsageRow | undefined): Tokens => ({
  requests: Number(r?.requests ?? 0),
  input: Number(r?.input_tokens ?? 0),
  output: Number(r?.output_tokens ?? 0),
  estimatedInput: Number(r?.estimated_input_tokens ?? 0),
  unreportedRequests: Number(r?.unreported_requests ?? 0),
})
const ms = (v: string | null | undefined) => (v === null || v === undefined ? null : Math.round(Number(v)))
const usd = (micros: string | null | undefined) => Number(micros ?? 0) / 1_000_000

/** One row per day in the range (days without activity are zeros), plus totals. */
export async function analyticsSeries(db: PlatformDb | ProjectDb, scope: AnalyticsScope, range: DayRange): Promise<{ days: DayFigures[]; totals: Omit<DayFigures, 'day'> }> {
  const { where, params } = scoped(scope)
  const args = [range.from, range.to, ...params]
  const s = await db.query<SearchRow & { day: string }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, ${searchSums} FROM rag_search_daily WHERE ${where} GROUP BY day`,
    args,
  )
  const u = await db.query<UsageRow & { day: string }>(`SELECT to_char(day, 'YYYY-MM-DD') AS day, ${usageSums} FROM rag_usage_daily WHERE ${where} GROUP BY day`, args)
  const sByDay = new Map(s.rows.map((r) => [r.day, r]))
  const uByDay = new Map(u.rows.map((r) => [r.day, r]))

  const days: DayFigures[] = []
  for (let d = new Date(`${range.from}T00:00:00Z`); d <= new Date(`${range.to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10)
    const sr = sByDay.get(day)
    const ur = uByDay.get(day)
    days.push({
      day,
      searches: searchesOf(sr),
      feedback: { up: sr?.feedback_up ?? 0, down: sr?.feedback_down ?? 0 },
      latency: { p50Ms: ms(sr?.p50), p95Ms: ms(sr?.p95) },
      tokens: tokensOf(ur),
      costUsd: usd(ur?.cost_micros),
    })
  }

  const weighted = (pick: (r: SearchRow) => string | null) => {
    let sum = 0
    let n = 0
    for (const r of s.rows) {
      const v = pick(r)
      if (v !== null && r.timed) {
        sum += Number(v) * r.timed
        n += r.timed
      }
    }
    return n ? Math.round(sum / n) : null
  }
  const total = <T,>(f: (d: DayFigures) => T, add: (a: T, b: T) => T, zero: T) => days.reduce((acc, d) => add(acc, f(d)), zero)
  const addSearches = (a: Searches, b: Searches): Searches => ({ answered: a.answered + b.answered, noAnswer: a.noAnswer + b.noAnswer, errors: a.errors + b.errors, total: a.total + b.total })
  const addTokens = (a: Tokens, b: Tokens): Tokens => ({
    requests: a.requests + b.requests,
    input: a.input + b.input,
    output: a.output + b.output,
    estimatedInput: a.estimatedInput + b.estimatedInput,
    unreportedRequests: a.unreportedRequests + b.unreportedRequests,
  })
  return {
    days,
    totals: {
      searches: total((d) => d.searches, addSearches, searchesOf(undefined)),
      feedback: total((d) => d.feedback, (a, b) => ({ up: a.up + b.up, down: a.down + b.down }), { up: 0, down: 0 }),
      latency: { p50Ms: weighted((r) => r.p50), p95Ms: weighted((r) => r.p95) },
      tokens: total((d) => d.tokens, addTokens, tokensOf(undefined)),
      costUsd: Math.round(days.reduce((a, d) => a + d.costUsd, 0) * 1_000_000) / 1_000_000,
    },
  }
}

export type BreakdownRow = { key: string; label: string; detail: string | null; searches: Searches; feedback: { up: number; down: number }; tokens: Tokens; costUsd: number }

const BREAKDOWNS = {
  client: { column: 'client_id', label: `SELECT client_id::text AS key, name AS label, NULL AS detail FROM rag_clients WHERE client_id::text = ANY($1)` },
  website: { column: 'project_id', label: `SELECT project_id::text AS key, name AS label, website_host AS detail FROM rag_websites WHERE project_id::text = ANY($1)` },
  key: {
    column: 'credential_id',
    label: `SELECT id::text AS key, coalesce(label, kind || ' key') AS label, kind || ' · ' || lookup_prefix AS detail FROM rag_credentials WHERE id::text = ANY($1)`,
  },
} as const

/** Totals per client, website or key over the range, busiest first. Key "0" is usage without a key (playground, indexing). */
export async function analyticsBreakdown(db: PlatformDb | ProjectDb, scope: AnalyticsScope, range: DayRange, by: keyof typeof BREAKDOWNS, limit = 50): Promise<BreakdownRow[]> {
  const b = BREAKDOWNS[by]
  const { where, params } = scoped(scope)
  const args = [range.from, range.to, ...params]
  const s = await db.query<SearchRow & { key: string }>(`SELECT ${b.column}::text AS key, ${searchSums} FROM rag_search_daily WHERE ${where} GROUP BY ${b.column}`, args)
  const u = await db.query<UsageRow & { key: string }>(`SELECT ${b.column}::text AS key, ${usageSums} FROM rag_usage_daily WHERE ${where} GROUP BY ${b.column}`, args)
  const keys = [...new Set([...s.rows.map((r) => r.key), ...u.rows.map((r) => r.key)])]
  const labels = new Map((await db.query<{ key: string; label: string; detail: string | null }>(b.label, [keys])).rows.map((r) => [r.key, r]))
  const sBy = new Map(s.rows.map((r) => [r.key, r]))
  const uBy = new Map(u.rows.map((r) => [r.key, r]))
  return keys
    .map((key) => {
      const sr = sBy.get(key)
      const ur = uBy.get(key)
      const l = labels.get(key)
      return {
        key,
        label: l?.label ?? (by === 'key' && key === '0' ? 'No key (playground, indexing)' : 'Deleted'),
        detail: l?.detail ?? null,
        searches: searchesOf(sr),
        feedback: { up: sr?.feedback_up ?? 0, down: sr?.feedback_down ?? 0 },
        tokens: tokensOf(ur),
        costUsd: usd(ur?.cost_micros),
      }
    })
    .sort((a, b) => b.searches.total - a.searches.total || b.costUsd - a.costUsd || a.label.localeCompare(b.label))
    .slice(0, limit)
}

/** Tokens and cost per kind of AI call and channel (`via`) over the range. */
export async function usageByKind(db: PlatformDb | ProjectDb, scope: AnalyticsScope, range: DayRange) {
  const { where, params } = scoped(scope)
  const { rows } = await db.query<UsageRow & { kind: string; via: string; provider: string; model: string }>(
    `SELECT kind, via, provider, model, ${usageSums} FROM rag_usage_daily WHERE ${where} GROUP BY kind, via, provider, model ORDER BY kind, via, provider, model`,
    [range.from, range.to, ...params],
  )
  return rows.map((r) => ({ kind: r.kind, via: r.via, provider: r.provider, model: r.model, tokens: tokensOf(r), costUsd: usd(r.cost_micros) }))
}

export type QuestionRow = { question: string; asked: number; answered: number; noAnswer: number; disliked: number; lastAskedAt: string }

/**
 * Most-asked and unanswered questions for one website, from the redacted search logs (so only within log
 * retention). Questions are grouped case- and whitespace-insensitively, a follow-up by its standalone version (so "and
 * the price?" counts with the question it stands for); errors and the admin playground are left out. A declined
 * off-topic question isn't a gap in the site's content, so only "not found" counts as unanswered (searches logged
 * before answer types count as before).
 */
const NOT_FOUND = `l.status = 'no_answer' AND coalesce(l.answer_type, 'not_found') = 'not_found'`

export async function websiteQuestions(db: PlatformDb | ProjectDb, projectId: string, days: number, limit = 25): Promise<{ top: QuestionRow[]; unanswered: QuestionRow[] }> {
  const base = `SELECT min(coalesce(l.standalone_query_redacted, l.query_redacted)) AS question, count(*)::int AS asked,
      count(*) FILTER (WHERE l.status = 'answered')::int AS answered,
      count(*) FILTER (WHERE ${NOT_FOUND})::int AS no_answer,
      count(f.rating) FILTER (WHERE f.rating = -1)::int AS disliked, max(l.created_at) AS last_asked_at
    FROM rag_search_logs l LEFT JOIN rag_search_feedback f ON f.project_id = l.project_id AND f.request_id = l.request_id
    WHERE l.project_id = $1 AND l.created_at >= now() - make_interval(days => $2) AND l.query_redacted IS NOT NULL
      AND l.status <> 'error' AND l.channel <> 'playground'
    GROUP BY lower(regexp_replace(btrim(coalesce(l.standalone_query_redacted, l.query_redacted)), '\\s+', ' ', 'g'))`
  type Row = { question: string; asked: number; answered: number; no_answer: number; disliked: number; last_asked_at: Date }
  const map = (r: Row): QuestionRow => ({
    question: r.question,
    asked: r.asked,
    answered: r.answered,
    noAnswer: r.no_answer,
    disliked: r.disliked,
    lastAskedAt: r.last_asked_at.toISOString(),
  })
  const top = await db.query<Row>(`${base} ORDER BY asked DESC, last_asked_at DESC LIMIT $3`, [projectId, days, limit])
  const unanswered = await db.query<Row>(
    `${base} HAVING count(*) FILTER (WHERE ${NOT_FOUND}) > 0 OR count(f.rating) FILTER (WHERE f.rating = -1) > 0
     ORDER BY count(*) FILTER (WHERE ${NOT_FOUND}) + count(f.rating) FILTER (WHERE f.rating = -1) DESC, last_asked_at DESC LIMIT $3`,
    [projectId, days, limit],
  )
  return { top: top.rows.map(map), unanswered: unanswered.rows.map(map) }
}

/** Index health for one website: pages by status, stale and failed pages with reasons, the last crawl and its failed URLs. */
export async function websiteIndexHealth(db: PlatformDb | ProjectDb, projectId: string, limit = 50) {
  const byStatus = await db.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM rag_documents WHERE project_id = $1 AND status <> 'superseded' GROUP BY status`,
    [projectId],
  )
  const pages: Record<string, number> = { indexed: 0, pending: 0, failed: 0, tombstoned: 0 }
  for (const r of byStatus.rows) pages[r.status] = r.n

  type PageRow = { id: string; source_url: string; title: string | null; status: string; error: string | null; current_version: number; live_version: number | null; updated_at: Date }
  const page = (r: PageRow) => ({
    id: r.id,
    url: r.source_url,
    title: r.title,
    status: r.status,
    currentVersion: r.current_version,
    liveVersion: r.live_version,
    reason: r.error ?? (r.status === 'pending' ? 'Waiting to be indexed' : null),
    updatedAt: r.updated_at.toISOString(),
  })
  const cols = `id::text, source_url, title, status, error, current_version, live_version, updated_at`
  // Stale: search still answers from an older version of the page (PLAN_V2 §8).
  const stale = await db.query<PageRow & { total: number }>(
    `SELECT ${cols}, count(*) OVER ()::int AS total FROM rag_documents
     WHERE project_id = $1 AND status IN ('pending', 'indexed', 'failed') AND live_version IS NOT NULL AND live_version <> current_version
     ORDER BY updated_at DESC LIMIT $2`,
    [projectId, limit],
  )
  const failed = await db.query<PageRow & { total: number }>(
    `SELECT ${cols}, count(*) OVER ()::int AS total FROM rag_documents WHERE project_id = $1 AND status = 'failed' ORDER BY updated_at DESC LIMIT $2`,
    [projectId, limit],
  )

  const last = await db.query<{
    id: string
    kind: string
    state: string
    total: number
    processed: number
    unchanged: number
    failed: number
    skipped: number
    started_at: Date | null
    finished_at: Date | null
    error: string | null
  }>(
    `SELECT id::text, kind, state, total, processed, unchanged, failed, skipped, started_at, finished_at, error
     FROM rag_crawl_jobs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [projectId],
  )
  const job = last.rows[0]
  const failedUrls = job
    ? await db.query<{ url: string; status: string; http_status: number | null; error: string | null }>(
        `SELECT url, status, http_status, error FROM rag_crawl_urls WHERE project_id = $1 AND crawl_job_id = $2 AND status IN ('failed', 'blocked')
         ORDER BY updated_at DESC LIMIT $3`,
        [projectId, job.id, limit],
      )
    : { rows: [] }

  return {
    pages: { ...pages, stale: stale.rows[0]?.total ?? 0 },
    stalePages: stale.rows.map(page),
    failedPages: failed.rows.map(page),
    lastCrawl: job
      ? {
          id: job.id,
          kind: job.kind,
          state: job.state,
          counts: { total: job.total, processed: job.processed, unchanged: job.unchanged, failed: job.failed, skipped: job.skipped },
          startedAt: job.started_at?.toISOString() ?? null,
          finishedAt: job.finished_at?.toISOString() ?? null,
          error: job.error,
          failedUrls: failedUrls.rows.map((r) => ({ url: r.url, status: r.status, httpStatus: r.http_status, reason: r.error })),
        }
      : null,
  }
}

/**
 * Active websites that need attention: no verified domain record, failed pages, or a failed last crawl. The
 * verification test here is "no verified record"; the caller confirms each against the full coverage rules.
 */
export async function problemCandidates(db: PlatformDb, limit = 20) {
  const { rows } = await db.query<{ project_id: string; failed_pages: number; last_crawl_state: string | null; last_crawl_error: string | null }>(
    `SELECT w.project_id, f.n AS failed_pages, j.state AS last_crawl_state, j.error AS last_crawl_error
     FROM rag_websites w
     CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM rag_documents d WHERE d.project_id = w.project_id AND d.status = 'failed') f
     LEFT JOIN LATERAL (SELECT state, error FROM rag_crawl_jobs c WHERE c.project_id = w.project_id ORDER BY c.created_at DESC LIMIT 1) j ON true
     WHERE w.status = 'active' AND w.deleted_at IS NULL
       AND (f.n > 0 OR j.state = 'failed'
            OR NOT EXISTS (SELECT 1 FROM rag_domain_verifications v WHERE v.project_id = w.project_id AND v.status = 'verified'))
     ORDER BY f.n DESC, w.created_at DESC LIMIT $1`,
    [limit],
  )
  return rows.map((r) => ({ projectId: r.project_id, failedPages: r.failed_pages, lastCrawlState: r.last_crawl_state, lastCrawlError: r.last_crawl_error }))
}
