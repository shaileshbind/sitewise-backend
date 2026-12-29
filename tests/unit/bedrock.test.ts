import { describe, expect, it } from 'vitest'

import { createBedrockChat, createBedrockEmbedder, parseCohereEmbeddings, reportedInputTokens } from '@/rag/ai/bedrock'
import { ChatError, modelMatchesProvider } from '@/rag/ai/chat'
import { embedDocumentsWithUsage, embedQueryWithUsage, EmbeddingError } from '@/rag/ai/embeddings'
import { getAiEnv } from '@/rag/config/env'
import { ANSWER_JSON_SCHEMA } from '@/rag/retrieval/prompt'

const ok = (n: number, dims = 4) => Array.from({ length: n }, () => Array.from({ length: dims }, (_, i) => i + 1))

describe('Cohere Embed v4 on Bedrock', () => {
  it('uses search_document for chunks and search_query for questions, and normalises', async () => {
    const calls: { inputType: string; n: number }[] = []
    const e = createBedrockEmbedder({
      region: 'ap-south-1',
      model: 'global.cohere.embed-v4:0',
      dimensions: 4,
      embed: async ({ texts, inputType }) => (calls.push({ inputType, n: texts.length }), ok(texts.length)),
    })
    const docs = await e.embedDocuments([{ text: 'a' }, { text: 'b' }])
    const q = await e.embedQuery('q')
    expect(calls).toEqual([
      { inputType: 'search_document', n: 2 },
      { inputType: 'search_query', n: 1 },
    ])
    expect(Math.hypot(...docs[0]!)).toBeCloseTo(1)
    expect(q).toHaveLength(4)
    expect(e.modelVersion).toBe('global.cohere.embed-v4:0@4')
    expect(e.maxBatch).toBe(96)
  })

  it('passes on the token count Bedrock reports, and null (not a guess) when it reports none', async () => {
    const reporting = createBedrockEmbedder({
      region: 'ap-south-1',
      model: 'm',
      dimensions: 4,
      embed: async ({ texts }) => ({ embeddings: ok(texts.length), inputTokens: 7 * texts.length }),
    })
    expect((await embedDocumentsWithUsage(reporting, [{ text: 'a' }, { text: 'b' }])).inputTokens).toBe(14)
    expect((await embedQueryWithUsage(reporting, 'q')).inputTokens).toBe(7)
    const silent = createBedrockEmbedder({ region: 'ap-south-1', model: 'm', dimensions: 4, embed: async ({ texts }) => ok(texts.length) })
    expect((await embedQueryWithUsage(silent, 'q')).inputTokens).toBeNull()

    expect(reportedInputTokens({ 'x-amzn-bedrock-input-token-count': '7' })).toBe(7)
    for (const odd of [undefined, {}, { 'x-amzn-bedrock-input-token-count': '' }, { 'x-amzn-bedrock-input-token-count': '-1' }, { 'x-amzn-bedrock-input-token-count': '1e9' }])
      expect(reportedInputTokens(odd)).toBeNull()
  })

  it('reads both response shapes', () => {
    expect(parseCohereEmbeddings({ embeddings: { float: [[1, 2]] } })).toEqual([[1, 2]])
    expect(parseCohereEmbeddings({ embeddings: [[3, 4]] })).toEqual([[3, 4]])
    expect(() => parseCohereEmbeddings({ id: 'x' })).toThrow(EmbeddingError)
  })

  it('retries throttling and 5xx, then succeeds', async () => {
    let n = 0
    const e = createBedrockEmbedder({
      region: 'ap-south-1',
      model: 'm',
      dimensions: 4,
      baseDelayMs: 1,
      embed: async ({ texts }) => {
        n++
        if (n === 1) throw Object.assign(new Error('Too many requests'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } })
        if (n === 2) throw Object.assign(new Error('boom'), { name: 'ServiceUnavailableException', $metadata: { httpStatusCode: 503 } })
        return ok(texts.length)
      },
    })
    expect(await e.embedDocuments([{ text: 'x' }])).toHaveLength(1)
    expect(n).toBe(3)
  })

  it('does not retry access errors, and never echoes the AWS message (it can name the account or role)', async () => {
    let n = 0
    const e = createBedrockEmbedder({
      region: 'ap-south-1',
      model: 'm',
      dimensions: 4,
      baseDelayMs: 1,
      embed: async () => {
        n++
        throw Object.assign(new Error('User arn:aws:sts::123456789012:assumed-role/x is not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } })
      },
    })
    const err = await e.embedDocuments([{ text: 'x' }]).catch((x: unknown) => x)
    expect(err).toBeInstanceOf(EmbeddingError)
    expect((err as EmbeddingError).retryable).toBe(false)
    expect((err as Error).message).toBe('embedding provider returned HTTP 403 (AccessDeniedException)')
    expect(n).toBe(1)
  })

  it('a stalled question is given up on quickly and tried again; one that never answers fails instead of hanging', async () => {
    const stalling = (stalls: number) => {
      const calls = { n: 0 }
      const e = createBedrockEmbedder({
        region: 'ap-south-1',
        model: 'm',
        dimensions: 4,
        baseDelayMs: 1,
        queryTimeoutsMs: [20, 20, 20],
        embed: ({ texts, signal }) =>
          ++calls.n <= stalls ? new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('Request aborted')))) : Promise.resolve(ok(texts.length)),
      })
      return { e, calls }
    }
    const once = stalling(1)
    expect(await once.e.embedQuery('q')).toHaveLength(4)
    expect(once.calls.n).toBe(2)
    const always = stalling(99)
    const err = await always.e.embedQuery('q').catch((x: unknown) => x)
    expect(err).toBeInstanceOf(EmbeddingError)
    expect((err as EmbeddingError).retryable).toBe(true)
    expect(always.calls.n).toBe(3)
  })

  it('a caller that has gone away is not retried', async () => {
    let n = 0
    const gone = new AbortController()
    const e = createBedrockEmbedder({
      region: 'ap-south-1',
      model: 'm',
      dimensions: 4,
      baseDelayMs: 1,
      embed: async () => {
        n++
        gone.abort()
        throw new Error('Request aborted')
      },
    })
    await expect(e.embedQuery('q', gone.signal)).rejects.toThrow('aborted')
    expect(n).toBe(1)
  })

  it('rejects vectors of the wrong size', async () => {
    const e = createBedrockEmbedder({ region: 'ap-south-1', model: 'm', dimensions: 4, embed: async ({ texts }) => ok(texts.length, 3) })
    await expect(e.embedQuery('q')).rejects.toThrow(/expected 4/)
  })
})

