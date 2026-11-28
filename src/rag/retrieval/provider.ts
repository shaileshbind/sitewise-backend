import type { SpaceInfo } from '../ai/registry'
import type { ProjectDb } from '../db/tx'
import { hybridSearch, type HybridParams, type RetrievedChunk } from './hybrid'

/**
 * Where retrieval happens (PLAN_V2 §8). Today one implementation: PostgreSQL + pgvector with hybrid vector and
 * full-text search, filtered by website inside the SQL and by row-level security. Another store (e.g. RushDB,
 * optional Phase 12) would implement the same contract and must keep the same isolation guarantee: it may only ever
 * return chunks of the context website's live generation.
 */
export interface SearchProvider {
  readonly name: string
  search(db: ProjectDb, space: SpaceInfo, queryVector: number[], queryText: string, params: HybridParams): Promise<RetrievedChunk[]>
}

export const pgHybridSearchProvider: SearchProvider = {
  name: 'pgvector-hybrid',
  search: (db, space, queryVector, queryText, params) => hybridSearch(db, space, queryVector, queryText, params),
}

let current: SearchProvider = pgHybridSearchProvider

export const searchProvider = (): SearchProvider => current

/** Test hook. */
export function setSearchProvider(p: SearchProvider): void {
  current = p
}
