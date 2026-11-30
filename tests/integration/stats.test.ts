import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { websiteUsage, platformOverview, tokenPrices } from '@/rag/db/repositories/stats'
import { withPlatformTx } from '@/rag/db/tx'

import { adminCtx, rawAs, resetSchema, seedWebsite } from './helpers'

/** Dashboard figures: counts across clients, and usage that stays per client. */

let A: string
let B: string

beforeAll(async () => {
  await resetSchema()
  A = (await seedWebsite('Stats A', 'https://stats-a.example/')).projectId
  B = (await seedWebsite('Stats B', 'https://stats-b.example/')).projectId
  const insert = `INSERT INTO rag_usage_events (project_id, kind, provider, model, requests, input_tokens, output_tokens) VALUES ($1, $2, 'gemini', 'm', $3, $4, $5)`
  await rawAs({ scope: 'platform' }, insert, [A, 'embed_document', 3, 3000, 0])
  await rawAs({ scope: 'platform' }, insert, [A, 'generate', 1, 1000, 200])
  await rawAs({ scope: 'platform' }, insert, [B, 'generate', 2, 500, 100])
  // Last month's usage is not this month's.
  await rawAs({ scope: 'platform' }, `INSERT INTO rag_usage_events (project_id, kind, provider, model, input_tokens, created_at) VALUES ($1, 'generate', 'gemini', 'm', 99999, now() - interval '40 days')`, [A])
})

afterEach(() => vi.unstubAllEnvs())

describe('platformOverview', () => {
  it('counts clients, keys and this month’s usage across every client', async () => {
    const o = await withPlatformTx(adminCtx(), (db) => platformOverview(db))
    expect(o.clients).toMatchObject({ total: 2, active: 2, inactive: 0, pending_deletion: 0 })
    expect(o.websites).toMatchObject({ total: 2, active: 2, inactive: 0, pending_deletion: 0 })
    expect(o.activeCredentials).toBe(2)
    expect(o.documents).toEqual({ total: 0, indexed: 0, pending: 0, failed: 0 })
    expect(o.usage).toMatchObject({ requests: 6, inputTokens: 4500, outputTokens: 300, estimatedCostUsd: 0 })
    expect(o.usage.byKind.generate).toEqual({ requests: 3, inputTokens: 1500, outputTokens: 300, estimatedInputTokens: 0 })
  })
})

describe('websiteUsage', () => {
  it('reports only the requested client', async () => {
    const a = await withPlatformTx(adminCtx(), (db) => websiteUsage(db, A))
    expect(a.usage).toMatchObject({ requests: 4, inputTokens: 4000, outputTokens: 200 })
    const b = await withPlatformTx(adminCtx(), (db) => websiteUsage(db, B))
    expect(b.usage).toMatchObject({ requests: 2, inputTokens: 500, outputTokens: 100 })
    expect(b.usage.byKind.embed_document).toBeUndefined()
  })

  it('estimates cost from the configured prices', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '0.5')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '2')
    const a = await withPlatformTx(adminCtx(), (db) => websiteUsage(db, A))
    expect(a.usage.estimatedCostUsd).toBeCloseTo((4000 * 0.5 + 200 * 2) / 1e6, 10)
  })

  it('keeps estimated tokens apart, and prices a model from its own price row when one applies', async () => {
    vi.stubEnv('AI_PRICE_INPUT_PER_1M', '0.5')
    vi.stubEnv('AI_PRICE_OUTPUT_PER_1M', '2')
    await rawAs(
      { scope: 'platform' },
      `INSERT INTO rag_usage_events (project_id, kind, provider, model, requests, input_tokens, estimated_input_tokens, via) VALUES ($1, 'embed_query', 'bedrock', 'emb', 1, NULL, 1000, 'secret')`,
      [B],
    )
    await rawAs(
      { scope: 'platform' },
      `INSERT INTO rag_model_prices (provider, model, effective_from, input_usd_per_1m, output_usd_per_1m, created_by) VALUES ('bedrock', 'emb', DATE '2020-01-01', 0.12, 0, 'test')`,
    )
    const b = await withPlatformTx(adminCtx(), (db) => websiteUsage(db, B))
    expect(b.usage).toMatchObject({ requests: 3, inputTokens: 500, estimatedInputTokens: 1000 })
    expect(b.usage.byKind.embed_query).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0, estimatedInputTokens: 1000 })
    // 500 in and 100 out at the fallback prices, 1000 estimated at the model's own price.
    expect(b.usage.estimatedCostUsd).toBeCloseTo((500 * 0.5 + 100 * 2 + 1000 * 0.12) / 1e6, 10)
  })
})

describe('tokenPrices', () => {
  it('defaults to zero and rejects nonsense', () => {
    expect(tokenPrices({})).toEqual({ inputPer1M: 0, outputPer1M: 0 })
    expect(() => tokenPrices({ AI_PRICE_INPUT_PER_1M: '-1' })).toThrow()
  })
})
