import http from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A stand-in for a client's Payload REST API, modelled on Payload's drafts behaviour: the main record holds the
 * last PUBLISHED version; saving a draft only changes the separate draft copy (versions); a never-published record
 * exists with `_status: 'draft'`. `?draft=true` would return draft data, and is logged so tests can assert the
 * platform never asks for it.
 */

export type FakeRecord = { id: string; published: Record<string, unknown> | null; draft: Record<string, unknown> | null }

export type FakePayload = {
  port: number
  base: string
  apiKey: string
  collections: Record<string, Map<string, FakeRecord>>
  requests: { path: string; query: string; authorized: boolean; draftParam: boolean }[]
  failLists: boolean
  publish: (collection: string, id: string, data: Record<string, unknown>) => void
  saveDraft: (collection: string, id: string, data: Record<string, unknown>) => void
  unpublish: (collection: string, id: string) => void
  remove: (collection: string, id: string) => void
  close: () => Promise<void>
}

export async function startFakePayload(host: string, apiKey = 'read-only-key-123'): Promise<FakePayload> {
  const collections: FakePayload['collections'] = {}
  const requests: FakePayload['requests'] = []
  const state = { failLists: false }

  const mainDoc = (r: FakeRecord) =>
    r.published ? { id: r.id, ...r.published, _status: 'published' } : r.draft ? { id: r.id, ...r.draft, _status: 'draft' } : null

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const authorized = req.headers.authorization === `users API-Key ${apiKey}`
    const draftParam = url.searchParams.get('draft') === 'true'
    requests.push({ path: url.pathname, query: url.search, authorized, draftParam })
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (!authorized) return send(403, { errors: [{ message: 'You are not allowed to perform this action.' }] })

    const m = /^\/api\/([a-z0-9_-]+)(?:\/([^/]+))?$/.exec(url.pathname)
    const coll = m ? collections[m[1]!] : undefined
    if (!m || !coll) return send(404, { errors: [{ message: 'Not Found' }] })

    if (m[2]) {
      const r = coll.get(decodeURIComponent(m[2]))
      const doc = r && (draftParam ? (r.draft ? { id: r.id, ...r.draft, _status: 'draft' } : mainDoc(r)) : mainDoc(r))
      return doc ? send(200, doc) : send(404, { errors: [{ message: 'The requested resource was not found.' }] })
    }

    if (state.failLists) return send(500, { errors: [{ message: 'Something went wrong.' }] })
    const onlyPublished = url.searchParams.get('where[_status][equals]') === 'published'
    const limit = Number(url.searchParams.get('limit') ?? 10)
    const page = Number(url.searchParams.get('page') ?? 1)
    const all = [...coll.values()]
      .map(mainDoc)
      .filter((d): d is NonNullable<ReturnType<typeof mainDoc>> => !!d && (!onlyPublished || d._status === 'published'))
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
    const docs = all.slice((page - 1) * limit, page * limit)
    send(200, { docs, totalDocs: all.length, totalPages: Math.ceil(all.length / limit), page, hasNextPage: page * limit < all.length })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port

  const get = (c: string) => (collections[c] ??= new Map())
  const api: FakePayload = {
    port,
    base: `http://${host}:${port}`,
    apiKey,
    collections,
    requests,
    get failLists() {
      return state.failLists
    },
    set failLists(v: boolean) {
      state.failLists = v
    },
    publish: (c, id, data) => {
      get(c).set(id, { id, published: data, draft: null })
    },
    saveDraft: (c, id, data) => {
      const r = get(c).get(id) ?? { id, published: null, draft: null }
      get(c).set(id, { ...r, draft: data })
    },
    unpublish: (c, id) => {
      const r = get(c).get(id)
      if (r) get(c).set(id, { id, published: null, draft: r.draft ?? r.published })
    },
    remove: (c, id) => {
      get(c).delete(id)
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    },
  }
  return api
}
