import { beforeEach, describe, expect, it } from 'vitest'

import { changeWebsiteStatus, restoreDeletedWebsite, setAllowedOrigins, softDeleteWebsite } from '@/rag/websites/service'
import { issueCredential, revoke, rotateCredential } from '@/rag/credentials/service'
import { getPool } from '@/rag/db/pool'
import { listCredentials } from '@/rag/db/repositories/credentials'
import { withPlatformTx } from '@/rag/db/tx'
import { consumeRateLimit, peekRateLimit } from '@/rag/http/rateLimit'
import { resolveCredential, type AuthRequest } from '@/rag/tenancy/resolveCredential'

import { adminCtx, meta, rawAs, resetSchema, seedWebsite, type SeededWebsite } from './helpers'

let a: SeededWebsite

const auth = (token: string, extra: Partial<AuthRequest> = {}) =>
  resolveCredential({ authorization: `Bearer ${token}`, origin: null, requiredScope: 'search:read', meta, ...extra })

const failedAudits = async (projectId: string) =>
  (
    await rawAs<{ reason: string }>(
      { scope: 'platform' },
      `SELECT details->>'reason' AS reason FROM rag_audit_logs WHERE project_id = $1 AND action = 'credential.auth_failed' ORDER BY id`,
      [projectId],
    )
  ).map((r) => r.reason)

beforeEach(async () => {
  await resetSchema()
  a = await seedWebsite('Acme', 'https://acme.example')
})

describe('secret shown once, stored only as a hash', () => {
  it('no table contains the plaintext token', async () => {
    const dump = await rawAs<{ row: string }>(
      { scope: 'platform' },
      `SELECT row_to_json(t)::text AS row FROM (
         SELECT * FROM rag_credentials) t
       UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM rag_audit_logs) t
       UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM rag_websites) t`,
    )
    const secretPart = a.secret.split('_').slice(3).join('_')
    for (const { row } of dump) {
      expect(row).not.toContain(a.secret)
      expect(row).not.toContain(secretPart)
    }
  })

  it('listing credentials never includes a hash or secret', async () => {
    const list = await withPlatformTx(adminCtx(), (db) => listCredentials(db, a.projectId))
    const json = JSON.stringify(list)
    expect(json).not.toMatch(/hash|secret_value|token/i)
    expect(list[0]).toMatchObject({ kind: 'secret', status: 'active', scopes: ['search:read'] })
  })
})

describe('authentication', () => {
  it('a flood of wrong secrets for one key adds at most 10 audit rows a minute', async () => {
    const wrong = a.secret.slice(0, -1) + (a.secret.endsWith('A') ? 'B' : 'A')
    for (let i = 0; i < 15; i++) expect(await auth(wrong)).toEqual({ ok: false, reason: 'wrong_secret' })
    expect(await failedAudits(a.projectId)).toHaveLength(10)
  })

  it('accepts a valid key and records last use', async () => {
    const r = await auth(a.secret)
    expect(r.ok).toBe(true)
    const row = await rawAs<{ last_used_at: Date | null }>({ scope: 'platform' }, 'SELECT last_used_at FROM rag_credentials WHERE id = $1', [a.credentialId])
    expect(row[0]!.last_used_at).not.toBeNull()
  })

  it.each([
    [null, 'missing'],
    ['', 'missing'],
    ['Basic abc', 'malformed'],
    ['Bearer not-a-key', 'malformed'],
    ['Bearer rag_sk_zzzzzzzzzzzz_' + 'A'.repeat(43), 'unknown_prefix'],
  ])('refuses %s as %s', async (authorization, reason) => {
    expect(await resolveCredential({ authorization, origin: null, requiredScope: 'search:read', meta })).toEqual({ ok: false, reason })
  })

  it('refuses a wrong secret and audits the attempt without the token', async () => {
    const tampered = a.secret.slice(0, -1) + (a.secret.endsWith('A') ? 'B' : 'A')
    expect(await auth(tampered)).toEqual({ ok: false, reason: 'wrong_secret' })
    expect(await failedAudits(a.projectId)).toEqual(['wrong_secret'])
  })

  it('refuses a secret key presented as a publishable key', async () => {
    expect(await auth(a.secret.replace('rag_sk_', 'rag_pk_'))).toEqual({ ok: false, reason: 'wrong_secret' })
  })

  it('refuses a scope the key does not have', async () => {
    expect(await auth(a.secret, { requiredScope: 'admin:write' })).toEqual({ ok: false, reason: 'missing_scope' })
  })

  it('refuses an expired key', async () => {
    await rawAs({ scope: 'platform' }, `UPDATE rag_credentials SET expires_at = now() - interval '1 second' WHERE id = $1`, [a.credentialId])
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'expired' })
  })

  it('stops working when the client is deactivated, and works again when reactivated', async () => {
    await changeWebsiteStatus(adminCtx(), a.projectId, 'inactive')
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'client_inactive' })
    await changeWebsiteStatus(adminCtx(), a.projectId, 'active')
    expect((await auth(a.secret)).ok).toBe(true)
  })

  it('stops working when the client is soft-deleted, and works again after restore', async () => {
    await softDeleteWebsite(adminCtx(), a.projectId, { confirmName: 'Acme', graceDays: 7 })
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'client_inactive' })
    await restoreDeletedWebsite(adminCtx(), a.projectId)
    expect((await auth(a.secret)).ok).toBe(true)
  })
})

