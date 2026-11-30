import { z } from 'zod'

import { listAudit } from '@/rag/db/repositories/audit'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { parseOr400, searchParamsObject } from '@/rag/http/route'

const query = z
  .object({
    projectId: z.uuid().optional(),
    /** A client's events have no project: find them by target (the client ID), or any other target ID. */
    targetId: z.string().max(100).optional(),
    action: z.string().max(100).optional(),
    actorId: z.string().max(100).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    before: z.string().regex(/^\d{1,18}$/).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict()

/** Newest first; page with `before=<id of the last row>`. */
export const GET = adminRoute('audit.list', async ({ req, admin }) => {
  const q = parseOr400(query, searchParamsObject(req))
  const items = await withPlatformTx(admin, (db) =>
    listAudit(db, {
      projectId: q.projectId,
      targetId: q.targetId,
      action: q.action,
      actorId: q.actorId,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      beforeId: q.before,
      limit: q.limit,
    }),
  )
  return { items, nextBefore: items.length === q.limit ? items[items.length - 1]!.id : null }
})
