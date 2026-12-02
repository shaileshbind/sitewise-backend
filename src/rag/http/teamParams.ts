import { z } from 'zod'

import { readJson } from './route'

/**
 * `POST …/:userId/:action` for a client's logins, shared by the admin API and the client dashboard API. Each action
 * has its own body; links are in the response only.
 */

export const teamActionParams = z.object({ userId: z.uuid(), action: z.enum(['link', 'role', 'enable', 'disable', 'remove', 'end-sessions']) })
export const roleBody = z.object({ role: z.enum(['owner', 'member']) }).strict()

export async function readRole(req: Request): Promise<'owner' | 'member'> {
  return (await readJson(req, roleBody, 1024)).role
}

export const inviteBody = z
  .object({
    email: z.email().max(320),
    name: z.string().trim().max(200).optional(),
    role: z.enum(['owner', 'member']),
  })
  .strict()
