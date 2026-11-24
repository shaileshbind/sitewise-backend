import { z } from 'zod'

import type { IpVerdict } from '../net/ipPolicy'
import { createSafeFetcher, JSON_TYPES } from '../net/safeFetch'
import type { Resolver } from '../net/websiteUrl'
import type { CmsCollectionConfig } from './config'

/**
 * Read-only client for a client's own Payload REST API (Payload 2.x and 3.x share these endpoints).
 *
 * Publication rule: list requests filter `where[_status][equals]=published` and never pass `draft=true`, so Payload
 * returns the published version of each record, never a newer draft. Single reads check `_status` again. The API
 * key belongs to a read-only user, so the client's own access control applies on top.
 *
 * All requests go through safeFetch, limited to the exact origin of the configured base URL; the key is sent only
 * to that origin.
 */

export type NetDeps = {
  resolver?: Resolver
  checkAddress?: (ip: string) => IpVerdict
  allowedPorts?: readonly number[]
}

export type CmsRecord = Record<string, unknown> & { id: string | number }

const listSchema = z.object({
  docs: z.array(z.record(z.string(), z.unknown())),
  totalDocs: z.number().int().nonnegative(),
  hasNextPage: z.boolean(),
  page: z.number().int().optional(),
})
const recordSchema = z.record(z.string(), z.unknown()).refine((r) => typeof r.id === 'string' || typeof r.id === 'number', 'record has no id')

export class CmsResponseError extends Error {
  override name = 'CmsResponseError'
}

export const PAGE_SIZE = 50

export function createPayloadClient(opts: { baseUrl: string; authCollection: string; apiKey: string; userAgent: string } & NetDeps) {
  const base = new URL(opts.baseUrl)
  const origin = base.origin
  const apiRoot = `${origin}${base.pathname.replace(/\/+$/, '')}/api`
  const fetcher = createSafeFetcher({
    userAgent: opts.userAgent,
    inScope: (u) => u.origin === origin,
    resolver: opts.resolver,
    checkAddress: opts.checkAddress,
    allowedPorts: opts.allowedPorts,
  })
  const authorization = `${opts.authCollection} API-Key ${opts.apiKey}`

  async function getJson(url: string): Promise<{ status: number; data: unknown }> {
    const res = await fetcher.fetch(url, { accept: JSON_TYPES, authorization })
    if (res.status === 404 || res.status === 410) return { status: res.status, data: null }
    try {
      return { status: res.status, data: JSON.parse(res.body.toString('utf8')) }
    } catch {
      throw new CmsResponseError('CMS returned invalid JSON')
    }
  }

  return {
    async listPublished(collection: CmsCollectionConfig, page: number, limit = PAGE_SIZE) {
      const q = new URLSearchParams({ limit: String(limit), page: String(page), depth: '0', sort: 'id' })
      if (collection.publication === 'status') q.set('where[_status][equals]', 'published')
      const { status, data } = await getJson(`${apiRoot}/${encodeURIComponent(collection.slug)}?${q}`)
      if (status === 404) throw new CmsResponseError(`collection "${collection.slug}" was not found on the CMS`)
      const parsed = listSchema.safeParse(data)
      if (!parsed.success) throw new CmsResponseError(`unexpected list response for "${collection.slug}"`)
      return { docs: parsed.data.docs as CmsRecord[], totalDocs: parsed.data.totalDocs, hasNextPage: parsed.data.hasNextPage }
    },

    /** The published version of one record, or null if it doesn't exist (deleted) or isn't published. */
    async getPublished(collection: CmsCollectionConfig, id: string): Promise<CmsRecord | null> {
      const { status, data } = await getJson(`${apiRoot}/${encodeURIComponent(collection.slug)}/${encodeURIComponent(id)}?depth=0`)
      if (status === 404 || status === 410) return null
      const parsed = recordSchema.safeParse(data)
      if (!parsed.success) throw new CmsResponseError(`unexpected record response for "${collection.slug}"`)
      const record = parsed.data as CmsRecord
      if (String(record.id) !== id) throw new CmsResponseError('CMS returned a different record than requested')
      if (collection.publication === 'status' && record._status !== 'published') return null
      return record
    },

    close: () => fetcher.close(),
  }
}

export type PayloadClient = ReturnType<typeof createPayloadClient>
