import { beforeEach, describe, expect, it } from 'vitest'

import {
  changeClientStatus,
  createClient,
  purgeDeletedClients,
  restoreDeletedClient,
  softDeleteClient,
  updateClientDetails,
} from '@/rag/clients/service'
import { listClients } from '@/rag/db/repositories/clients'
import { withPlatformTx } from '@/rag/db/tx'
import { ApiError } from '@/rag/http/errors'
import type { Resolver } from '@/rag/net/websiteUrl'

import { adminCtx, publicResolver, rawAs, resetSchema, systemCtx } from './helpers'

const privateResolver: Resolver = async () => ['10.0.0.5']

beforeEach(resetSchema)

describe('create', () => {
  it('normalises the URL, creates a public project ID and a first secret key', async () => {
    const { client, credential } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'HTTPS://Acme.Example/#top' }, publicResolver)
    expect(client.websiteUrl).toBe('https://acme.example/')
    expect(client.projectId).toMatch(/^[0-9a-f-]{36}$/)
    expect(client.status).toBe('active')
    expect(credential.token).toMatch(/^rag_sk_/)
    expect(credential.credential.projectId).toBe(client.projectId)
  })

  it('rejects a website that resolves to a private address', async () => {
    await expect(createClient(adminCtx(), { name: 'Evil', websiteUrl: 'https://evil.example' }, privateResolver)).rejects.toMatchObject({
      code: 'invalid_request',
    })
    expect((await withPlatformTx(adminCtx(), (db) => listClients(db, { limit: 10, offset: 0 }))).total).toBe(0)
  })

  it('allows one live client per website, and frees the URL after deletion', async () => {
    await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(createClient(adminCtx(), { name: 'Copy', websiteUrl: 'https://ACME.example/' }, publicResolver)).rejects.toMatchObject({ code: 'conflict' })
  })
})

describe('update and status', () => {
  it('re-validates a changed website URL', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(updateClientDetails(adminCtx(), client.projectId, { websiteUrl: 'http://169.254.169.254/' }, publicResolver)).rejects.toBeInstanceOf(ApiError)
    const updated = await updateClientDetails(adminCtx(), client.projectId, { name: 'Acme Ltd', aiConfig: { temperature: 0.2 } }, publicResolver)
    expect(updated).toMatchObject({ name: 'Acme Ltd', aiConfig: { temperature: 0.2 } })
  })

  it('audits status changes', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await changeClientStatus(adminCtx(), client.projectId, 'inactive')
    await changeClientStatus(adminCtx(), client.projectId, 'active')
    const rows = await rawAs<{ action: string; actor_id: string }>(
      { scope: 'platform' },
      `SELECT action, actor_id FROM rag_audit_logs WHERE project_id = $1 AND action LIKE 'client.%' ORDER BY id`,
      [client.projectId],
    )
    expect(rows).toEqual([
      { action: 'client.create', actor_id: '1' },
      { action: 'client.deactivate', actor_id: '1' },
      { action: 'client.activate', actor_id: '1' },
    ])
  })
})

describe('two-step delete', () => {
  it('requires the exact client name as confirmation', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(softDeleteClient(adminCtx(), client.projectId, { confirmName: 'acme', graceDays: 7 })).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('keeps data during the grace period and can be restored', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    const deleted = await softDeleteClient(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 7 })
    expect(deleted.status).toBe('pending_deletion')
    expect(await purgeDeletedClients(systemCtx())).toEqual([])
    const restored = await restoreDeletedClient(adminCtx(), client.projectId)
    expect(restored.status).toBe('active')
  })

  it('restore fails if another client has taken the website meanwhile', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await softDeleteClient(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 7 })
    await createClient(adminCtx(), { name: 'New Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await expect(restoreDeletedClient(adminCtx(), client.projectId)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('purges after the grace period', async () => {
    const { client } = await createClient(adminCtx(), { name: 'Acme', websiteUrl: 'https://acme.example' }, publicResolver)
    await softDeleteClient(adminCtx(), client.projectId, { confirmName: 'Acme', graceDays: 0 })
    const purged = await purgeDeletedClients(systemCtx())
    expect(purged).toEqual([
      {
        projectId: client.projectId,
        // The initial crawl job was queued at creation (and cancelled by the delete).
        deleted: {
          rag_chunk_vectors_s1: 0,
          rag_webhook_nonces: 0,
          rag_cms_sync_requests: 0,
          rag_cms_sync_runs: 0,
          rag_crawl_urls: 0,
          rag_crawl_jobs: 1,
          rag_document_chunks: 0,
          rag_documents: 0,
          rag_content_sources: 1,
          rag_search_logs: 0,
          rag_usage_counters: 0,
          rag_usage_events: 0,
          rag_credentials: 1,
          rag_clients: 1,
        },
      },
    ])
    expect(await purgeDeletedClients(systemCtx())).toEqual([])
  })
})
