// Bundle checks for CI (PLAN_V2 §12, §21): the widget stays under 25 KB gzipped, and nothing that runs in a browser
// contains a secret, a server-only module or an environment read.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BUDGET = 25 * 1024
let failed = false

const widget = readFileSync(path.join(root, 'dist/ai-search.js'))
const gz = gzipSync(widget, { level: 9 }).length
console.log(`ai-search.js: ${widget.length} bytes, ${gz} bytes gzipped (budget ${BUDGET})`)
if (gz > BUDGET) {
  console.error('widget is over its size budget')
  failed = true
}

const FORBIDDEN = [
  [/rag_sk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}/, 'a secret API key'],
  [/rag_pk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}/, 'an API key'],
  [/rag_at_[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{43}/, 'an access token'],
  [/whsec_[A-Za-z0-9_-]{20,}/, 'a webhook secret'],
  [/AKIA[0-9A-Z]{16}/, 'an AWS key'],
  [/process\.env/, 'an environment read'],
  [/node:crypto|require\(["']crypto["']\)/, 'a Node-only module'],
  [/localStorage|sessionStorage|document\.cookie/, 'browser storage or cookies'],
]
for (const file of ['dist/ai-search.js', 'dist/browser.js']) {
  const text = readFileSync(path.join(root, file), 'utf8')
  for (const [re, what] of FORBIDDEN) {
    if (re.test(text)) {
      console.error(`${file} contains ${what}`)
      failed = true
    }
  }
}
if (failed) process.exit(1)
console.log('bundle checks passed')
