import { CORE_DOWN, CORE_UP } from './coreSchema'
import { CRAWL_DOWN, CRAWL_UP } from './crawlSchema'

/** rag_* schema steps in migration order (the Payload migrations apply the same SQL). Used by tests to build a fresh schema. */
export const RAG_SCHEMA_STEPS: { name: string; up: string; down: string }[] = [
  { name: 'core', up: CORE_UP, down: CORE_DOWN },
  { name: 'crawl', up: CRAWL_UP, down: CRAWL_DOWN },
]
