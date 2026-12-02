import { beforeEach, describe, expect, it } from 'vitest'

import {
  changeClientStatus,
  createClientAccount,
  purgeDeletedClients,
  restoreDeletedClient,
  softDeleteClient,
  updateClientDetails,
} from '@/rag/clients/service'
import { getPool } from '@/rag/db/pool'
import { CLIENT_TABLES_DELETE_ORDER, getClientUsage, getOwnClient } from '@/rag/db/repositories/clients'
import { listOwnCredentials } from '@/rag/db/repositories/credentials'
import { getPlanByCode } from '@/rag/db/repositories/plans'
import { getOwnWebsite, PROJECT_TABLES_DELETE_ORDER } from '@/rag/db/repositories/websites'
import { RAG_SCHEMA_STEPS } from '@/rag/db/schema'
import { ensureClientScope, withPlatformTx, withProjectTx } from '@/rag/db/tx'
import { resolveCredential } from '@/rag/tenancy/resolveCredential'
import { overrideVerification } from '@/rag/verification/service'
import { createWebsite, softDeleteWebsite, updateWebsiteDetails } from '@/rag/websites/service'

import { adminCtx, meta, projectCtx, publicResolver, rawAs, resetSchema, seedClient, seedWebsite, systemCtx } from './helpers'

/**
 * v2 Phase 3 (PLAN_V2 §4.1, §6, §13): clients own websites. The migration keeps v1 data; client status gates search
 * and indexing; plan limits hold; client-level rows open only to the client's own websites; sibling websites of one
 * client stay as isolated from each other as websites of different clients.
 */

const auth = (secret: string) => resolveCredential({ authorization: `Bearer ${secret}`, origin: null, requiredScope: 'search:read', meta })
const planId = async (code: string) => (await withPlatformTx(adminCtx(), (db) => getPlanByCode(db, code)))!.id

