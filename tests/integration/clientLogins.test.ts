import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it } from 'vitest'

import { POST as linkInfoRoute } from '@/app/api/portal/v1/auth/link/route'
import { POST as useLinkRoute } from '@/app/api/portal/v1/auth/link/use/route'
import { POST as loginRoute } from '@/app/api/portal/v1/auth/login/route'
import { POST as logoutRoute } from '@/app/api/portal/v1/auth/logout/route'
import { POST as passwordRoute } from '@/app/api/portal/v1/me/password/route'
import { GET as meRoute } from '@/app/api/portal/v1/me/route'
import { POST as endOthersRoute } from '@/app/api/portal/v1/me/sessions/end-others/route'
import { GET as overviewRoute } from '@/app/api/portal/v1/overview/route'
import { POST as teamActionRoute } from '@/app/api/portal/v1/team/[userId]/[action]/route'
import { GET as teamListRoute, POST as teamInviteRoute } from '@/app/api/portal/v1/team/route'
import { GET as analyticsRoute } from '@/app/api/portal/v1/websites/[websiteId]/analytics/route'
import { POST as revokeKeyRoute } from '@/app/api/portal/v1/websites/[websiteId]/credentials/[credentialId]/revoke/route'
import { POST as rotateKeyRoute } from '@/app/api/portal/v1/websites/[websiteId]/credentials/[credentialId]/rotate/route'
import { GET as keysRoute, POST as createKeyRoute } from '@/app/api/portal/v1/websites/[websiteId]/credentials/route'
import { PUT as originsRoute } from '@/app/api/portal/v1/websites/[websiteId]/origins/route'
import { GET as pagesRoute } from '@/app/api/portal/v1/websites/[websiteId]/pages/route'
import { GET as questionsRoute } from '@/app/api/portal/v1/websites/[websiteId]/questions/route'
import { GET as websiteRoute } from '@/app/api/portal/v1/websites/[websiteId]/route'
import { GET as widgetGetRoute, PUT as widgetPutRoute } from '@/app/api/portal/v1/websites/[websiteId]/widget/route'
import { changeClientStatus, purgeDeletedClients, softDeleteClient } from '@/rag/clients/service'
import { withPlatformTx } from '@/rag/db/tx'
import { inviteClientUser, issueClientUserLink, setClientUserEnabledAs } from '@/rag/portal/team'
import { resolveCredential } from '@/rag/tenancy/resolveCredential'
import { softDeleteWebsite } from '@/rag/websites/service'

import { adminCtx, meta, rawAs, resetSchema, seedClient, seedWebsite, systemCtx } from './helpers'

/**
 * v2 Phase 11 (ADR-066): client logins. Invitations and resets by one-time link, sign-in limits and lockout,
 * sessions, client status, the team rules, isolation between clients (routes and row-level security), and what the
 * client dashboard may see and change.
 */

type Handler<P> = (req: NextRequest, ctx: { params: Promise<P> }) => Promise<Response>
/** The body is the parsed JSON, untyped like Response.json() itself. */
type Reply = { status: number; body: Awaited<ReturnType<Response['json']>> }

