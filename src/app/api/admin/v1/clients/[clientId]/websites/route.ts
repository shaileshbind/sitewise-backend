import { getClient } from '@/rag/db/repositories/clients'
import { listWebsites } from '@/rag/db/repositories/websites'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { clientIdParam, parseParams } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'
import { createWebsite, createWebsiteSchema } from '@/rag/websites/service'

type Params = { clientId: string }

export const GET = adminRoute<Params>('clients.websites', async ({ params, admin }) => {
  const { clientId } = parseParams(clientIdParam, params)
  return withPlatformTx(admin, async (db) => {
    if (!(await getClient(db, clientId))) throw new ApiError('not_found', 'Client not found')
    return listWebsites(db, { clientId, limit: 100, offset: 0 })
  })
})

export const POST = adminRoute<Params>('websites.create', async ({ req, params, admin, requestId }) => {
  const { clientId } = parseParams(clientIdParam, params)
  const input = await readJson(req, createWebsiteSchema, 64 * 1024)
  const { website, credential, verification } = await createWebsite(admin, clientId, input)
  return jsonResponse(
    {
      website,
      credential: credential.credential,
      // Shown once. Only its hash is stored; it cannot be retrieved again.
      secret: credential.token,
      // What to install on the site to prove ownership; the first crawl starts once it is verified.
      verification,
    },
    { status: 201, requestId },
  )
})