describe('migration from v1 data', () => {
  /**
   * Takes down every step after v2-clients, newest first, as Payload does before it can take a migration down.
   * Later steps may depend on v2 objects (Phase 11's client read policy uses rag_websites.client_id).
   */
  const downLaterSteps = async () => {
    const steps = RAG_SCHEMA_STEPS.slice(RAG_SCHEMA_STEPS.findIndex((s) => s.name === 'v2-clients') + 1)
    for (const step of steps.reverse()) await getPool().query(step.down)
  }

  /** Columns, constraints, indexes and policies of every rag_* relation: equal signatures mean the same schema. */
  const signature = async () =>
    (
      await getPool().query<{ s: string }>(
        `SELECT string_agg(s, E'\\n' ORDER BY s) AS s FROM (
           SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS s FROM information_schema.columns WHERE table_schema = 'public' AND table_name LIKE 'rag\\_%'
           UNION ALL SELECT conrelid::regclass::text || ' constraint ' || conname FROM pg_constraint WHERE conrelid::regclass::text LIKE 'rag\\_%'
           UNION ALL SELECT tablename || ' index ' || indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename LIKE 'rag\\_%'
           UNION ALL SELECT tablename || ' policy ' || policyname FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'rag\\_%'
         ) x`,
      )
    ).rows[0]!.s

  it('turns each v1 client into a website with its own client; down and up again are lossless', async () => {
    await resetSchema()
    await downLaterSteps()
    const v2 = RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-clients')!
    await getPool().query(v2.down)
    const v1Signature = await signature()

    // A v1 client with a credential.
    const inserted = await rawAs<{ project_id: string }>(
      { scope: 'platform' },
      `INSERT INTO rag_clients (name, contact_email, website_url, website_host, status) VALUES ('Legacy Co', 'ops@legacy.example', 'https://legacy.example/', 'legacy.example', 'active') RETURNING project_id`,
    )
    const projectId = inserted[0]!.project_id
    await rawAs(
      { scope: 'platform' },
      `INSERT INTO rag_credentials (project_id, kind, lookup_prefix, credential_hash, pepper_version, scopes, created_by)
       VALUES ($1, 'secret', 'abcdefghijkl', decode(repeat('ab', 32), 'hex'), 1, '{search:read}', 'test')`,
      [projectId],
    )

    await getPool().query(v2.up)
    const upSignature = await signature()
    const [website] = await rawAs<{ name: string; client_id: string; status: string }>({ scope: 'platform' }, 'SELECT name, client_id, status FROM rag_websites WHERE project_id = $1', [projectId])
    expect(website).toMatchObject({ name: 'Legacy Co', status: 'active' })
    const clients = await rawAs<{ client_id: string; name: string; contact_email: string; status: string; code: string }>(
      { scope: 'platform' },
      'SELECT c.client_id, c.name, c.contact_email, c.status, p.code FROM rag_clients c JOIN rag_plans p ON p.id = c.plan_id',
    )
    expect(clients).toEqual([{ client_id: website!.client_id, name: 'Legacy Co', contact_email: 'ops@legacy.example', status: 'active', code: 'starter' }])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_credentials WHERE project_id = $1', [projectId])).toHaveLength(1)

    // Down restores the v1 table, names included, with the data; up again yields the same v2 schema.
    await getPool().query(v2.down)
    expect(await signature()).toBe(v1Signature)
    expect(await rawAs({ scope: 'platform' }, `SELECT name FROM rag_clients WHERE project_id = $1`, [projectId])).toEqual([{ name: 'Legacy Co' }])
    await getPool().query(v2.up)
    expect(await signature()).toBe(upSignature)
  })

  it('down is a no-op on a database without the v2 tables', async () => {
    await resetSchema()
    await downLaterSteps()
    await getPool().query(RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-clients')!.down)
    const again = await getPool().query(RAG_SCHEMA_STEPS.find((s) => s.name === 'v2-clients')!.down)
    expect(again).toBeTruthy()
    expect((await getPool().query(`SELECT to_regclass('rag_clients') IS NOT NULL AS v1`)).rows[0]).toEqual({ v1: true })
  })
})

describe('client status', () => {
  beforeEach(resetSchema)

  it('a pending client can be crawled and tried, but serves no searches until activated', async () => {
    const clientId = await createClientAccount(adminCtx(), { name: 'Newco', planId: await planId('growth') }).then((c) => c.clientId)
    const { website, credential, verification } = await createWebsite(adminCtx(), clientId, { name: 'Newco site', websiteUrl: 'https://newco.example' }, publicResolver)
    // The first crawl waits for proof of domain ownership (ADR-036); an override starts it.
    expect(verification.verified).toBe(false)
    const { crawl } = await overrideVerification(adminCtx(), website.projectId, 'Newco signed the onboarding form')
    expect(crawl?.state).toBe('queued')
    expect(await auth(credential.token)).toEqual({ ok: false, reason: 'client_inactive' })

    await changeClientStatus(adminCtx(), clientId, 'active')
    const ok = await auth(credential.token)
    expect(ok.ok).toBe(true)
    expect(website.clientStatus).toBe('pending')
  })

  it('suspending needs a reason, stops search at once and pauses crawls', async () => {
    const clientId = await seedClient('Badco')
    const site = await seedWebsite('Badco site', 'https://badco.example', clientId)
    await overrideVerification(adminCtx(), site.projectId, 'Badco owns this domain (contract)')
    expect((await auth(site.secret)).ok).toBe(true)

    await expect(changeClientStatus(adminCtx(), clientId, 'suspended')).rejects.toMatchObject({ code: 'invalid_request' })
    const suspended = await changeClientStatus(adminCtx(), clientId, 'suspended', 'Invoice overdue')
    expect([suspended.status, suspended.statusReason]).toEqual(['suspended', 'Invoice overdue'])
    expect(await auth(site.secret)).toEqual({ ok: false, reason: 'client_inactive' })
    const jobs = await rawAs<{ state: string }>({ scope: 'platform' }, 'SELECT state FROM rag_crawl_jobs WHERE project_id = $1', [site.projectId])
    expect(jobs.map((j) => j.state)).toEqual(['paused'])
    const audit = await rawAs<{ details: { reason: string } }>({ scope: 'platform' }, `SELECT details FROM rag_audit_logs WHERE action = 'client.suspend' AND target_id = $1`, [clientId])
    expect(audit[0]!.details.reason).toBe('Invoice overdue')
  })

  it('deleting a client deletes its live websites with it; restoring brings back exactly those', async () => {
    const clientId = await seedClient('Twoco')
    const w1 = await seedWebsite('One', 'https://one.example', clientId)
    const w2 = await seedWebsite('Two', 'https://two.example', clientId)
    const w3 = await seedWebsite('Three', 'https://three.example', clientId)
    await softDeleteWebsite(adminCtx(), w3.projectId, { confirmName: 'Three', graceDays: 7 })

    await expect(softDeleteClient(adminCtx(), clientId, { confirmName: 'Wrong', graceDays: 7 })).rejects.toMatchObject({ code: 'invalid_request' })
    await softDeleteClient(adminCtx(), clientId, { confirmName: 'Twoco', graceDays: 7 })
    const states = async () =>
      Object.fromEntries(
        (await rawAs<{ name: string; status: string; deleted_with_client: boolean }>({ scope: 'platform' }, 'SELECT name, status, deleted_with_client FROM rag_websites WHERE client_id = $1', [clientId])).map((r) => [
          r.name,
          [r.status, r.deleted_with_client],
        ]),
      )
    expect(await states()).toEqual({ One: ['pending_deletion', true], Two: ['pending_deletion', true], Three: ['pending_deletion', false] })
    expect(await auth(w1.secret)).toEqual({ ok: false, reason: 'client_inactive' })

    await restoreDeletedClient(adminCtx(), clientId)
    expect(await states()).toEqual({ One: ['active', false], Two: ['active', false], Three: ['pending_deletion', false] })
    expect((await auth(w2.secret)).ok).toBe(true)
  })

  it('hard delete removes the client, every website and their rows; other clients untouched; audit kept', async () => {
    const gone = await seedClient('Goneco')
    const kept = await seedClient('Keptco')
    const g1 = await seedWebsite('G1', 'https://g1.example', gone)
    await seedWebsite('G2', 'https://g2.example', gone)
    const k1 = await seedWebsite('K1', 'https://k1.example', kept)
    await softDeleteClient(adminCtx(), gone, { confirmName: 'Goneco', graceDays: 0 })
    await rawAs({ scope: 'platform' }, `UPDATE rag_clients SET hard_delete_after = now() - interval '1 minute' WHERE client_id = $1`, [gone])

    const done = await purgeDeletedClients(systemCtx())
    expect(done).toEqual([{ clientId: gone, websites: 2 }])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_clients WHERE client_id = $1', [gone])).toEqual([])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_websites WHERE client_id = $1', [gone])).toEqual([])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_credentials WHERE project_id = $1', [g1.projectId])).toEqual([])
    expect((await auth(k1.secret)).ok).toBe(true)
    expect(await rawAs({ scope: 'platform' }, `SELECT 1 FROM rag_audit_logs WHERE action = 'client.hard_delete' AND target_id = $1`, [gone])).toHaveLength(1)
  })

  it('the purge re-checks each website: a live website under a deleted client is never wiped', async () => {
    const owner = await seedClient('Oddco')
    const live = await seedWebsite('Odd live', 'https://odd-live.example/', owner)
    await softDeleteClient(adminCtx(), owner, { confirmName: 'Oddco', graceDays: 0 })
    await rawAs({ scope: 'platform' }, `UPDATE rag_clients SET hard_delete_after = now() - interval '1 minute' WHERE client_id = $1`, [owner])
    // A broken invariant (a manual fix, a future endpoint): one website is live again.
    await rawAs({ scope: 'platform' }, `UPDATE rag_websites SET deleted_at = NULL, hard_delete_after = NULL, status = 'active' WHERE project_id = $1`, [live.projectId])
    expect(await purgeDeletedClients(systemCtx())).toEqual([])
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_credentials WHERE project_id = $1', [live.projectId])).toHaveLength(1)
    expect(await rawAs({ scope: 'platform' }, 'SELECT 1 FROM rag_clients WHERE client_id = $1', [owner])).toHaveLength(1)
  })

  it('client-level delete list covers every table with a client_id', async () => {
    const { rows } = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id' AND table_name LIKE 'rag\\_%'`,
    )
    const covered = new Set<string>([...CLIENT_TABLES_DELETE_ORDER, ...PROJECT_TABLES_DELETE_ORDER])
    for (const r of rows) expect(covered.has(r.table_name), r.table_name).toBe(true)
  })
})

