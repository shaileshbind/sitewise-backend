import type { PlatformDb, ProjectDb } from '../tx'

/** Search logs and monthly usage counters (quotas). */

export const currentPeriod = () => {
  const now = new Date()
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`
}

export async function getUsageCounter(db: ProjectDb): Promise<{ requests: number; tokens: number; softAlertedAt: Date | null }> {
  const { rows } = await db.query<{ requests: number; tokens: string; soft_alerted_at: Date | null }>(
    `SELECT requests, tokens::text, soft_alerted_at FROM rag_usage_counters WHERE project_id = $1 AND period = $2`,
    [db.ctx.projectId, currentPeriod()],
  )
  const r = rows[0]
  return { requests: r?.requests ?? 0, tokens: Number(r?.tokens ?? 0), softAlertedAt: r?.soft_alerted_at ?? null }
}

export async function addUsage(db: ProjectDb, requests: number, tokens: number): Promise<{ requests: number; tokens: number; softAlertedAt: Date | null }> {
  const { rows } = await db.query<{ requests: number; tokens: string; soft_alerted_at: Date | null }>(
    `INSERT INTO rag_usage_counters (project_id, period, requests, tokens) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, period) DO UPDATE SET requests = rag_usage_counters.requests + $3, tokens = rag_usage_counters.tokens + $4
     RETURNING requests, tokens::text, soft_alerted_at`,
    [db.ctx.projectId, currentPeriod(), requests, tokens],
  )
  return { requests: rows[0]!.requests, tokens: Number(rows[0]!.tokens), softAlertedAt: rows[0]!.soft_alerted_at }
}

/** Marks the soft-limit alert as sent for this month; true only the first time. */
export async function markSoftAlert(db: ProjectDb): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE rag_usage_counters SET soft_alerted_at = now() WHERE project_id = $1 AND period = $2 AND soft_alerted_at IS NULL`,
    [db.ctx.projectId, currentPeriod()],
  )
  return (rowCount ?? 0) > 0
}

export type SearchLog = {
  requestId: string
  credentialId: string | null
  channel: 'api' | 'playground'
  status: 'answered' | 'no_answer' | 'error'
  errorCode?: string | null
  queryRedacted: string | null
  answer: string | null
  retrieved: { chunkId: string; similarity: number | null; rrf: number }[]
  grounded: boolean | null
  model: string | null
  promptTokens: number | null
  completionTokens: number | null
  latencyMs: number
  /** The conversation this question belongs to (ADR-065) and its turn, 1 for a first question. */
  conversationId?: string | null
  turn?: number | null
  /** A follow-up's question as rewritten for the search, redacted like the question. */
  standaloneQueryRedacted?: string | null
  /** What the router read the message as, and the kind of reply (retrieval/intent.ts, retrieval/answer.ts). */
  intent?: string | null
  answerType?: string | null
}

export async function insertSearchLog(db: ProjectDb, l: SearchLog): Promise<void> {
  await db.query(
    `INSERT INTO rag_search_logs (project_id, request_id, credential_id, channel, status, error_code, query_redacted, answer, retrieved,
                                  grounded, model, prompt_tokens, completion_tokens, latency_ms, conversation_id, turn, standalone_query_redacted,
                                  intent, answer_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      db.ctx.projectId,
      l.requestId,
      l.credentialId,
      l.channel,
      l.status,
      l.errorCode ?? null,
      l.queryRedacted,
      l.answer,
      JSON.stringify(l.retrieved),
      l.grounded,
      l.model,
      l.promptTokens,
      l.completionTokens,
      l.latencyMs,
      l.conversationId ?? null,
      l.turn ?? null,
      l.standaloneQueryRedacted ?? null,
      l.intent ?? null,
      l.answerType ?? null,
    ],
  )
}

/** Whether this website logged the search `requestId` within the last `days` days (feedback may only rate those). */
export async function recentSearchExists(db: ProjectDb, requestId: string, days: number): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM rag_search_logs WHERE project_id = $1 AND request_id = $2 AND created_at > now() - make_interval(days => $3)`,
    [db.ctx.projectId, requestId, days],
  )
  return rows.length > 0
}

/** One rating per search; the last one wins. The comment must already be redacted. */
export async function upsertFeedback(db: ProjectDb, requestId: string, rating: 1 | -1, commentRedacted: string | null): Promise<void> {
  await db.query(
    `INSERT INTO rag_search_feedback (project_id, request_id, rating, comment_redacted) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, request_id) DO UPDATE SET rating = EXCLUDED.rating, comment_redacted = EXCLUDED.comment_redacted, updated_at = now()`,
    [db.ctx.projectId, requestId, rating, commentRedacted],
  )
}

/** Retention (section 11): deletes logs older than each client's retention period. Platform scope. */
export async function pruneSearchLogs(db: PlatformDb): Promise<number> {
  const r = await db.query(
    `DELETE FROM rag_search_logs l USING rag_websites c
     WHERE l.project_id = c.project_id AND l.created_at < now() - make_interval(days => c.log_retention_days)`,
  )
  return r.rowCount ?? 0
}

export async function deleteProjectSearchLogs(db: PlatformDb, projectId: string): Promise<number> {
  const r = await db.query(`DELETE FROM rag_search_logs WHERE project_id = $1`, [projectId])
  return r.rowCount ?? 0
}
