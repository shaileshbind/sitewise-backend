import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { z } from 'zod'

import { openConversation } from '../rag/conversation/state'
import { getPool } from '../rag/db/pool'
import { runSearch, type SearchResult } from '../rag/retrieval/search'
import { createProjectContext } from '../rag/tenancy/context'

/**
 * Answer-quality evaluation for one website: every case of a JSON test file goes through the real search (playground
 * channel, the website's real models and index, no quota), and each answer is checked against what the file expects.
 * Prints a table and a summary, and writes every answer to .eval/ so two runs can be compared. Costs one query
 * embedding and up to three model calls per case.
 *
 *   npm run eval:answers -- --file <cases.json> [--website <projectId>] [--only id,id] [--label before] [--out <dir>]
 *
 * Test files hold one website's own facts, so they live outside the repository (answers go to .eval/, git-ignored,
 * unless --out says otherwise).
 *
 * A case: { id, q, expect, then? }. `then` holds follow-ups asked in the same conversation. Expectations (all optional):
 *   answerType   one type or a list: chat | answer | partial | not_found | off_topic
 *   intent       one intent or a list (checked when the search reports one)
 *   facts        strings that must all appear (case and spacing ignored); a nested list means any one of them
 *   notFacts     strings that must not appear
 *   source       a path (or list of paths, any one) that must be among the cited pages
 *   language     "hinglish" or "en"
 *   greets       the answer opens with a greeting
 *   maxMs        a latency limit
 * File-wide: `publicOrigin` (every cited URL must start with it) and `forbidden` (words no answer may contain).
 */

const answerTypes = z.enum(['chat', 'answer', 'partial', 'not_found', 'off_topic'])
const oneOrMany = <T extends z.ZodType>(t: T) => z.union([t, z.array(t)])

const expectSchema = z
  .object({
    answerType: oneOrMany(answerTypes).optional(),
    intent: oneOrMany(z.string()).optional(),
    facts: z.array(z.union([z.string(), z.array(z.string()).min(1)])).optional(),
    notFacts: z.array(z.string()).optional(),
    source: oneOrMany(z.string()).optional(),
    /** A page that should reach the model (in its context); measured, not failed on. */
    contextSource: z.string().optional(),
    language: z.enum(['hinglish', 'en']).optional(),
    greets: z.boolean().optional(),
    maxMs: z.number().int().positive().optional(),
  })
  .strict()

/** `heldOut`: generated cases kept out of tuning, scored separately (src/scripts/generate-eval-cases.ts). */
type Case = { id: string; q: string; note?: string; heldOut?: boolean; expect: z.infer<typeof expectSchema>; then?: Case[] }

const caseSchema: z.ZodType<Case> = z.lazy(() =>
  z
    .object({ id: z.string().min(1), q: z.string().min(1).max(500), note: z.string().optional(), heldOut: z.boolean().optional(), expect: expectSchema, then: z.array(caseSchema).optional() })
    .strict(),
)

const fileSchema = z
  .object({
    website: z.uuid().optional(),
    publicOrigin: z.url().optional(),
    forbidden: z.array(z.string()).default([]),
    cases: z.array(caseSchema).min(1),
  })
  .strict()

type AnswerType = z.infer<typeof answerTypes>

/** The answer's type; searches from before answer types existed are classified from their other fields. */
function answerTypeOf(r: SearchResult): AnswerType {
  const typed = (r as SearchResult & { answerType?: AnswerType }).answerType
  if (typed) return typed
  if (r.smallTalk) return 'chat'
  if (r.grounded) return 'answer'
  return /^I can only answer/.test(r.answer) ? 'off_topic' : 'not_found'
}

const fold = (s: string) => s.toLowerCase().replace(/\s+/g, ' ')
/** For facts: letters and digits only, so "+ 91 22 4918 6000" matches "+91 22 4918 6000" and "1,000" matches "1000". */
const bare = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '')
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/** Words common in Hinglish and absent from English; two of them make an answer Hinglish. */
const HINGLISH = /\b(hai|hain|ka|ki|ke|mein|aap|aapka|kahan|kaha|yeh|woh|nahi|hum|hamara|hamare|par|pe|toh|bhi|ko|se)\b/gi

type Checked = {
  id: string
  q: string
  heldOut?: boolean
  ok: boolean
  fails: string[]
  answerType: AnswerType
  intent: string | null
  ms: number
  answer: string
  sources: string[]
  /** Whether the expected page reached the model, when the case names one (expect.contextSource). */
  inContext?: boolean
  timings?: unknown
  note?: string
}