describe('plan limits', () => {
  beforeEach(resetSchema)

  it('refuses a website over the limit, also when created concurrently', async () => {
    const clientId = await seedClient('Smallco', { overrides: { maxWebsites: 2 } })
    const results = await Promise.allSettled(
      ['a', 'b', 'c'].map((s) => createWebsite(adminCtx(), clientId, { name: s, websiteUrl: `https://${s}.smallco.example` }, publicResolver)),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'conflict' } })
  })

  it('a more generous plan lets the client add more', async () => {
    const clientId = await seedClient('Growco', { plan: 'starter', overrides: { maxWebsites: null } })
    await seedWebsite('S1', 'https://s1.example', clientId)
    await seedWebsite('S2', 'https://s2.example', clientId)
    await expect(seedWebsite('S3', 'https://s3.example', clientId)).rejects.toMatchObject({ code: 'conflict' })
    await updateClientDetails(adminCtx(), clientId, { planId: await planId('growth') })
    await expect(seedWebsite('S3', 'https://s3.example', clientId)).resolves.toBeTruthy()
  })

  it('keeps the recrawl interval and answer model within the plan', async () => {
    const clientId = await seedClient('Rulesco', { overrides: { minRecrawlHours: 24, allowedChatModels: ['gemini-x'] } })
    const site = await seedWebsite('Rules site', 'https://rules.example', clientId)
    await expect(updateWebsiteDetails(adminCtx(), site.projectId, { indexingConfig: { recrawlIntervalHours: 6 } }, publicResolver)).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(updateWebsiteDetails(adminCtx(), site.projectId, { indexingConfig: { recrawlIntervalHours: 0 } }, publicResolver)).resolves.toBeTruthy()
    await expect(updateWebsiteDetails(adminCtx(), site.projectId, { indexingConfig: { recrawlIntervalHours: 48 } }, publicResolver)).resolves.toBeTruthy()
    await expect(updateWebsiteDetails(adminCtx(), site.projectId, { aiConfig: { chatModel: 'gemini-y' } }, publicResolver)).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(updateWebsiteDetails(adminCtx(), site.projectId, { aiConfig: { chatModel: 'gemini-x' } }, publicResolver)).resolves.toBeTruthy()
  })

  it("caps a crawl's pages at the plan's limit", async () => {
    const clientId = await seedClient('Capco', { overrides: { maxPagesPerWebsite: 3 } })
    const site = await seedWebsite('Cap site', 'https://cap.example', clientId)
    await overrideVerification(adminCtx(), site.projectId, 'Capco owns this domain (contract)')
    const jobs = await rawAs<{ max_pages: number }>({ scope: 'platform' }, 'SELECT max_pages FROM rag_crawl_jobs WHERE project_id = $1', [site.projectId])
    expect(jobs).toEqual([{ max_pages: 3 }])
  })
})

