import { writeFileSync } from 'node:fs'
import { z } from 'zod'

import { getPool } from '../rag/db/pool'
import { withProjectTx } from '../rag/db/tx'
import { createProjectContext } from '../rag/tenancy/context'

/**
 * Coverage of one website's index, for after a crawl: every page with its status, kind, text size and searchable
 * passages, pages with too little text to answer from (a sign of content the extractor couldn't read, such as text
 * drawn by scripts), pages with no passages, and the addresses the latest crawl couldn't index (gone, skipped,
 * blocked, failed), sitemap entries first. Read only.
 *
 *   npm run crawl:coverage -- --website <projectId> [--out report.json]
 */

const LITTLE_TEXT_CHARS = 300

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const projectId = z.uuid().parse(arg('website'))
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'coverage' }, scopes: [], meta: { requestId: 'coverage', ip: null } })
  const { pages, missed, job } = await withProjectTx(ctx, async (db) => {
    const pages = await db.query<{ url: string; status: string; type: string | null; chars: number; chunks: number; fetched: Date | null }>(
      `SELECT d.normalized_url AS url, d.status, d.metadata->>'pageType' AS type, length(d.body) AS chars, d.last_fetched_at AS fetched,
              (SELECT count(*)::int FROM rag_document_chunks c WHERE c.project_id = d.project_id AND c.document_id = d.id AND c.generation = d.live_generation) AS chunks
       FROM rag_documents d WHERE d.project_id = $1 AND d.source_type = 'website' ORDER BY d.normalized_url`,
      [db.ctx.projectId],
    )
    const job = (
      await db.query<{ id: string; kind: string; state: string; finished_at: Date | null }>(
        `SELECT id::text, kind, state, finished_at FROM rag_crawl_jobs WHERE project_id = $1 ORDER BY id DESC LIMIT 1`,
        [db.ctx.projectId],
      )
    ).rows[0]
    const missed = job
      ? await db.query<{ url: string; status: string; http_status: number | null; error: string | null; from_sitemap: boolean }>(
          `SELECT url, status, http_status, error, discovered_from = 'sitemap' AS from_sitemap FROM rag_crawl_urls
           WHERE project_id = $1 AND crawl_job_id = $2 AND status NOT IN ('done', 'unchanged', 'pending', 'fetching')
           ORDER BY discovered_from = 'sitemap' DESC, url`,
          [db.ctx.projectId, job.id],
        )
      : null
    return { pages: pages.rows, missed: missed?.rows ?? [], job }
  })

  const live = pages.filter((p) => p.status === 'indexed' || p.status === 'pending')
  const little = live.filter((p) => p.chars < LITTLE_TEXT_CHARS)
  const empty = live.filter((p) => p.chunks === 0)
  const byType: Record<string, number> = {}
  for (const p of live) byType[p.type ?? 'unknown'] = (byType[p.type ?? 'unknown'] ?? 0) + 1

  for (const p of pages) {
    const flags = [p.chars < LITTLE_TEXT_CHARS ? 'LITTLE TEXT' : '', p.chunks === 0 && p.status !== 'tombstoned' ? 'NO PASSAGES' : ''].filter(Boolean).join(' ')
    console.log(`${p.status.padEnd(10)} ${(p.type ?? '-').padEnd(10)} ${String(p.chars).padStart(6)} chars ${String(p.chunks).padStart(3)} passages  ${p.url}${flags ? `   ← ${flags}` : ''}`)
  }
  console.log(`\nPages: ${live.length} searchable (${Object.entries(byType).map(([t, n]) => `${t} ${n}`).join(', ')}), ${pages.length - live.length} removed or superseded`)
  console.log(`Little text (< ${LITTLE_TEXT_CHARS} chars): ${little.length}   no passages: ${empty.length}`)
  if (job) {
    console.log(`\nLatest crawl #${job.id} (${job.kind}, ${job.state}${job.finished_at ? `, ${job.finished_at.toISOString()}` : ''}): ${missed.length} address(es) not indexed`)
    for (const m of missed) console.log(`  ${m.from_sitemap ? '[sitemap] ' : ''}${m.status}${m.http_status ? ` ${m.http_status}` : ''}${m.error ? ` (${m.error})` : ''}  ${m.url}`)
  }
  const out = arg('out')
  if (out) {
    writeFileSync(out, JSON.stringify({ projectId, at: new Date().toISOString(), pages, littleText: little.map((p) => p.url), noPassages: empty.map((p) => p.url), crawl: job ?? null, notIndexed: missed }, null, 2))
    console.log(`\nReport written to ${out}`)
  }
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => getPool().end())
