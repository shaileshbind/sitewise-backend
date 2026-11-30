/**
 * Structured JSON logs, one line per event, with secrets redacted by key name before anything is written. Values
 * that look like platform credentials are masked wherever they appear.
 */

type Level = 'debug' | 'info' | 'warn' | 'error'
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const minLevel = LEVELS[(process.env.LOG_LEVEL as Level) in LEVELS ? (process.env.LOG_LEVEL as Level) : 'info']

const SECRET_KEY = /secret|token|password|passwd|authorization|cookie|api[-_]?key|credential_hash|^hash$|pepper|encryption|private/i
const TOKEN_IN_TEXT = /rag_(sk|pk)_([a-z2-7]{12})_[A-Za-z0-9_-]{43}/g
// Access tokens (ADR-047): payload and signature both go; the prefix stays so the kind is visible.
const ACCESS_TOKEN_IN_TEXT = /rag_at_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]'
  if (typeof value === 'string') return value.replace(TOKEN_IN_TEXT, 'rag_$1_$2_[redacted]').replace(ACCESS_TOKEN_IN_TEXT, 'rag_at_[redacted]')
  if (Buffer.isBuffer(value)) return '[bytes]'
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1)
    return out
  }
  return value
}

function write(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (LEVELS[level] < minLevel) return
  const line = JSON.stringify({ level, time: new Date().toISOString(), msg, ...(redact(fields ?? {}) as Record<string, unknown>) })
  if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`)
  else process.stdout.write(`${line}\n`)
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => write('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => write('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => write('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => write('error', msg, fields),
}