describe('isolation with two clients of two websites each', () => {
  let x: string
  let y: string
  let x1: Awaited<ReturnType<typeof seedWebsite>>
  let x2: Awaited<ReturnType<typeof seedWebsite>>
  let y1: Awaited<ReturnType<typeof seedWebsite>>

  beforeEach(async () => {
    await resetSchema()
    x = await seedClient('X Corp')
    y = await seedClient('Y Corp')
    x1 = await seedWebsite('X one', 'https://x1.example', x)
    x2 = await seedWebsite('X two', 'https://x2.example', x)
    y1 = await seedWebsite('Y one', 'https://y1.example', y)
    await seedWebsite('Y two', 'https://y2.example', y)
  })

  it('a website sees only itself, not its sibling', async () => {
    expect(await rawAs<{ project_id: string }>({ scope: 'project', projectId: x1.projectId }, 'SELECT project_id FROM rag_websites')).toEqual([{ project_id: x1.projectId }])
    const creds = await withProjectTx(projectCtx(x1.projectId), listOwnCredentials)
    expect(creds.map((c) => c.projectId)).toEqual([x1.projectId])
    expect(await rawAs({ scope: 'project', projectId: x1.projectId }, 'SELECT 1 FROM rag_credentials WHERE project_id = $1', [x2.projectId])).toEqual([])
  })

  it('client rows stay hidden until client scope is opened, and then only its own client shows', async () => {
    expect(await rawAs({ scope: 'project', projectId: x1.projectId }, 'SELECT client_id FROM rag_clients')).toEqual([])
    const seen = await withProjectTx(projectCtx(x2.projectId), async (db) => {
      await ensureClientScope(db)
      return (await db.query<{ client_id: string }>('SELECT client_id FROM rag_clients')).rows.map((r) => r.client_id)
    })
    expect(seen).toEqual([x])
    expect((await withProjectTx(projectCtx(y1.projectId), getOwnClient))?.clientId).toBe(y)
    expect((await withProjectTx(projectCtx(x1.projectId), getOwnWebsite))).toMatchObject({ clientId: x, clientStatus: 'active' })
  })

  it('quota counters fail closed: without client scope (or for another client) they refuse instead of reading zero', async () => {
    const period = new Date().toISOString().slice(0, 7) + '-01'
    await expect(withProjectTx(projectCtx(x1.projectId), (db) => getClientUsage(db, x, period))).rejects.toThrow(/client scope/)
    await expect(
      withProjectTx(projectCtx(x1.projectId), async (db) => {
        await ensureClientScope(db)
        return getClientUsage(db, y, period)
      }),
    ).rejects.toThrow(/client scope/)
    const usage = await withProjectTx(projectCtx(x1.projectId), async (db) => {
      await ensureClientScope(db)
      return getClientUsage(db, x, period)
    })
    expect(usage.searches).toBe(0)
  })

  it("a website can't change any client row, nor write another client's counters", async () => {
    expect(await rawAs({ scope: 'project', projectId: x1.projectId, clientId: x }, `UPDATE rag_clients SET name = 'pwned' RETURNING 1`)).toEqual([])
    await expect(
      rawAs({ scope: 'project', projectId: x1.projectId, clientId: x }, `INSERT INTO rag_client_usage_counters (client_id, period) VALUES ($1, date_trunc('month', now())::date)`, [y]),
    ).rejects.toThrow(/row-level security/)
    expect(await rawAs({ scope: 'auth' }, `UPDATE rag_clients SET name = 'pwned' RETURNING 1`)).toEqual([])
  })

  it("a website's client can never be changed, even in platform scope", async () => {
    await expect(rawAs({ scope: 'platform' }, 'UPDATE rag_websites SET client_id = $1 WHERE project_id = $2', [y, x1.projectId])).rejects.toThrow(/cannot change/)
  })

  it("each website's credential resolves to that website only", async () => {
    const a = await auth(x1.secret)
    const b = await auth(x2.secret)
    expect(a.ok && a.ctx.projectId).toBe(x1.projectId)
    expect(b.ok && b.ctx.projectId).toBe(x2.projectId)
  })
})