async function call<P = Record<string, never>>(handler: Handler<P>, o: { token?: string; body?: unknown; params?: P; ip?: string; query?: string; method?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = { 'x-forwarded-for': o.ip ?? '198.51.100.7' }
  if (o.token) headers.authorization = `Bearer ${o.token}`
  if (o.body !== undefined) headers['content-type'] = 'application/json'
  const req = new NextRequest(`http://localhost/api/portal/v1/test${o.query ?? ''}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  })
  const res = await handler(req, { params: Promise.resolve((o.params ?? {}) as P) })
  return { status: res.status, body: await res.json() }
}

const PASSWORD = 'correct horse battery staple'

async function invite(clientId: string, email: string, role: 'owner' | 'member' = 'owner') {
  return withPlatformTx(adminCtx(), (db) => inviteClientUser(db, clientId, { email, role }))
}

/** Invited by an administrator and signed in through the invitation link. */
async function onboard(clientId: string, email: string, role: 'owner' | 'member' = 'owner') {
  const { user, link } = await invite(clientId, email, role)
  const r = await call(useLinkRoute, { body: { token: link.token, password: PASSWORD } })
  expect(r.status).toBe(200)
  return { userId: user.id, token: r.body.token as string }
}

const login = (email: string, password = PASSWORD, ip?: string) => call(loginRoute, { body: { email, password }, ip })
const me = (token: string) => call(meRoute, { token })
const auditRows = (action: string) =>
  rawAs<{ actor_type: string; actor_id: string | null; target_id: string | null; project_id: string | null; details: Record<string, unknown> }>(
    { scope: 'platform' },
    `SELECT actor_type, actor_id, target_id, project_id, details FROM rag_audit_logs WHERE action = $1 ORDER BY id`,
    [action],
  )

describe('invitations and sign-in', () => {
  beforeEach(resetSchema)

  it('an invited person sets a password through the link, once, and is signed in; only hashes are stored', async () => {
    const clientId = await seedClient('Acme')
    const { user, link } = await invite(clientId, 'Ana@Acme.example', 'owner')
    expect(user).toMatchObject({ email: 'ana@acme.example', role: 'owner', status: 'invited', openLink: { kind: 'invite' } })
    expect(link.token).toMatch(/^rag_cl_[A-Za-z0-9_-]{43}$/)
    expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(71 * 3600_000)

    const info = await call(linkInfoRoute, { body: { token: link.token } })
    expect(info).toMatchObject({ status: 200, body: { link: { kind: 'invite', email: 'ana@acme.example', clientName: 'Acme' } } })

    // A weak password is refused and the link still works.
    const weak = await call(useLinkRoute, { body: { token: link.token, password: 'short' } })
    expect(weak).toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: 'Use at least 12 characters.' } } })

    const used = await call(useLinkRoute, { body: { token: link.token, password: PASSWORD, name: 'Ana Silva' } })
    expect(used.status).toBe(200)
    expect(used.body.token).toMatch(/^rag_cs_[A-Za-z0-9_-]{43}$/)
    expect(Date.parse(used.body.expiresAt) - Date.now()).toBeGreaterThan(11.9 * 3600_000)
    expect(await me(used.body.token)).toMatchObject({
      status: 200,
      body: { user: { id: user.id, email: 'ana@acme.example', name: 'Ana Silva', role: 'owner' }, client: { clientId, name: 'Acme' } },
    })

    // Used up.
    expect((await call(useLinkRoute, { body: { token: link.token, password: PASSWORD } })).status).toBe(404)
    expect((await call(linkInfoRoute, { body: { token: link.token } })).status).toBe(404)
    // Sign-in ignores the address's case.
    expect((await login('ANA@acme.example')).status).toBe(200)

    // Nothing stored can be used to sign in: tokens and the password exist only as hashes.
    const stored = JSON.stringify(
      await rawAs({ scope: 'platform' }, `SELECT u.*, s.*, l.* FROM rag_client_users u LEFT JOIN rag_client_sessions s ON s.user_id = u.id LEFT JOIN rag_client_user_links l ON l.user_id = u.id`),
    )
    for (const secret of [link.token, used.body.token, PASSWORD]) expect(stored).not.toContain(secret)
    expect(stored).toMatch(/scrypt\$15\$8\$1\$/)

    expect((await auditRows('client_user.invite'))[0]).toMatchObject({ actor_type: 'admin', target_id: user.id, details: { clientId, role: 'owner' } })
    expect((await auditRows('client_user.invite_accepted'))[0]).toMatchObject({ actor_type: 'client_user', actor_id: user.id })
    expect(await auditRows('client_user.login')).toHaveLength(1)
    // The audit log outlives the login, so it never holds the email address.
    expect(JSON.stringify(await rawAs({ scope: 'platform' }, `SELECT * FROM rag_audit_logs`))).not.toContain('acme.example')
  })

  it('a wrong password looks like an unknown address; five lock the login; ten failures from one IP block that IP', async () => {
    const clientId = await seedClient('Acme')
    await onboard(clientId, 'ana@acme.example')
    const wrong = await login('ana@acme.example', 'not the password', '198.51.100.1')
    const unknown = await login('nobody@acme.example', PASSWORD, '198.51.100.1')
    const answer = (r: Reply) => [r.status, r.body.error.code, r.body.error.message]
    expect(answer(wrong)).toEqual(answer(unknown))
    expect(answer(wrong)).toEqual([401, 'unauthorized', 'Email or password is incorrect, or the login is locked.'])

    for (let i = 0; i < 4; i++) expect((await login('ana@acme.example', `wrong ${i}`, '198.51.100.1')).status).toBe(401)
    // Locked: the right password from another address is refused too, with the same answer.
    const locked = await login('ana@acme.example', PASSWORD, '198.51.100.2')
    expect(locked).toMatchObject({ status: 401, body: { error: { message: wrong.body.error.message } } })
    expect(await auditRows('client_user.locked')).toHaveLength(1)

    // 6 failures so far from .1; four more and that IP is refused before any check.
    for (let i = 0; i < 4; i++) expect((await login('nobody@acme.example', PASSWORD, '198.51.100.1')).status).toBe(401)
    const blocked = await login('nobody@acme.example', PASSWORD, '198.51.100.1')
    expect(blocked).toMatchObject({ status: 429, body: { error: { code: 'rate_limited' } } })

    // When the lock ends, the right password works (and the failure count started again).
    await rawAs({ scope: 'platform' }, `UPDATE rag_client_users SET locked_until = now() - interval '1 second'`)
    expect((await login('ana@acme.example', PASSWORD, '198.51.100.2')).status).toBe(200)
  })

  it('logout ends the session; altered tokens, idle and expired sessions are refused', async () => {
    const clientId = await seedClient('Acme')
    const { token } = await onboard(clientId, 'ana@acme.example')
    expect((await me(token)).status).toBe(200)
    const altered = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')
    expect((await me(altered)).status).toBe(401)
    expect((await call(meRoute, {})).status).toBe(401)
    expect((await logoutRoute(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({}) })).status).toBe(200)
    expect((await me(token)).status).toBe(401)

    const idle = (await login('ana@acme.example')).body.token as string
    await rawAs({ scope: 'platform' }, `UPDATE rag_client_sessions SET last_seen_at = now() - interval '2 hours 1 minute' WHERE revoked_at IS NULL`)
    expect((await me(idle)).status).toBe(401)

    const old = (await login('ana@acme.example')).body.token as string
    await rawAs({ scope: 'platform' }, `UPDATE rag_client_sessions SET expires_at = now() - interval '1 second' WHERE revoked_at IS NULL`)
    expect((await me(old)).status).toBe(401)
  })

  it('a suspended client, a client being deleted and a disabled login can neither sign in nor use a session', async () => {
    const clientId = await seedClient('Acme')
    const { userId, token } = await onboard(clientId, 'ana@acme.example')

    await changeClientStatus(adminCtx(), clientId, 'suspended', 'Unpaid invoices')
    expect((await me(token)).status).toBe(401)
    // Only after the right password does the answer say why.
    expect(await login('ana@acme.example')).toMatchObject({ status: 403, body: { error: { code: 'client_inactive' } } })
    expect((await login('ana@acme.example', 'wrong password!')).status).toBe(401)
    await changeClientStatus(adminCtx(), clientId, 'inactive')
    // An inactive (paused) client may still look at its dashboard.
    const again = (await login('ana@acme.example')).body.token as string
    expect((await me(again)).status).toBe(200)

    await withPlatformTx(adminCtx(), (db) => setClientUserEnabledAs(db, userId, false))
    expect((await me(again)).status).toBe(401)
    expect((await login('ana@acme.example')).status).toBe(401)
    await withPlatformTx(adminCtx(), (db) => setClientUserEnabledAs(db, userId, true))
    const third = (await login('ana@acme.example')).body.token as string
    expect((await me(third)).status).toBe(200)

    await softDeleteClient(adminCtx(), clientId, { confirmName: 'Acme', graceDays: 0 })
    expect((await me(third)).status).toBe(401)
    expect((await login('ana@acme.example')).status).toBe(403)
    // The hard delete takes the logins with it.
    await purgeDeletedClients(systemCtx())
    expect(await rawAs({ scope: 'platform' }, `SELECT 1 FROM rag_client_users`)).toEqual([])
  })

  it('a reset link replaces the password and ends every session; a password change needs the current one', async () => {
    const clientId = await seedClient('Acme')
    const { userId, token } = await onboard(clientId, 'ana@acme.example')
    const { link } = await withPlatformTx(adminCtx(), (db) => issueClientUserLink(db, userId))
    expect(link.kind).toBe('reset')
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThan(24 * 3600_000 + 5000)
    const reset = await call(useLinkRoute, { body: { token: link.token, password: 'a brand new passphrase' } })
    expect(reset.status).toBe(200)
    expect((await me(token)).status).toBe(401)
    expect((await login('ana@acme.example')).status).toBe(401)
    const second = (await login('ana@acme.example', 'a brand new passphrase')).body.token as string

    const third = (await login('ana@acme.example', 'a brand new passphrase')).body.token as string
    const bad = await call(passwordRoute, { token: second, body: { currentPassword: 'not it', newPassword: 'another long passphrase' } })
    expect(bad).toMatchObject({ status: 400, body: { error: { message: 'The current password is incorrect.' } } })
    const sameAsEmail = await call(passwordRoute, { token: second, body: { currentPassword: 'a brand new passphrase', newPassword: 'ana@acme.example' } })
    expect(sameAsEmail.status).toBe(400)
    const ok = await call(passwordRoute, { token: second, body: { currentPassword: 'a brand new passphrase', newPassword: 'another long passphrase' } })
    // The other two: the session the reset link opened, and `third`.
    expect(ok).toMatchObject({ status: 200, body: { sessionsEnded: 2 } })
    expect((await me(second)).status).toBe(200)
    expect((await me(third)).status).toBe(401)

    // Five wrong current passwords, and the sixth try is refused even when right.
    for (let i = 0; i < 4; i++) await call(passwordRoute, { token: second, body: { currentPassword: `nope ${i}`, newPassword: 'yet another passphrase' } })
    const limited = await call(passwordRoute, { token: second, body: { currentPassword: 'another long passphrase', newPassword: 'yet another passphrase' } })
    expect(limited.status).toBe(429)

    const fourth = (await login('ana@acme.example', 'another long passphrase')).body.token as string
    expect(await call(endOthersRoute, { token: second, body: {} })).toMatchObject({ status: 200, body: { sessionsEnded: 1 } })
    expect((await me(fourth)).status).toBe(401)
    expect((await me(second)).status).toBe(200)
  })
})

describe('isolation between clients', () => {
  beforeEach(resetSchema)

  it("a client user reaches only their own client's live websites; others are not found on every route", async () => {
    const acme = await seedClient('Acme')
    const a1 = await seedWebsite('Acme shop', 'https://shop.acme.example', acme)
    const a2 = await seedWebsite('Acme blog', 'https://blog.acme.example', acme)
    const gone = await seedWebsite('Acme old', 'https://old.acme.example', acme)
    await softDeleteWebsite(adminCtx(), gone.projectId, { confirmName: 'Acme old', graceDays: 7 })
    const other = await seedWebsite('Globex', 'https://globex.example')
    const { token } = await onboard(acme, 'ana@acme.example')

    const overview = await call(overviewRoute, { token })
    expect(overview.status).toBe(200)
    expect(overview.body.websites.map((w: { name: string }) => w.name)).toEqual(['Acme shop', 'Acme blog'])
    expect(overview.body.client).toMatchObject({ clientId: acme, name: 'Acme', plan: { name: 'Enterprise' } })

    for (const id of [other.projectId, gone.projectId, '00000000-0000-4000-8000-000000000000']) {
      const params = { websiteId: id }
      expect((await call(websiteRoute, { token, params })).status).toBe(404)
      expect((await call(pagesRoute, { token, params })).status).toBe(404)
      expect((await call(analyticsRoute, { token, params })).status).toBe(404)
      expect((await call(questionsRoute, { token, params })).status).toBe(404)
      expect((await call(keysRoute, { token, params })).status).toBe(404)
      expect((await call(createKeyRoute, { token, params, body: { kind: 'secret' } })).status).toBe(404)
      expect((await call(originsRoute, { token, params, method: 'PUT', body: { origins: ['https://evil.example'] } })).status).toBe(404)
      expect((await call(widgetGetRoute, { token, params })).status).toBe(404)
    }
    // Another website's key, addressed through one of the client's own websites, is not found either.
    const crossed = { websiteId: a1.projectId, credentialId: other.credentialId }
    expect((await call(revokeKeyRoute, { token, params: crossed, body: {} })).status).toBe(404)
    expect((await call(rotateKeyRoute, { token, params: crossed, body: { overlapHours: 0 } })).status).toBe(404)
    expect((await resolveCredential({ authorization: `Bearer ${other.secret}`, origin: null, requiredScope: 'search:read', meta })).ok).toBe(true)
    expect((await call(websiteRoute, { token, params: { websiteId: a2.projectId } })).status).toBe(200)
    // Malformed IDs look the same as unknown ones.
    expect((await call(websiteRoute, { token, params: { websiteId: 'not-a-uuid' } })).status).toBe(404)
  })

  it("row-level security: client scope sees only its own client's logins and websites and no website data; login scope can't delete", async () => {
    const acme = await seedClient('Acme')
    const globex = await seedClient('Globex')
    await seedWebsite('Acme shop', 'https://shop.acme.example', acme)
    await seedWebsite('Globex shop', 'https://shop.globex.example', globex)
    await onboard(acme, 'ana@acme.example')
    await onboard(globex, 'gus@globex.example')
    await invite(globex, 'gina@globex.example', 'member')

    const asAcme = { scope: 'client', clientId: acme }
    for (const table of ['rag_client_users', 'rag_client_sessions', 'rag_client_user_links', 'rag_websites']) {
      const rows = await rawAs<{ client_id: string }>(asAcme, `SELECT client_id FROM ${table}`)
      expect(rows.length, table).toBeGreaterThan(0)
      expect(new Set(rows.map((r) => r.client_id)), table).toEqual(new Set([acme]))
    }
    for (const table of ['rag_credentials', 'rag_documents', 'rag_search_logs', 'rag_usage_events', 'rag_crawl_jobs']) {
      expect(await rawAs(asAcme, `SELECT 1 FROM ${table}`), table).toEqual([])
    }
    // Websites are read-only in client scope, and a login can't be created for another client.
    expect(await rawAs(asAcme, `UPDATE rag_websites SET name = 'x' RETURNING 1`)).toEqual([])
    await expect(
      rawAs(asAcme, `INSERT INTO rag_client_users (client_id, email, role, created_by) VALUES ($1, 'mole@globex.example', 'owner', 'test')`, [globex]),
    ).rejects.toThrow(/row-level security/)
    // Client scope without a client, or no scope at all, sees nothing.
    expect(await rawAs({ scope: 'client' }, `SELECT 1 FROM rag_client_users`)).toEqual([])
    expect(await rawAs({}, `SELECT 1 FROM rag_client_users`)).toEqual([])
    // Login scope may read logins (to sign in) but not delete them or see website data.
    expect((await rawAs({ scope: 'login' }, `SELECT 1 FROM rag_client_users`)).length).toBe(3)
    expect(await rawAs({ scope: 'login' }, `DELETE FROM rag_client_users RETURNING 1`)).toEqual([])
    expect(await rawAs({ scope: 'login' }, `SELECT 1 FROM rag_websites`)).toEqual([])
  })
})

describe('team', () => {
  beforeEach(resetSchema)

  it('owners invite, change, disable and remove teammates; members can only look; nobody changes their own login', async () => {
    const acme = await seedClient('Acme')
    const owner = await onboard(acme, 'ana@acme.example')

    const invited = await call(teamInviteRoute, { token: owner.token, body: { email: 'ben@acme.example', name: 'Ben', role: 'member' } })
    expect(invited).toMatchObject({ status: 201, body: { user: { email: 'ben@acme.example', role: 'member', status: 'invited' }, link: { kind: 'invite' } } })
    const benId = invited.body.user.id as string
    const ben = (await call(useLinkRoute, { body: { token: invited.body.link.token, password: PASSWORD } })).body.token as string

    // Members see the team but can't change it.
    const team = await call(teamListRoute, { token: ben })
    expect(team.body.items.map((u: { email: string; role: string }) => [u.email, u.role])).toEqual([
      ['ana@acme.example', 'owner'],
      ['ben@acme.example', 'member'],
    ])
    expect((await call(teamInviteRoute, { token: ben, body: { email: 'cy@acme.example', role: 'owner' } })).status).toBe(403)
    expect((await call(teamActionRoute, { token: ben, params: { userId: owner.userId, action: 'disable' }, body: {} })).status).toBe(403)

    // Owners can't change their own login (another owner or the administrator can).
    expect((await call(teamActionRoute, { token: owner.token, params: { userId: owner.userId, action: 'role' }, body: { role: 'member' } })).status).toBe(409)
    expect((await call(teamActionRoute, { token: owner.token, params: { userId: owner.userId, action: 'remove' }, body: {} })).status).toBe(409)

    const promoted = await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'role' }, body: { role: 'owner' } })
    expect(promoted.body.user.role).toBe('owner')
    await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'role' }, body: { role: 'member' } })

    // Disabling ends the teammate's sessions at once; enabling lets them sign in again.
    expect((await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'disable' }, body: {} })).body.user.status).toBe('disabled')
    expect((await me(ben)).status).toBe(401)
    expect((await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'link' }, body: {} })).status).toBe(409)
    await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'enable' }, body: {} })
    const ben2 = (await login('ben@acme.example')).body.token as string
    expect(await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'end-sessions' }, body: {} })).toMatchObject({ body: { sessionsEnded: 1 } })
    expect((await me(ben2)).status).toBe(401)

    const reset = await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'link' }, body: {} })
    expect(reset.body.link.kind).toBe('reset')

    // An address that has a login anywhere can't be invited again.
    const globex = await seedClient('Globex')
    await invite(globex, 'gus@globex.example')
    expect((await call(teamInviteRoute, { token: owner.token, body: { email: 'gus@globex.example', role: 'member' } })).status).toBe(409)
    // Another client's login is not found.
    const gus = (await rawAs<{ id: string }>({ scope: 'platform' }, `SELECT id FROM rag_client_users WHERE email = 'gus@globex.example'`))[0]!.id
    expect((await call(teamActionRoute, { token: owner.token, params: { userId: gus, action: 'remove' }, body: {} })).status).toBe(404)

    expect((await call(teamActionRoute, { token: owner.token, params: { userId: benId, action: 'remove' }, body: {} })).body).toEqual({ removed: true })
    expect((await login('ben@acme.example')).status).toBe(401)
    expect(await auditRows('client_user.remove')).toEqual([expect.objectContaining({ actor_type: 'client_user', actor_id: owner.userId, target_id: benId })])
  })
})

describe('integration from the client dashboard', () => {
  beforeEach(resetSchema)

  it('keys: create (secret shown once), rotate and revoke, audited as the client user; platform details stay hidden', async () => {
    const acme = await seedClient('Acme')
    const site = await seedWebsite('Acme shop', 'https://shop.acme.example', acme)
    const { userId, token } = await onboard(acme, 'ana@acme.example')
    const params = { websiteId: site.projectId }

    const created = await call(createKeyRoute, { token, params, body: { kind: 'publishable', label: 'Shop widget' } })
    expect(created.status).toBe(201)
    expect(created.body.secret).toMatch(/^rag_pk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/)
    expect(created.body.credential).toMatchObject({ kind: 'publishable', label: 'Shop widget', status: 'active', createdByTeam: true })
    expect(created.body.credential).not.toHaveProperty('createdBy')

    const keys = await call(keysRoute, { token, params })
    expect(keys.body.items.map((k: { kind: string; createdByTeam: boolean }) => [k.kind, k.createdByTeam]).sort()).toEqual([
      ['publishable', true],
      ['secret', false],
    ])
    expect(JSON.stringify(keys.body)).not.toMatch(/admin:|secret_hash|credential_hash/)

    const rotated = await call(rotateKeyRoute, { token, params: { ...params, credentialId: site.credentialId }, body: { overlapHours: 2 } })
    expect(rotated.status).toBe(200)
    expect(rotated.body.secret).toMatch(/^rag_sk_/)
    expect(rotated.body.previous.status).toBe('expiring')
    const revoked = await call(revokeKeyRoute, { token, params: { ...params, credentialId: site.credentialId }, body: {} })
    expect(revoked.body.credential.status).toBe('revoked')
    expect((await resolveCredential({ authorization: `Bearer ${site.secret}`, origin: null, requiredScope: 'search:read', meta })).ok).toBe(false)

    const audits = await rawAs<{ action: string; actor_type: string; actor_id: string; project_id: string }>(
      { scope: 'platform' },
      `SELECT action, actor_type, actor_id, project_id FROM rag_audit_logs WHERE action LIKE 'credential.%' AND actor_type = 'client_user' ORDER BY id`,
    )
    expect(audits.map((a) => a.action)).toEqual(['credential.create', 'credential.rotate', 'credential.revoke'])
    for (const a of audits) expect(a).toMatchObject({ actor_id: userId, project_id: site.projectId })
    const stored = await rawAs<{ created_by: string }>({ scope: 'platform' }, `SELECT created_by FROM rag_credentials WHERE label = 'Shop widget'`)
    expect(stored).toEqual([{ created_by: `client_user:${userId}` }])
  })

  it('origins and widget settings save; the website, pages and analytics show no platform internals or costs', async () => {
    const acme = await seedClient('Acme')
    const site = await seedWebsite('Acme shop', 'https://shop.acme.example', acme)
    const { token } = await onboard(acme, 'ana@acme.example', 'member')
    const params = { websiteId: site.projectId }

    const origins = await call(originsRoute, { token, params, method: 'PUT', body: { origins: ['https://shop.acme.example'] } })
    expect(origins).toMatchObject({ status: 200, body: { website: { allowedOrigins: ['https://shop.acme.example'] } } })
    expect((await call(originsRoute, { token, params, method: 'PUT', body: { origins: ['https://shop.acme.example/path'] } })).status).toBe(400)

    const widget = await call(widgetPutRoute, { token, params, method: 'PUT', body: { assistantName: 'Acme helper', primaryColor: '#112233' } })
    expect(widget).toMatchObject({ status: 200, body: { widget: { assistantName: 'Acme helper', primaryColor: '#112233' } } })
    expect((await call(widgetGetRoute, { token, params })).body.widget.assistantName).toBe('Acme helper')

    const website = await call(websiteRoute, { token, params })
    expect(website.status).toBe(200)
    expect(website.body.website).toMatchObject({ name: 'Acme shop', websiteHost: 'shop.acme.example', publicSearch: true })
    expect(Object.keys(website.body.website)).not.toEqual(expect.arrayContaining(['aiConfig']))
    expect(website.body.health.pages).toMatchObject({ indexed: 0 })
    expect(JSON.stringify(website.body)).not.toMatch(/aiConfig|quotaMonthly|contactEmail|hasOwnAiKey|storeAnswers/)

    expect(await call(pagesRoute, { token, params })).toMatchObject({ status: 200, body: { items: [], total: 0, page: 1 } })
    const analytics = await call(analyticsRoute, { token, params, query: '?days=7' })
    expect(analytics.status).toBe(200)
    expect(analytics.body.days).toHaveLength(7)
    expect(JSON.stringify(analytics.body)).not.toMatch(/cost/i)
    expect((await call(questionsRoute, { token, params })).body).toMatchObject({ top: [], unanswered: [] })

    const audit = await auditRows('website.widget')
    expect(audit[0]).toMatchObject({ actor_type: 'client_user', project_id: site.projectId })
  })
})
