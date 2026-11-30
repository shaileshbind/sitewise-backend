/**
 * Authenticated contexts (tenant isolation, layer 1).
 *
 * A ProjectContext is the only way to reach one client's data. It is created server-side from a verified credential
 * (resolveCredential) or by trusted worker code for a project it re-loaded and checked. A project ID sent by a
 * browser or client is never turned into a ProjectContext directly.
 *
 * An AdminContext is a verified platform administrator (Payload session with the platform-admin role) or a system
 * actor (worker, migrations). It may act across projects, always through withPlatformTx.
 *
 * The brand symbols are not exported, so these types can't be produced by object literals elsewhere; only the
 * factories below make them, and the factories are called only from the tenancy and worker modules.
 */

declare const projectBrand: unique symbol
declare const adminBrand: unique symbol

export type RequestMeta = { requestId: string; ip: string | null }

export type ProjectContext = {
  readonly projectId: string
  /** For an access token, credentialId is its parent secret key and jti/sub identify the token and its visitor. */
  readonly actor: { type: 'credential'; credentialId: string; kind: 'secret' | 'publishable' | 'token'; jti?: string; sub?: string } | { type: 'system'; job: string }
  readonly scopes: readonly string[]
  readonly meta: RequestMeta
  readonly [projectBrand]: true
}

export type AdminContext = {
  readonly actor: { type: 'admin'; userId: string; email: string } | { type: 'system'; job: string }
  readonly meta: RequestMeta
  readonly [adminBrand]: true
}

export function createProjectContext(fields: Omit<ProjectContext, typeof projectBrand>): ProjectContext {
  return Object.freeze({ ...fields }) as ProjectContext
}

export function createAdminContext(fields: Omit<AdminContext, typeof adminBrand>): AdminContext {
  return Object.freeze({ ...fields }) as AdminContext
}

/** Audit "actor" columns for a context. */
export function actorOf(ctx: ProjectContext | AdminContext): { actorType: 'admin' | 'credential' | 'system'; actorId: string } {
  const a = ctx.actor
  if (a.type === 'admin') return { actorType: 'admin', actorId: a.userId }
  if (a.type === 'credential') return { actorType: 'credential', actorId: a.credentialId }
  return { actorType: 'system', actorId: a.job }
}
