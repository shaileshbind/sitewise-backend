import { beforeEach, describe, expect, it } from 'vitest'

import {
  changeWebsiteStatus,
  createWebsite,
  purgeDeletedWebsites,
  restoreDeletedWebsite,
  softDeleteWebsite,
  updateWebsiteDetails,
} from '@/rag/websites/service'
import { listWebsites } from '@/rag/db/repositories/websites'
import { withPlatformTx } from '@/rag/db/tx'
import { ApiError } from '@/rag/http/errors'
import type { Resolver } from '@/rag/net/websiteUrl'

import { adminCtx, publicResolver, rawAs, resetSchema, systemCtx, seedClient } from './helpers'

const privateResolver: Resolver = async () => ['10.0.0.5']

beforeEach(resetSchema)

describe('create', () => {
  it('normalises the URL, creates a public project ID and a first secret key', async () => {
    const { website: client, credential } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'HTTPS://Acme.Example/#top' }, publicResolver)
    expect(client.websiteUrl).toBe('https://acme.example/')
    expect(client.projectId).toMatch(/^[0-9a-f-]{36}$/)
    expect(client.status).toBe('active')
    expect(credential.token).toMatch(/^rag_sk_/)
    expect(credential.credential.projectId).toBe(client.projectId)
  })

  it('rejects a website that resolves to a private address', async () => {
    await expect(createWebsite(adminCtx(), await seedClient(), { name: 'Evil', websiteUrl: 'https://evil.example' }, privateResolver)).rejects.toMatchObject({
      code: 'invalid_request',
    })
    expect((await withPlatformTx(adminCtx(), (db) => listWebsites(db, { limit: 10, offset: 0 }))).total).toBe(0)
  })

  it('allows one live client per website, and frees the URL after deletion', async () => {
    await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(createWebsite(adminCtx(), await seedClient(), { name: 'Copy', websiteUrl: 'https://ACME.example/' }, publicResolver)).rejects.toMatchObject({ code: 'conflict' })
  })
})

describe('update and status', () => {
  it('re-validates a changed website URL', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(updateWebsiteDetails(adminCtx(), client.projectId, { websiteUrl: 'http://169.254.169.254/' }, publicResolver)).rejects.toBeInstanceOf(ApiError)
    const updated = await updateWebsiteDetails(adminCtx(), client.projectId, { name: 'Acme Ltd', aiConfig: { temperature: 0.2 } }, publicResolver)
    expect(updated).toMatchObject({ name: 'Acme Ltd', aiConfig: { temperature: 0.2 } })
  })

  it('audits status changes', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await changeWebsiteStatus(adminCtx(), client.projectId, 'inactive')
    await changeWebsiteStatus(adminCtx(), client.projectId, 'active')
    const rows = await rawAs<{ action: string; actor_id: string }>(
      { scope: 'platform' },
      `SELECT action, actor_id FROM rag_audit_logs WHERE project_id = $1 AND action LIKE 'website.%' ORDER BY id`,
      [client.projectId],
    )
    expect(rows).toEqual([
      { action: 'website.create', actor_id: '1' },
      { action: 'website.deactivate', actor_id: '1' },
      { action: 'website.activate', actor_id: '1' },
    ])
  })
})

describe('two-step delete', () => {
  it('requires the exact client name as confirmation', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(softDeleteWebsite(adminCtx(), client.projectId, { confirmName: 'acme', graceDays: 7 })).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('keeps data during the grace period and can be restored', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    const deleted = await softDeleteWebsite(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 7 })
    expect(deleted.status).toBe('pending_deletion')
    expect(await purgeDeletedWebsites(systemCtx())).toEqual([])
    const restored = await restoreDeletedWebsite(adminCtx(), client.projectId)
    expect(restored.status).toBe('active')
  })

  it('restore fails if another client has taken the website meanwhile', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await softDeleteWebsite(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 7 })
    await createWebsite(adminCtx(), await seedClient(), { name: 'New Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(restoreDeletedWebsite(adminCtx(), client.projectId)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('purges after the grace period', async () => {
    const { website: client } = await createWebsite(adminCtx(), await seedClient(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await softDeleteWebsite(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 0 })
    const purged = await purgeDeletedWebsites(systemCtx())
    expect(purged).toEqual([
      {
        projectId: client.projectId,
        // No crawl yet (the domain was never verified); its pending verification goes with it.
        deleted: {
          rag_page_refresh_requests: 0,
          rag_domain_verifications: 1,
          rag_chunk_vectors_s1: 0,
          rag_chunk_vectors_s2: 0,
          rag_webhook_nonces: 0,
          rag_cms_sync_requests: 0,
          rag_cms_sync_runs: 0,
          rag_crawl_urls: 0,
          rag_crawl_jobs: 0,
          rag_document_chunks: 0,
          rag_document_versions: 0,
          rag_documents: 0,
          rag_content_sources: 0,
          rag_search_feedback: 0,
          rag_search_logs: 0,
          rag_usage_counters: 0,
          rag_usage_events: 0,
          rag_usage_daily: 0,
          rag_search_daily: 0,
          rag_credentials: 1,
          rag_websites: 1,
        },
      },
    ])
    expect(await purgeDeletedWebsites(systemCtx())).toEqual([])
  })
})