describe('audit trail', () => {
  beforeEach(resetSchema)

  const entries = (where: string, values: unknown[]) =>
    rawAs<{ action: string; target_id: string; project_id: string | null; details: Record<string, unknown> }>(
      { scope: 'platform' },
      `SELECT action, target_id, project_id, details FROM rag_audit_logs WHERE ${where} ORDER BY id`,
      values,
    )

  it('keeps old and new values of scope, privacy and limit fields, and one row per website for client-wide changes', async () => {
    const owner = await seedClient('Trailco')
    const w1 = await seedWebsite('Trail one', 'https://trail-one.example/', owner)
    const w2 = await seedWebsite('Trail two', 'https://trail-two.example/', owner)

    await updateWebsiteDetails(adminCtx(), w1.projectId, { storeAnswers: true, includeSubdomains: true, name: 'Trail 1' }, publicResolver)
    const [upd] = await entries(`action = 'website.update' AND project_id = $1`, [w1.projectId])
    expect(upd!.details).toMatchObject({ changes: { storeAnswers: { from: false, to: true }, includeSubdomains: { from: false, to: true } } })
    expect(upd!.details.changes).not.toHaveProperty('name')

    await updateClientDetails(adminCtx(), owner, { monthlySearches: 1234 })
    const [cu] = await entries(`action = 'client.update' AND target_id = $1`, [owner])
    expect(cu!.details).toMatchObject({ changes: { monthlySearches: { to: 1234 } } })

    await changeClientStatus(adminCtx(), owner, 'suspended', 'Invoice overdue')
    expect((await entries(`action = 'website.client_suspended'`, [])).map((e) => e.project_id).sort()).toEqual([w1.projectId, w2.projectId].sort())
    await changeClientStatus(adminCtx(), owner, 'active')
    await softDeleteClient(adminCtx(), owner, { confirmName: 'Trailco', graceDays: 7 })
    expect((await entries(`action = 'website.delete_requested'`, [])).map((e) => e.project_id).sort()).toEqual([w1.projectId, w2.projectId].sort())
    await restoreDeletedClient(adminCtx(), owner)
    expect(await entries(`action = 'website.restore'`, [])).toHaveLength(2)
  })

  it('an override names the records it replaced', async () => {
    const w = await seedWebsite('Proofco', 'https://proof.example/')
    await overrideVerification(adminCtx(), w.projectId, 'Owner confirmed by phone, ticket 42')
    const [o] = await entries(`action = 'verification.override' AND project_id = $1`, [w.projectId])
    expect(o!.details.replaced).toEqual([expect.objectContaining({ method: expect.any(String), status: 'pending' })])
  })
})
