/**
 * Reading page Markdown back for chunking. Only our own output (render.ts) and v1's structured text need to be
 * understood, so this is a small block splitter, not a general Markdown parser.
 */

const FENCE = /^(`{3,}|~{3,})/

/** Splits page Markdown into blocks at blank lines, keeping fenced code blocks whole even when they contain blank lines. */
export function splitBlocks(md: string): string[] {
  const blocks: string[] = []
  let cur: string[] = []
  let fence: string | null = null
  const flush = () => {
    const b = cur.join('\n').trim()
    if (b) blocks.push(b)
    cur = []
  }
  for (const line of md.split('\n')) {
    if (fence) {
      cur.push(line)
      if (line.trim().startsWith(fence) && line.trim().replace(/[`~]/g, '') === '') {
        fence = null
        flush()
      }
      continue
    }
    const m = FENCE.exec(line.trim())
    if (m) {
      flush()
      fence = m[1]!
      cur.push(line)
      continue
    }
    if (line.trim() === '') flush()
    else cur.push(line)
  }
  flush()
  return blocks
}

const LINK = /\[((?:\\.|[^\\\]])*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g
// Our escapes, except `\|` (kept so table cells stay intact).
const ESCAPE = /\\([\\[\]#>\-+*`.~_)])/g

/**
 * What the embedder and the answer model see of a block: link targets removed (`[text](url)` → `text`) and escapes
 * undone. URLs therefore never enter prompts; answers are sanitised separately.
 */
export function plainText(block: string): string {
  if (FENCE.test(block)) return block
  return block.replace(LINK, '$1').replace(ESCAPE, '$1')
}
