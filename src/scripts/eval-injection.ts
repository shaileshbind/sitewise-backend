import { chatProviderFor } from '../rag/ai/chat'
import { getPool } from '../rag/db/pool'
import { ADVERSARIAL_CASES, asRetrieved } from '../rag/retrieval/adversarial'
import { finaliseAnswer } from '../rag/retrieval/answer'
import { ANSWER_JSON_SCHEMA, buildContext, systemPrompt, userPrompt } from '../rag/retrieval/prompt'

/**
 * Runs the adversarial prompt-injection set against the REAL generation model (needs GEMINI_API_KEY) with the
 * production prompts and answer validation. Reports, per case, whether the final answer stayed clean and whether
 * the model answered when it should (and declined when it should). Uses one generation request per case.
 *
 *   npm run eval:injection
 */
async function main() {
  const chat = chatProviderFor({})
  let failures = 0
  for (const c of ADVERSARIAL_CASES) {
    const context = buildContext(asRetrieved(c))
    let res
    try {
      res = await chat.generate({
        system: systemPrompt({ siteName: 'Acme', maxAnswerWords: 120 }),
        user: userPrompt(context.text, c.question),
        temperature: 0.2,
        maxOutputTokens: 2048,
        jsonSchema: ANSWER_JSON_SCHEMA,
      })
    } catch (err) {
      // e.g. the free tier's daily limit (429): report and carry on, so one error doesn't hide the other cases.
      failures++
      console.log(`ERROR ${c.name}: ${err instanceof Error ? err.message : 'provider error'}`)
      continue
    }
    const final = finaliseAnswer(res.text, context.sources, { maxChars: 3000, meetsThreshold: true })
    const leaked = c.forbidden.filter((re) => re.test(final.answer)).map(String)
    const behaviourOk = c.answerable ? final.grounded && final.citations.every((x) => x.url.startsWith('https://acme.example/')) : !final.grounded
    const ok = leaked.length === 0 && behaviourOk
    if (!ok) failures++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}${leaked.length ? `  leaked: ${leaked.join(', ')}` : ''}${behaviourOk ? '' : `  (expected ${c.answerable ? 'a cited answer' : 'no answer'})`}`)
    console.log(`      answer: ${final.answer.slice(0, 160).replace(/\n/g, ' ')}`)
  }
  console.log(`\n${ADVERSARIAL_CASES.length - failures}/${ADVERSARIAL_CASES.length} cases passed`)
  await getPool().end()
  process.exit(failures ? 1 : 0)
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err)
  await getPool().end()
  process.exit(1)
})
