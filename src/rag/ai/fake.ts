import { createHash } from 'node:crypto'

import { checkVector, type EmbeddingProvider } from './embeddings'

/**
 * Deterministic embedding provider for tests: a hashed bag of words, so texts sharing words are close in cosine
 * space. Never available outside tests (see ai/registry.ts).
 */
export function createFakeEmbedder(opts: { dimensions: number; model?: string; onCall?: (n: number) => void }): EmbeddingProvider {
  const vectorFor = (text: string) => {
    const v = new Array<number>(opts.dimensions).fill(0)
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ['empty']
    for (const w of words) {
      const h = createHash('sha256').update(w).digest()
      v[h.readUInt32BE(0) % opts.dimensions]! += h[4]! & 1 ? 1 : -1
      v[h.readUInt32BE(5) % opts.dimensions]! += 0.5
    }
    if (!v.some((x) => x !== 0)) v[0] = 1
    return checkVector(v, opts.dimensions)
  }
  const model = opts.model ?? `fake-embedding-${opts.dimensions}`
  return {
    provider: 'fake',
    model,
    dimensions: opts.dimensions,
    modelVersion: `${model}@${opts.dimensions}`,
    maxBatch: 50,
    maxBatchTokens: 12_000,
    async embedDocuments(inputs) {
      opts.onCall?.(inputs.length)
      return inputs.map((i) => vectorFor(i.text))
    },
    async embedQuery(text) {
      opts.onCall?.(1)
      return vectorFor(text)
    },
  }
}
