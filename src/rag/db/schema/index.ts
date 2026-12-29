import { CORE_DOWN, CORE_UP } from './coreSchema'
import { CMS_DOWN, CMS_UP } from './cmsSchema'
import { CRAWL_DOWN, CRAWL_UP } from './crawlSchema'
import { INDEX_DOWN, INDEX_UP } from './indexSchema'
import { SEARCH_DOWN, SEARCH_UP } from './searchSchema'
import { V2_CLIENTS_DOWN, V2_CLIENTS_UP } from './v2ClientsSchema'
import { V2_MARKDOWN_DOWN, V2_MARKDOWN_UP } from './v2MarkdownSchema'
import { BEDROCK_DOWN, BEDROCK_UP } from './bedrockSchema'
import { V2_SYNC_DOWN, V2_SYNC_UP } from './v2SyncSchema'
import { V2_INTEGRATION_DOWN, V2_INTEGRATION_UP } from './v2IntegrationSchema'
import { V2_ANALYTICS_DOWN, V2_ANALYTICS_UP } from './v2AnalyticsSchema'
import { V2_HARDENING_DOWN, V2_HARDENING_UP } from './v2HardeningSchema'
import { V2_CONVERSATIONS_DOWN, V2_CONVERSATIONS_UP } from './v2ConversationsSchema'
import { V2_RENDERING_DOWN, V2_RENDERING_UP } from './v2RenderingSchema'
import { V2_CLIENT_LOGINS_DOWN, V2_CLIENT_LOGINS_UP } from './v2ClientLoginsSchema'
import { V2_ROUTING_DOWN, V2_ROUTING_UP } from './v2RoutingSchema'

/** rag_* schema steps in migration order (the Payload migrations apply the same SQL). Used by tests to build a fresh schema. */
export const RAG_SCHEMA_STEPS: { name: string; up: string; down: string }[] = [
  { name: 'core', up: CORE_UP, down: CORE_DOWN },
  { name: 'crawl', up: CRAWL_UP, down: CRAWL_DOWN },
  { name: 'cms', up: CMS_UP, down: CMS_DOWN },
  { name: 'index', up: INDEX_UP, down: INDEX_DOWN },
  { name: 'search', up: SEARCH_UP, down: SEARCH_DOWN },
  { name: 'v2-clients', up: V2_CLIENTS_UP, down: V2_CLIENTS_DOWN },
  { name: 'v2-markdown', up: V2_MARKDOWN_UP, down: V2_MARKDOWN_DOWN },
  { name: 'bedrock', up: BEDROCK_UP, down: BEDROCK_DOWN },
  { name: 'v2-sync', up: V2_SYNC_UP, down: V2_SYNC_DOWN },
  { name: 'v2-integration', up: V2_INTEGRATION_UP, down: V2_INTEGRATION_DOWN },
  { name: 'v2-analytics', up: V2_ANALYTICS_UP, down: V2_ANALYTICS_DOWN },
  { name: 'v2-hardening', up: V2_HARDENING_UP, down: V2_HARDENING_DOWN },
  { name: 'v2-rendering', up: V2_RENDERING_UP, down: V2_RENDERING_DOWN },
  { name: 'v2-conversations', up: V2_CONVERSATIONS_UP, down: V2_CONVERSATIONS_DOWN },
  { name: 'v2-client-logins', up: V2_CLIENT_LOGINS_UP, down: V2_CLIENT_LOGINS_DOWN },
  { name: 'v2-routing', up: V2_ROUTING_UP, down: V2_ROUTING_DOWN },
]
