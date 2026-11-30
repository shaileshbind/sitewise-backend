/**
 * Background job contracts. Payloads carry IDs only, never content or authorization: handlers re-load the client
 * and check it is active before doing any work (section 9).
 */

export type JobPayloads = {
  'crawl.plan': { projectId: string; crawlJobId: string }
  'crawl.page': { projectId: string; crawlJobId: string; urlId: string }
  'cms.sync-record': { projectId: string; sourceId: string; collection: string; recordId: string }
  'cms.sync-page': { projectId: string; runId: string; collection: string; page: number; attempt: number }
  'doc.index': { projectId: string; documentId: string }
  'embed.reembed': { projectId: string; spaceId: number }
  'domain.verify': { projectId: string; verificationId: string }
  /** One URL from a site webhook. The URL is re-checked against the website's own scope before anything is fetched. */
  /** `requestedAt`: the outbox row's request time when it was claimed; the row is cleared on completion only if it wasn't re-requested since. */
  'page.refresh': { projectId: string; url: string; event: 'page.created' | 'page.updated' | 'page.deleted'; attempt?: number; requestedAt?: string }
}

export type JobName = keyof JobPayloads

export type SendOptions = {
  /** Deduplicates: a job with the same key that is still queued or running makes this send a no-op. */
  singletonKey: string
  startAfterSeconds?: number
  /** Fairness group (the project): limits how many of one client's jobs run at once across all workers. */
  groupId?: string
}

export interface JobQueue {
  send<N extends JobName>(name: N, data: JobPayloads[N], opts: SendOptions): Promise<void>
  sendMany<N extends JobName>(name: N, jobs: { data: JobPayloads[N]; opts: SendOptions }[]): Promise<void>
}

/** Exponential backoff with full jitter, in seconds. */
export function backoffSeconds(attempt: number, baseSeconds = 5, maxSeconds = 600): number {
  const cap = Math.min(maxSeconds, baseSeconds * 2 ** Math.max(0, attempt - 1))
  return Math.max(1, Math.round(Math.random() * cap))
}
