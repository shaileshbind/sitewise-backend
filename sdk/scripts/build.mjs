// Builds the SDK and the widget, then publishes them where the backend serves them (PLAN_V2 §12):
//   public/widget/<version>/   immutable (sites may pin it with the SRI hash in manifest.json)
//   public/widget/v<major>/    the alias to the newest <major>.x
// Bump "version" in package.json for every change to what ships: a published version must never change.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const dist = path.join(root, 'dist')
rmSync(dist, { recursive: true, force: true })

const common = { bundle: true, legalComments: 'none', logLevel: 'warning', absWorkingDir: root }
await build({ ...common, entryPoints: ['src/browser.ts'], outfile: 'dist/browser.js', format: 'esm', platform: 'browser', target: 'es2020' })
await build({ ...common, entryPoints: ['src/server.ts'], outfile: 'dist/server.js', format: 'esm', platform: 'node', target: 'node18' })
await build({
  ...common,
  entryPoints: ['src/widget/index.ts'],
  outfile: 'dist/ai-search.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2019',
  minify: true,
  define: { __VERSION__: JSON.stringify(version) },
  banner: { js: `/*! ai-search widget ${version} */` },
})
execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', root], { stdio: 'inherit' })

const publicDir = path.join(root, '..', 'public', 'widget')
const files = [
  ['dist/ai-search.js', 'ai-search.js'],
  ['dist/browser.js', 'sdk/browser.js'],
  ['dist/server.js', 'sdk/server.js'],
  ['dist/types/browser.d.ts', 'sdk/browser.d.ts'],
  ['dist/types/server.d.ts', 'sdk/server.d.ts'],
  ['dist/types/types.d.ts', 'sdk/types.d.ts'],
  ['dist/types/sse.d.ts', 'sdk/sse.d.ts'],
]
// A published version is immutable: sites may pin its SRI hash. Rebuilding it from the same source is fine (CI does,
// and compares); anything else needs a version bump.
const published = path.join(publicDir, version, 'ai-search.js')
if (existsSync(published) && !readFileSync(published).equals(readFileSync(path.join(root, 'dist/ai-search.js')))) {
  console.error(`widget ${version} is already published with different contents: bump "version" in sdk/package.json`)
  process.exit(1)
}
for (const dir of [version, `v${version.split('.')[0]}`]) {
  rmSync(path.join(publicDir, dir), { recursive: true, force: true })
  for (const [from, to] of files) {
    mkdirSync(path.dirname(path.join(publicDir, dir, to)), { recursive: true })
    copyFileSync(path.join(root, from), path.join(publicDir, dir, to))
  }
}
const integrity = `sha384-${createHash('sha384').update(readFileSync(path.join(root, 'dist/ai-search.js'))).digest('base64')}`
writeFileSync(path.join(publicDir, 'manifest.json'), `${JSON.stringify({ version, file: 'ai-search.js', integrity }, null, 2)}\n`)
console.log(`widget ${version} built: ${integrity}`)
