import { readFileSync } from 'node:fs'
import { z } from 'zod'

import { getOwnWebsite } from '../rag/db/repositories/websites'
import { getPool } from '../rag/db/pool'
import { withProjectTx } from '../rag/db/tx'
import { bestThreshold, hitRate } from '../rag/retrieval/calibration'
import { retrieveForQuery } from '../rag/retrieval/search'
import { createProjectContext } from '../rag/tenancy/context'

/**
 * Similarity-threshold calibration for one client. Runs retrieval only (query embeddings, no answer generation),
 * prints each question's best similarity, the retrieval hit rate, and the suggested threshold. Nothing is changed:
 * set the value with PATCH /api/admin/v1/clients/:projectId { "retrievalConfig": { "similarityThreshold": … } }.
 *
 *   npm run calibrate -- --project <projectId> --file questions.json
 *   questions.json: [{ "question": "...", "answerable": true, "expectedUrl": "https://..." }, ...]
 */

const questionsSchema = z
  .array(z.object({ question: z.string().min(1).max(500), answerable: z.boolean(), expectedUrl: z.string().url().optional() }).strict())
  .min(2)
  .max(500)

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`)
  const v = i >= 0 ? process.argv[i + 1] : undefined
  if (!v) throw new Error(`missing --${name}`)
  return v
}

async function main() {
  const projectId = z.uuid().parse(arg('project'))
  const questions = questionsSchema.parse(JSON.parse(readFileSync(arg('file'), 'utf8')))
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'calibrate' }, scopes: ['search:read'], meta: { requestId: 'calibrate', ip: null } })
  const client = await withProjectTx(ctx, (db) => getOwnWebsite(db))
  if (!client) throw new Error('client not found')

  const rows = []
  for (const q of questions) {
    const r = await retrieveForQuery(ctx, { ...client, retrievalConfig: { ...client.retrievalConfig, similarityThreshold: undefined } }, q.question)
    rows.push({ ...q, similarity: r.topSimilarity, urls: r.selected.map((c) => c.sourceUrl) })
    console.log(`${q.answerable ? 'answerable  ' : 'unanswerable'}  sim=${r.topSimilarity?.toFixed(3) ?? '—'}  ${q.question.slice(0, 70)}`)
  }
  const best = bestThreshold(rows)
  const hits = hitRate(rows.filter((r) => r.answerable))
  console.log('')
  console.log(`retrieval hit rate (expected URL among sources): ${hits === null ? 'n/a (no expectedUrl given)' : `${(hits * 100).toFixed(0)}%`}`)
  console.log(best ? `suggested similarityThreshold: ${best.threshold.toFixed(3)}  (precision ${best.precision.toFixed(2)}, recall ${best.recall.toFixed(2)}, F1 ${best.f1.toFixed(2)})` : 'need both answerable and unanswerable questions')
  await getPool().end()
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err)
  await getPool().end()
  process.exit(1)
})
