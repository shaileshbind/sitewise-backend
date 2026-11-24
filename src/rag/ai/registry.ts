import { getAiEnv, getCoreEnv } from '../config/env'
import type { EmbeddingProvider } from './embeddings'
import { createFakeEmbedder } from './fake'
import { createGeminiEmbedder } from './gemini'

/**
 * Embedding providers per embedding space. Space rows name the provider and model; the active provider's key comes
 * from the environment (validated only here, the first time AI work runs, so the platform starts without one).
 */

export type SpaceInfo = { id: number; provider: string; model: string; dimensions: number; modelVersion: string; tableName: string }

export class ProviderUnavailableError extends Error {
  override name = 'ProviderUnavailableError'
}

type Factory = (space: SpaceInfo) => EmbeddingProvider
const overrides = new Map<string, Factory>()

/** Tests register a provider (e.g. 'fake'); production never calls this. */
export function registerEmbeddingProvider(provider: string, factory: Factory): void {
  if (getCoreEnv().NODE_ENV === 'production') throw new Error('provider overrides are for tests only')
  overrides.set(provider, factory)
}

export function clearEmbeddingProviders(): void {
  overrides.clear()
}

export function embeddingProviderFor(space: SpaceInfo): EmbeddingProvider {
  const override = overrides.get(space.provider)
  if (override) return override(space)
  if (space.provider === 'fake') {
    if (getCoreEnv().NODE_ENV === 'production') throw new ProviderUnavailableError('the fake provider is not available in production')
    return createFakeEmbedder({ dimensions: space.dimensions, model: space.model })
  }
  if (space.provider === 'gemini') {
    let env
    try {
      env = getAiEnv()
    } catch {
      throw new ProviderUnavailableError('GEMINI_API_KEY is not configured')
    }
    if (!env.GEMINI_API_KEY) throw new ProviderUnavailableError('GEMINI_API_KEY is not configured')
    return createGeminiEmbedder({ apiKey: env.GEMINI_API_KEY, model: space.model, dimensions: space.dimensions })
  }
  throw new ProviderUnavailableError(`no embedding provider "${space.provider}"`)
}

/** Whether a provider can run right now (used to hold indexing back instead of failing documents). */
export function providerAvailable(space: SpaceInfo): boolean {
  try {
    embeddingProviderFor(space)
    return true
  } catch {
    return false
  }
}