describe('Claude on Bedrock', () => {
  const usage = { input_tokens: 120, output_tokens: 30 } as never

  it('sends the system rules, a closed JSON schema and low effort, without temperature; returns token usage', async () => {
    const seen: unknown[] = []
    const chat = createBedrockChat({
      region: 'ap-south-1',
      model: 'global.anthropic.claude-haiku-5-5',
      create: async (params) => (seen.push(params), { content: [{ type: 'text', text: '{"answerable":false,"answer":"","cited_ids":[]}', citations: null }], stop_reason: 'end_turn', usage }),
    })
    const r = await chat.generate({ system: 'RULES', user: 'U', temperature: 0.2, maxOutputTokens: 1024, jsonSchema: ANSWER_JSON_SCHEMA })
    expect(r).toEqual({ text: '{"answerable":false,"answer":"","cited_ids":[]}', promptTokens: 120, completionTokens: 30 })
    expect(seen).toEqual([
      {
        model: 'global.anthropic.claude-haiku-5-5',
        max_tokens: 1024,
        system: 'RULES',
        messages: [{ role: 'user', content: 'U' }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema: { ...ANSWER_JSON_SCHEMA, additionalProperties: false } } },
      },
    ])
    expect(chat.provider).toBe('bedrock')
  })

  it('turns refusals and truncated output into non-retryable errors that still carry the billed tokens', async () => {
    for (const stop_reason of ['refusal', 'max_tokens'] as const) {
      const chat = createBedrockChat({ region: 'ap-south-1', model: 'm', create: async () => ({ content: [], stop_reason, usage }) })
      const err = await chat.generate({ system: '', user: '', temperature: 0, maxOutputTokens: 10, jsonSchema: {} }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ChatError)
      expect((err as ChatError).retryable).toBe(false)
      expect((err as ChatError).usage).toEqual({ promptTokens: 120, completionTokens: 30 })
    }
  })

  it('keeps only the status of provider errors', async () => {
    const chat = createBedrockChat({ region: 'ap-south-1', model: 'm', create: () => Promise.reject(Object.assign(new Error('arn:aws:iam::123456789012:role/x denied'), { status: 403 })) })
    const err = await chat.generate({ system: '', user: '', temperature: 0, maxOutputTokens: 10, jsonSchema: {} }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ChatError)
    expect((err as Error).message).toBe('generation provider returned HTTP 403')
    expect((err as ChatError).retryable).toBe(false)
  })
})

describe('provider configuration', () => {
  it('defaults to Bedrock in ap-south-1 with Claude Haiku 5.5 and needs no key', () => {
    const env = getAiEnv({})
    expect(env.AI_PROVIDER).toBe('bedrock')
    expect(env.AWS_REGION).toBe('ap-south-1')
    expect(env.BEDROCK_CHAT_MODEL).toBe('global.anthropic.claude-haiku-5-5')
  })

  it('requires the Gemini key only when Gemini is used for answers or embeddings', () => {
    expect(() => getAiEnv({ AI_PROVIDER: 'gemini', AI_ANSWER_PROVIDER: 'bedrock', AI_EMBEDDING_PROVIDER: 'bedrock' })).not.toThrow()
    expect(() => getAiEnv({ AI_ANSWER_PROVIDER: 'gemini' })).toThrow(/GEMINI_API_KEY.*AI_ANSWER_PROVIDER/)
    expect(() => getAiEnv({ AI_EMBEDDING_PROVIDER: 'gemini' })).toThrow(/GEMINI_API_KEY.*AI_EMBEDDING_PROVIDER/)
    expect(() => getAiEnv({ AWS_REGION: 'mumbai' })).toThrow(/AWS_REGION/)
  })

  it('ignores a saved chat model that belongs to another provider', () => {
    expect(modelMatchesProvider('bedrock', 'global.anthropic.claude-sonnet-5-5')).toBe(true)
    expect(modelMatchesProvider('bedrock', 'gemini-3.5-flash')).toBe(false)
    expect(modelMatchesProvider('gemini', 'global.anthropic.claude-haiku-5-5')).toBe(false)
  })
})
