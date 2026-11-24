import { z } from 'zod'

import { MAX_OVERLAP_HOURS, rotateCredential } from '@/rag/credentials/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { credentialIdParam, parseParams } from '@/rag/http/params'
import { jsonResponse, readJson } from '@/rag/http/route'

const body = z.object({ overlapHours: z.number().int().min(0).max(MAX_OVERLAP_HOURS).default(24) }).strict()

/** New secret (shown once); the old one keeps working until the overlap window ends. */
export const POST = adminRoute<{ credentialId: string }>('credentials.rotate', async ({ req, params, admin, requestId }) => {
  const { credentialId } = parseParams(credentialIdParam, params)
  const { overlapHours } = await readJson(req, body, 1024)
  const r = await withPlatformTx(admin, (db) => rotateCredential(db, credentialId, overlapHours))
  return jsonResponse({ credential: r.credential, previous: r.previous, secret: r.token }, { status: 201, requestId })
})
