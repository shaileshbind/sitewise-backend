import { z } from 'zod'

import { createClient, createClientSchema } from '@/rag/clients/service'
import { listClients } from '@/rag/db/repositories/clients'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { jsonResponse, parseOr400, readJson, searchParamsObject } from '@/rag/http/route'

const listQuery = z
  .object({
    status: z.enum(['active', 'inactive', 'pending_deletion']).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()

export const GET = adminRoute('clients.list', async ({ req, admin }) => {
  const q = parseOr400(listQuery, searchParamsObject(req))
  const { items, total } = await withPlatformTx(admin, (db) =>
    listClients(db, { status: q.status, q: q.q || undefined, limit: q.pageSize, offset: (q.page - 1) * q.pageSize }),
  )
  return { items, total, page: q.page, pageSize: q.pageSize }
})

export const POST = adminRoute('clients.create', async ({ req, admin, requestId }) => {
  const input = await readJson(req, createClientSchema, 64 * 1024)
  const { client, credential, crawl } = await createClient(admin, input)
  return jsonResponse(
    {
      client,
      credential: credential.credential,
      // Shown once. Only its hash is stored; it cannot be retrieved again.
      secret: credential.token,
      // The first crawl is queued and starts as soon as the worker picks it up.
      crawl,
    },
    { status: 201, requestId },
  )
})