describe('publishable keys', () => {
  it('are search-only and bound to allowed origins', async () => {
    const pk = await withPlatformTx(adminCtx(), (db) => issueCredential(db, { projectId: a.projectId, kind: 'publishable' }))
    expect(pk.credential.scopes).toEqual(['search:read'])
    expect(pk.token.startsWith('rag_pk_')).toBe(true)

    expect(await auth(pk.token, { origin: 'https://shop.acme.example' })).toEqual({ ok: false, reason: 'origin_not_allowed' })
    expect(await auth(pk.token)).toEqual({ ok: false, reason: 'origin_not_allowed' })

    await setAllowedOrigins(adminCtx(), a.projectId, ['https://shop.acme.example'])
    expect((await auth(pk.token, { origin: 'https://shop.acme.example' })).ok).toBe(true)
    expect(await auth(pk.token, { origin: 'https://evil.example' })).toEqual({ ok: false, reason: 'origin_not_allowed' })
  })

  it('cannot be given extra scopes even by a direct insert', async () => {
    await expect(
      rawAs(
        { scope: 'platform' },
        `INSERT INTO rag_credentials (project_id, kind, lookup_prefix, credential_hash, pepper_version, scopes, created_by)
         VALUES ($1, 'publishable', 'bbbbbbbbbbbb', decode(repeat('00', 32), 'hex'), 1, ARRAY['search:read','admin'], 'test')`,
        [a.projectId],
      ),
    ).rejects.toThrow(/rag_credentials_publishable_scope/)
  })
})

describe('rotation and revocation', () => {
  it('rotation with overlap: both keys work, then the old one expires', async () => {
    const r = await withPlatformTx(adminCtx(), (db) => rotateCredential(db, a.credentialId, 24))
    expect(r.token).not.toBe(a.secret)
    expect(r.previous.status).toBe('expiring')
    expect((await auth(a.secret)).ok).toBe(true)
    expect((await auth(r.token)).ok).toBe(true)

    // Simulate the overlap window ending.
    await rawAs({ scope: 'platform' }, `UPDATE rag_credentials SET overlap_until = now() - interval '1 second' WHERE id = $1`, [a.credentialId])
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'expired' })
    expect((await auth(r.token)).ok).toBe(true)
  })

  it('rotation with no overlap revokes the old key at once', async () => {
    const r = await withPlatformTx(adminCtx(), (db) => rotateCredential(db, a.credentialId, 0))
    expect(r.previous.status).toBe('revoked')
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'revoked' })
    expect((await auth(r.token)).ok).toBe(true)
  })

  it('a revoked or rotated-out key cannot be rotated again', async () => {
    await withPlatformTx(adminCtx(), (db) => rotateCredential(db, a.credentialId, 0))
    await expect(withPlatformTx(adminCtx(), (db) => rotateCredential(db, a.credentialId, 1))).rejects.toThrow(/Only an active credential/)
  })

  it('revocation is immediate and audited', async () => {
    await withPlatformTx(adminCtx(), (db) => revoke(db, a.credentialId))
    expect(await auth(a.secret)).toEqual({ ok: false, reason: 'revoked' })
    await expect(withPlatformTx(adminCtx(), (db) => revoke(db, a.credentialId))).rejects.toThrow(/already revoked/)
    const actions = await rawAs<{ action: string }>(
      { scope: 'platform' },
      `SELECT action FROM rag_audit_logs WHERE project_id = $1 ORDER BY id`,
      [a.projectId],
    )
    // The refused use of the revoked key is on record too.
    expect(actions.map((x) => x.action)).toEqual(['website.create', 'credential.create', 'crawl.start', 'credential.revoke', 'credential.auth_failed'])
  })
})

describe('rate limiting (shared across instances via Postgres)', () => {
  it('peeking reads the current window without counting', async () => {
    const key = `peek:${Date.now()}`
    expect((await peekRateLimit(key, 900)).count).toBe(0)
    await consumeRateLimit(key, 10, 900)
    await consumeRateLimit(key, 10, 900)
    const seen = await peekRateLimit(key, 900)
    expect(seen.count).toBe(2)
    expect((await peekRateLimit(key, 900)).count).toBe(2)
    expect(seen.retryAfterSeconds).toBeLessThanOrEqual(900)
  })

  it('allows up to the limit per window, then refuses with a retry time', async () => {
    const key = `test:${Date.now()}`
    const results = []
    for (let i = 0; i < 4; i++) results.push(await consumeRateLimit(key, 3, 60))
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false])
    expect(results[3]!.retryAfterSeconds).toBeGreaterThan(0)
    expect(results[3]!.retryAfterSeconds).toBeLessThanOrEqual(60)
    // Separate keys don't share a budget.
    expect((await consumeRateLimit(`${key}:other`, 3, 60)).allowed).toBe(true)
    const { rows } = await getPool().query('SELECT count(*)::int AS n FROM rag_rate_limits WHERE bucket_key = $1', [key])
    expect(rows[0].n).toBe(1)
  })
})
