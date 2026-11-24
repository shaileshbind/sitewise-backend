/**
 * REFERENCE CODE FOR THE CLIENT'S PAYLOAD CMS. Not used by the platform at runtime; it is copied into a client's
 * Payload project (see docs/rag/CMS_CONNECTOR.md) and is tested here against the platform's verifier.
 *
 * It notifies the platform that a record changed. It sends only the collection, the record ID and the operation,
 * never content: the platform re-reads the record through its read-only API key and decides what to index.
 *
 * - Never blocks or fails a save: fire-and-forget with a 3 s timeout, errors swallowed.
 * - Runs after the change is committed (afterChange / afterDelete).
 * - If a notification is lost, the platform's periodic reconciliation repairs the drift.
 *
 * Usage in the client's collection config:
 *   import { ragWebhookHooks } from './ragWebhook'
 *   const rag = ragWebhookHooks({ url: process.env.RAG_WEBHOOK_URL!, secret: process.env.RAG_WEBHOOK_SECRET! })
 *   hooks: { afterChange: [rag.afterChange], afterDelete: [rag.afterDelete] }
 */

import { createHmac, randomBytes } from 'node:crypto'

type Operation = 'create' | 'update' | 'delete'
type HookArgs = { doc?: { id?: string | number }; id?: string | number; operation?: string; collection?: { slug: string } }

export function signRagWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`
}

export function buildRagWebhookRequest(secret: string, payload: { collection: string; id: string; operation: Operation }, now = Date.now()) {
  // A random nonce makes two genuine events in the same second distinct (the platform refuses repeated signatures).
  const body = JSON.stringify({ ...payload, nonce: randomBytes(12).toString('base64url') })
  const timestamp = Math.floor(now / 1000)
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-rag-timestamp': String(timestamp),
      'x-rag-signature': signRagWebhook(secret, timestamp, body),
    },
  }
}

export function ragWebhookHooks(options: { url: string; secret: string; timeoutMs?: number }) {
  const notify = (collection: string | undefined, id: string | number | undefined, operation: Operation) => {
    if (!collection || id === undefined || !options.url || !options.secret) return
    const req = buildRagWebhookRequest(options.secret, { collection, id: String(id), operation })
    // Not awaited: the save completes whether or not the platform is reachable.
    void fetch(options.url, { method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(options.timeoutMs ?? 3000) }).catch(() => {})
  }
  return {
    afterChange: ({ doc, operation, collection }: HookArgs) => {
      notify(collection?.slug, doc?.id, operation === 'create' ? 'create' : 'update')
      return doc
    },
    afterDelete: ({ doc, id, collection }: HookArgs) => {
      notify(collection?.slug, doc?.id ?? id, 'delete')
      return doc
    },
  }
}
