import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

import { z } from 'zod'

import { getCoreEnv } from '../config/env'
import { ApiError } from '../http/errors'

/**
 * Conversation state for follow-up questions (PLAN_V2 Phase 10, ADR-065). The server keeps nothing between turns:
 * each answer comes with a sealed token holding the last few turns, and the next question sends it back.
 *
 * - AES-256-GCM with a key derived from RAG_MASTER_SECRET; the website's ID is the associated data, so a token only
 *   opens on the website that issued it. Callers can neither read nor change it.
 * - It expires 30 minutes after the last answer, and 24 hours after the first, whatever happens in between.
 * - Only the last three turns are kept, answers shortened, so the token stays a few kilobytes.
 * - The visitor holds their own conversation; replaying it only continues it. Nothing here is stored server-side, so
 *   a website's "store answers" setting still decides whether answers are kept.
 */

export const CONVERSATION_IDLE_SECONDS = 30 * 60
export const CONVERSATION_MAX_AGE_SECONDS = 24 * 60 * 60
export const HISTORY_TURNS = 3
export const HISTORY_ANSWER_CHARS = 1_200
export const MAX_CONVERSATION_TOKEN_CHARS = 8_192

const PREFIX = 'cv1.'
const IV_BYTES = 12
const TAG_BYTES = 16
const TOKEN_RE = /^cv1\.[A-Za-z0-9_-]+$/

/**
 * One earlier turn: the question, the answer as plain text, the standalone question used to search (if rewritten),
 * and the pages the answer cited (their IDs within this website, at most three), which a follow-up searches first.
 */
export type Turn = { q: string; a: string; s?: string; p?: string[] }

export const MAX_TURN_PAGES = 3

export type Conversation = {
  id: string
  /** Turns answered so far (0 for a new conversation). */
  turn: number
  /** Unix seconds of the first question. */
  startedAt: number
  history: Turn[]
}

/** What a caller gets back with an answer: the token to send with the next question. */
export type ConversationRef = { id: string; turn: number; token: string }

const payload = z
  .object({
    v: z.literal(1),
    id: z.uuid(),
    n: z.number().int().min(1),
    st: z.number().int(),
    exp: z.number().int(),
    h: z
      .array(
        z
          .object({ q: z.string().max(500), a: z.string().max(HISTORY_ANSWER_CHARS), s: z.string().max(500).optional(), p: z.array(z.string().regex(/^\d{1,19}$/)).max(MAX_TURN_PAGES).optional() })
          .strict(),
      )
      .max(HISTORY_TURNS),
  })
  .strict()

const nowSeconds = () => Math.floor(Date.now() / 1000)

let derived: { secret: string; key: Buffer } | null = null
function key(): Buffer {
  const secret = getCoreEnv().RAG_MASTER_SECRET
  if (derived?.secret !== secret) derived = { secret, key: Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64'), 'rag-ai-search', 'rag-conversation-v1', 32)) }
  return derived.key
}

const aad = (projectId: string) => Buffer.from(`conversation|v1|${projectId}`, 'utf8')

const expired = () => new ApiError('conversation_expired', 'This conversation has expired. Ask the question again to start a new one.')

export function newConversation(now = nowSeconds()): Conversation {
  return { id: randomUUID(), turn: 0, startedAt: now, history: [] }
}

/** Plain, single-line answer text for the history: no [cN] markers (they point at the earlier turn's sources). */
export function historyAnswer(answer: string): string {
  return answer
    .replace(/\s*\[c\d{1,3}\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HISTORY_ANSWER_CHARS)
}

/** The conversation after one more answered turn; only the last HISTORY_TURNS are kept. */
export function withTurn(c: Conversation, t: Turn): Conversation {
  const pages = t.p?.filter((id) => /^\d{1,19}$/.test(id)).slice(0, MAX_TURN_PAGES)
  const turn: Turn = { q: t.q.slice(0, 500), a: historyAnswer(t.a), ...(t.s ? { s: t.s.slice(0, 500) } : {}), ...(pages?.length ? { p: pages } : {}) }
  return { ...c, turn: c.turn + 1, history: [...c.history, turn].slice(-HISTORY_TURNS) }
}

export function sealConversation(projectId: string, c: Conversation, now = nowSeconds()): string {
  const body: z.infer<typeof payload> = { v: 1, id: c.id, n: c.turn, st: c.startedAt, exp: now + CONVERSATION_IDLE_SECONDS, h: c.history }
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key(), iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(aad(projectId))
  const sealed = Buffer.concat([cipher.update(deflateRawSync(Buffer.from(JSON.stringify(body), 'utf8'))), cipher.final()])
  return PREFIX + Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString('base64url')
}

/**
 * Opens a token from a request. Not a token at all: invalid_request. A token that doesn't open here (another
 * website's, altered, from before a master-secret change) or has expired: conversation_expired, so the caller starts
 * a new conversation.
 */
export function openConversation(projectId: string, token: string, now = nowSeconds()): Conversation {
  if (token.length > MAX_CONVERSATION_TOKEN_CHARS || !TOKEN_RE.test(token)) throw new ApiError('invalid_request', 'conversation must be the token from an earlier answer')
  const raw = Buffer.from(token.slice(PREFIX.length), 'base64url')
  if (raw.length < IV_BYTES + TAG_BYTES + 1) throw expired()
  let parsed: z.infer<typeof payload>
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
    decipher.setAAD(aad(projectId))
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES))
    const plain = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()])
    parsed = payload.parse(JSON.parse(inflateRawSync(plain, { maxOutputLength: 64 * 1024 }).toString('utf8')))
  } catch {
    throw expired()
  }
  if (parsed.exp < now || parsed.st + CONVERSATION_MAX_AGE_SECONDS < now) throw expired()
  return { id: parsed.id, turn: parsed.n, startedAt: parsed.st, history: parsed.h }
}