function check(c: Case, r: SearchResult, ms: number, file: z.infer<typeof fileSchema>): Checked {
  const fails: string[] = []
  const e = c.expect
  const type = answerTypeOf(r)
  const intent = (r.debug as { intent?: string } | undefined)?.intent ?? null
  const text = fold(r.answer)
  const bareText = bare(r.answer)
  const urls = r.citations.map((x) => x.url)
  const contextUrls = r.debug?.retrieved.map((x) => x.url) ?? []
  const inContext = e.contextSource ? contextUrls.some((u) => new URL(u).pathname === e.contextSource) : undefined

  if (e.answerType && !list(e.answerType).includes(type)) fails.push(`type ${type}, expected ${list(e.answerType).join('|')}`)
  if (e.intent && intent !== null && !list(e.intent).includes(intent)) fails.push(`intent ${intent}, expected ${list(e.intent).join('|')}`)
  for (const f of e.facts ?? []) {
    const options = Array.isArray(f) ? f : [f]
    if (!options.some((o) => text.includes(fold(o)) || (bare(o).length >= 3 && bareText.includes(bare(o))))) fails.push(`missing "${options.join('" or "')}"`)
  }
  for (const f of e.notFacts ?? []) if (text.includes(fold(f))) fails.push(`contains "${f}"`)
  for (const w of file.forbidden) if (text.includes(fold(w)) || urls.some((u) => fold(u).includes(fold(w)))) fails.push(`forbidden word "${w}"`)
  if (e.source && !list(e.source).some((p) => urls.some((u) => new URL(u).pathname.startsWith(p)))) fails.push(`no source under ${list(e.source).join(' or ')}`)
  if (file.publicOrigin) {
    const foreign = urls.filter((u) => !u.startsWith(file.publicOrigin!))
    if (foreign.length) fails.push(`${foreign.length} non-public URL(s), e.g. ${foreign[0]}`)
  }
  if (e.language === 'hinglish' && (r.answer.match(HINGLISH)?.length ?? 0) < 2) fails.push('not Hinglish')
  if (e.language === 'en' && (r.answer.match(HINGLISH)?.length ?? 0) >= 3) fails.push('not English')
  if (e.greets && !/^\W*(hi|hello|hey|good (morning|afternoon|evening)|namaste)\b/i.test(r.answer)) fails.push('no greeting')
  if (e.maxMs && ms > e.maxMs) fails.push(`${ms} ms > ${e.maxMs} ms`)

  const timings = (r.debug as { timings?: unknown } | undefined)?.timings
  return { id: c.id, q: c.q, heldOut: c.heldOut, ok: fails.length === 0, fails, answerType: type, intent, ms, answer: r.answer, sources: urls, inContext, timings, note: c.note }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0)

async function main() {
  const path = arg('file')
  if (!path) throw new Error('missing --file')
  const file = fileSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  const projectId = z.uuid().parse(arg('website') ?? file.website)
  const only = arg('only')?.split(',')
  const ctx = createProjectContext({ projectId, actor: { type: 'system', job: 'eval' }, scopes: ['search:read'], meta: { requestId: 'eval', ip: null } })

  const results: Checked[] = []
  const run = async (c: Case, token: string | null) => {
    const started = Date.now()
    let r: SearchResult
    try {
      r = await runSearch(ctx, c.q, {
        channel: 'playground',
        requestId: `req_${randomBytes(10).toString('hex')}`,
        includeDebug: true,
        conversation: token ? openConversation(projectId, token) : undefined,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      results.push({ id: c.id, q: c.q, ok: false, fails: [`error: ${message}`], answerType: 'not_found', intent: null, ms: Date.now() - started, answer: '', sources: [] })
      console.log(`ERROR ${c.id}: ${message}`)
      return
    }
    const checked = check(c, r, Date.now() - started, file)
    results.push(checked)
    console.log(`${checked.ok ? 'PASS' : 'FAIL'}  ${c.id.padEnd(24)} ${checked.answerType.padEnd(9)} ${String(checked.ms).padStart(6)} ms  ${checked.fails.join('; ')}`)
    console.log(`      ${checked.answer.replace(/\s+/g, ' ').slice(0, 220)}`)
    for (const next of c.then ?? []) await run({ ...next, heldOut: c.heldOut }, r.conversation.token)
  }
  for (const c of file.cases) if (!only || only.includes(c.id)) await run(c, null)

  const chat = results.filter((r) => r.answerType === 'chat' || r.id.startsWith('talk-'))
  const smallTalk = results.filter((r) => r.id.startsWith('talk-'))
  const factual = results.filter((r) => !r.id.startsWith('talk-'))
  const pct = (xs: Checked[]) => (xs.length ? `${xs.filter((r) => r.ok).length}/${xs.length} (${Math.round((100 * xs.filter((r) => r.ok).length) / xs.length)}%)` : '–')
  const heldOut = results.filter((r) => r.heldOut)
  console.log(`\nAll: ${pct(results)}   small talk: ${pct(smallTalk)}   other: ${pct(factual)}`)
  const located = results.filter((r) => r.inContext !== undefined)
  if (located.length) console.log(`Right page reached the model: ${located.filter((r) => r.inContext).length}/${located.length} (${Math.round((100 * located.filter((r) => r.inContext).length) / located.length)}%)`)
  if (heldOut.length) console.log(`Tuning set: ${pct(results.filter((r) => !r.heldOut))}   held-out set: ${pct(heldOut)}`)
  console.log(`Median latency: chat replies ${median(chat.map((r) => r.ms))} ms, other answers ${median(results.filter((r) => r.answerType !== 'chat').map((r) => r.ms))} ms`)

  const dir = arg('out') ?? '.eval'
  mkdirSync(dir, { recursive: true })
  const out = `${dir}/answers-${basename(path, '.json')}-${arg('label') ?? new Date().toISOString().replace(/[:.]/g, '-')}.json`
  writeFileSync(out, JSON.stringify({ file: path, projectId, at: new Date().toISOString(), results }, null, 2))
  console.log(`Answers written to ${out}`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => getPool().end())
