import { z } from 'zod'

import { ApiError } from './errors'
import { parseOr400 } from './route'

/** Path parameter validation shared by the admin routes. */

export const projectIdParam = z.object({ projectId: z.uuid() })
/** `/websites/:websiteId`: the website ID is the project ID of its isolated index. */
export const websiteIdParam = z.object({ websiteId: z.uuid() }).transform((p) => ({ projectId: p.websiteId }))
export const clientIdParam = z.object({ clientId: z.uuid() })
export const planIdParam = z.object({ planId: z.string().regex(/^\d{1,5}$/) })
export const credentialIdParam = z.object({ credentialId: z.string().regex(/^\d{1,18}$/) })
export const crawlIdParam = z.object({ crawlId: z.string().regex(/^\d{1,18}$/) })
export const documentIdParam = z.object({ documentId: z.string().regex(/^\d{1,18}$/) })
export const userIdParam = z.object({ userId: z.uuid() })

/** A malformed ID is reported as not found, the same as an unknown one. */
export function parseParams<S extends z.ZodType>(schema: S, params: unknown): z.infer<S> {
  try {
    return parseOr400(schema, params)
  } catch {
    throw new ApiError('not_found', 'Not found')
  }
}
