import { CORE_DOWN, CORE_UP } from './coreSchema'
import { CMS_DOWN, CMS_UP } from './cmsSchema'
import { CRAWL_DOWN, CRAWL_UP } from './crawlSchema'
import { INDEX_DOWN, INDEX_UP } from './indexSchema'
import { SEARCH_DOWN, SEARCH_UP } from './searchSchema'

/** rag_* schema steps in migration order (the Payload migrations apply the same SQL). Used by tests to build a fresh schema. */
export const RAG_SCHEMA_STEPS: { name: string; up: string; down: string }[] = [
  { name: 'core', up: CORE_UP, down: CORE_DOWN },
  { name: 'crawl', up: CRAWL_UP, down: CRAWL_DOWN },
  { name: 'cms', up: CMS_UP, down: CMS_DOWN },
  { name: 'index', up: INDEX_UP, down: INDEX_DOWN },
  { name: 'search', up: SEARCH_UP, down: SEARCH_DOWN },
]
