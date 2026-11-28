import { describe, expect, it } from 'vitest'

import { embedBudgetFromEnv } from '@/rag/ai/budget'
import { checkVector, EmbeddingError } from '@/rag/ai/embeddings'
import { createGeminiEmbedder } from '@/rag/ai/gemini'
import { chunkDocument, estimateTokens } from '@/rag/chunking/chunker'

const para = (topic: string, sentences: number) =>
  Array.from({ length: sentences }, (_, i) => `${topic} sentence number ${i + 1} explains one more detail about the subject in plain words.`).join(' ')

describe('chunker', () => {
  it('keeps the heading path as context and never mixes sections', () => {
    const body = ['# Products', '## Widgets', para('Widgets', 3), '## Gadgets', para('Gadgets', 3)].join('\n\n')
    const chunks = chunkDocument({ title: 'Acme', body })
    expect(chunks.map((c) => c.headingContext)).toEqual(['Acme > Products > Widgets', 'Acme > Products > Gadgets'])
    expect(chunks[0]!.content).not.toContain('Gadgets')
    expect(chunks[0]!.embedText.startsWith('Acme > Products > Widgets\n\n')).toBe(true)
  })

  it('respects the size limits and overlaps neighbouring chunks within a section', () => {
    const body = ['## Long section', para('Alpha', 40)].join('\n\n')
    const chunks = chunkDocument({ title: null, body })
    expect(chunks.length).toBeGreaterThan(2)
    for (const c of chunks) expect(estimateTokens(c.content)).toBeLessThanOrEqual(512)
    // The start of each later chunk repeats the end of the previous one.
    for (let i = 1; i < chunks.length; i++) {
      const firstSentence = chunks[i]!.content.split('. ')[0]!
      expect(chunks[i - 1]!.content).toContain(firstSentence)
    }
  })

  it('keeps tables whole when they fit, and repeats the header when they must be split', () => {
    const small = 'Size | Price\nS | $10\nM | $15'
    expect(chunkDocument({ title: null, body: `## Prices\n\n${small}` })[0]!.content).toBe(small)

    const rows = Array.from({ length: 120 }, (_, i) => `Model ${i} with a fairly descriptive name | $${i}.00 | in stock at the main warehouse`)
    const big = ['Model | Price | Availability', ...rows].join('\n')
    const chunks = chunkDocument({ title: null, body: big })
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(c.content.startsWith('Model | Price | Availability\n')).toBe(true)
  })

  it('splits long lists by item, never mid-item', () => {
    const items = Array.from({ length: 80 }, (_, i) => `- Feature ${i}: a short explanation of what this feature does for the customer`).join('\n')
    const chunks = chunkDocument({ title: null, body: items })
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) for (const line of c.content.split('\n').filter((l) => l.startsWith('- '))) expect(line).toMatch(/^- Feature \d+: .+customer$/)
  })

  it('merges a tiny trailing chunk and is deterministic', () => {
    const body = `${para('Main', 30)}\n\nThe end.`
    const a = chunkDocument({ title: 'T', body })
    const b = chunkDocument({ title: 'T', body })
    expect(a.map((c) => c.contentHash.toString('hex'))).toEqual(b.map((c) => c.contentHash.toString('hex')))
    expect(a.at(-1)!.content.endsWith('The end.')).toBe(true)
    expect(estimateTokens(a.at(-1)!.content)).toBeGreaterThan(40)
  })

  it('splits a single giant run-on sentence', () => {
    const chunks = chunkDocument({ title: null, body: 'word '.repeat(5000) })
    for (const c of chunks) expect(estimateTokens(c.content)).toBeLessThanOrEqual(512)
  })

  it('estimates CJK text at about one token per character', () => {
    expect(estimateTokens('日本語のテキスト')).toBe(8)
    expect(estimateTokens('abcd efgh ij')).toBe(4)
    expect(chunkDocument({ title: null, body: '' })).toEqual([])
  })
})

