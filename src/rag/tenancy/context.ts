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
 * A ClientContext is a signed-in client user (ADR-066), made from a verified session. It reaches its own client's
 * rows through withClientTx; a website's data only through a ProjectContext that openClientWebsite() makes after
 * checking the website belongs to that client.
 *
 * The brand symbols are not exported, so these types can't be produced by object literals elsewhere; only the
 * factories below make them, and the factories are called only from the tenancy and worker modules.
 */

declare const projectBrand: unique symbol
declare const adminBrand: unique symbol
declare const clientBrand: unique symbol

export type RequestMeta = { requestId: string; ip: string | null }

export type ClientUserRole = 'owner' | 'member'
export type ClientUserActor = { type: 'client_user'; userId: string; clientId: string; email: string; role: ClientUserRole }

export type ProjectContext = {
  readonly projectId: string
  /** For an access token, credentialId is its parent secret key and jti/sub identify the token and its visitor. */
  readonly actor:
    | { type: 'credential'; credentialId: string; kind: 'secret' | 'publishable' | 'token'; jti?: string; sub?: string }
    | { type: 'system'; job: string }
    | ClientUserActor
  readonly scopes: readonly string[]
  readonly meta: RequestMeta
  readonly [projectBrand]: true
}

export type AdminContext = {
  readonly actor: { type: 'admin'; userId: string; email: string } | { type: 'system'; job: string }
  readonly meta: RequestMeta
  readonly [adminBrand]: true
}

export type ClientContext = {
  readonly clientId: string
  readonly actor: ClientUserActor
  /** The session the request came with (so "sign out everywhere else" can keep it). */
  readonly sessionId: string
  readonly meta: RequestMeta
  readonly [clientBrand]: true
}

export function createProjectContext(fields: Omit<ProjectContext, typeof projectBrand>): ProjectContext {
  return Object.freeze({ ...fields }) as ProjectContext
}

export function createAdminContext(fields: Omit<AdminContext, typeof adminBrand>): AdminContext {
  return Object.freeze({ ...fields }) as AdminContext
}

export function createClientContext(fields: Omit<ClientContext, typeof clientBrand>): ClientContext {
  return Object.freeze({ ...fields }) as ClientContext
}

/** Audit "actor" columns for a context. */
export function actorOf(ctx: ProjectContext | AdminContext | ClientContext): { actorType: 'admin' | 'credential' | 'system' | 'client_user'; actorId: string } {
  const a = ctx.actor
  if (a.type === 'admin') return { actorType: 'admin', actorId: a.userId }
  if (a.type === 'credential') return { actorType: 'credential', actorId: a.credentialId }
  if (a.type === 'client_user') return { actorType: 'client_user', actorId: a.userId }
  return { actorType: 'system', actorId: a.job }
}