describe('vector checks', () => {
  it('normalises and validates every vector', () => {
    const v = checkVector([3, 4], 2)
    expect(v[0]).toBeCloseTo(0.6)
    expect(v[1]).toBeCloseTo(0.8)
    expect(() => checkVector([1, 2, 3], 2)).toThrow(/3 dimensions, expected 2/)
    expect(() => checkVector([1, Number.NaN], 2)).toThrow(/non-finite/)
    expect(() => checkVector([0, 0], 2)).toThrow(/all zeros/)
    expect(() => checkVector(undefined, 2)).toThrow(/no dimensions/)
  })
})

describe('Gemini embedder', () => {
  const ok = (n: number, dims = 4) => Array.from({ length: n }, () => Array.from({ length: dims }, (_, i) => i + 1))

  it('uses document and query task types with the configured size, and normalises', async () => {
    const calls: { taskType: string; n: number }[] = []
    const e = createGeminiEmbedder({ apiKey: 'k', model: 'gemini-embedding-001', dimensions: 4, embed: async ({ texts, taskType }) => (calls.push({ taskType, n: texts.length }), ok(texts.length)) })
    const docs = await e.embedDocuments([{ text: 'a' }, { text: 'b' }])
    const q = await e.embedQuery('q')
    expect(calls).toEqual([
      { taskType: 'RETRIEVAL_DOCUMENT', n: 2 },
      { taskType: 'RETRIEVAL_QUERY', n: 1 },
    ])
    expect(Math.hypot(...docs[0]!)).toBeCloseTo(1)
    expect(q).toHaveLength(4)
    expect(e.modelVersion).toBe('gemini-embedding-001@4')
  })

  it('retries 429 and 5xx with backoff, then succeeds', async () => {
    let n = 0
    const e = createGeminiEmbedder({
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
      baseDelayMs: 1,
      embed: async ({ texts }) => {
        n++
        if (n === 1) throw Object.assign(new Error('rate'), { status: 429 })
        if (n === 2) throw Object.assign(new Error('boom'), { status: 503 })
        return ok(texts.length)
      },
    })
    expect(await e.embedDocuments([{ text: 'x' }])).toHaveLength(1)
    expect(n).toBe(3)
  })

  it('does not retry client errors, and never echoes the provider message', async () => {
    let n = 0
    const e = createGeminiEmbedder({
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
      baseDelayMs: 1,
      embed: async () => {
        n++
        throw Object.assign(new Error('API key AIza-secret-123 not valid'), { status: 400 })
      },
    })
    const err = await e.embedDocuments([{ text: 'x' }]).catch((x: unknown) => x)
    expect(err).toBeInstanceOf(EmbeddingError)
    expect((err as EmbeddingError).message).toBe('embedding provider returned HTTP 400')
    expect((err as EmbeddingError).retryable).toBe(false)
    expect(n).toBe(1)
  })

  it('rejects wrong dimensions and wrong counts without retrying', async () => {
    const wrongDims = createGeminiEmbedder({ apiKey: 'k', model: 'm', dimensions: 4, embed: async ({ texts }) => ok(texts.length, 3) })
    await expect(wrongDims.embedDocuments([{ text: 'x' }])).rejects.toThrow(/3 dimensions, expected 4/)
    const wrongCount = createGeminiEmbedder({ apiKey: 'k', model: 'm', dimensions: 4, embed: async () => ok(1) })
    await expect(wrongCount.embedDocuments([{ text: 'x' }, { text: 'y' }])).rejects.toThrow(/expected 2 embeddings, got 1/)
  })
})

describe('embedding budget settings', () => {
  it('defaults to the Bedrock Cohere quota with headroom and accepts overrides', () => {
    expect(embedBudgetFromEnv({})).toEqual({ requestsPerMinute: 1500, tokensPerMinute: 240_000, requestsPerDay: 50_000 })
    expect(embedBudgetFromEnv({ AI_EMBED_RPM: '3000', AI_EMBED_TPM: '1000000', AI_EMBED_RPD: '' })).toEqual({ requestsPerMinute: 3000, tokensPerMinute: 1_000_000, requestsPerDay: 50_000 })
    expect(() => embedBudgetFromEnv({ AI_EMBED_RPM: '0' })).toThrow()
  })
})
