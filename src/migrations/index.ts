import * as migration_20261124_122956_initial from './20261124_122956_initial';
import * as migration_20261124_130000_rag_core from './20261124_130000_rag_core';
import * as migration_20261124_150000_rag_crawl from './20261124_150000_rag_crawl';
import * as migration_20261124_170000_rag_cms from './20261124_170000_rag_cms';
import * as migration_20261124_190000_rag_index from './20261124_190000_rag_index';
import * as migration_20261125_090000_rag_search from './20261125_090000_rag_search';
import * as migration_20261128_120000_rag_v2_clients from './20261128_120000_rag_v2_clients';
import * as migration_20261128_150000_rag_v2_markdown from './20261128_150000_rag_v2_markdown';
import * as migration_20261128_170000_rag_bedrock from './20261128_170000_rag_bedrock';
import * as migration_20261128_190000_rag_v2_sync from './20261128_190000_rag_v2_sync';
import * as migration_20261130_090000_rag_v2_integration from './20261130_090000_rag_v2_integration';
import * as migration_20261130_150000_rag_v2_analytics from './20261130_150000_rag_v2_analytics';
import * as migration_20261130_180000_rag_v2_hardening from './20261130_180000_rag_v2_hardening';
import * as migration_20261130_210000_rag_v2_rendering from './20261130_210000_rag_v2_rendering';
import * as migration_20261130_230000_rag_v2_conversations from './20261130_230000_rag_v2_conversations';
import * as migration_20261202_090000_rag_v2_client_logins from './20261202_090000_rag_v2_client_logins';
import * as migration_20261222_120000_rag_v2_routing from './20261222_120000_rag_v2_routing';

export const migrations = [
  {
    up: migration_20261124_122956_initial.up,
    down: migration_20261124_122956_initial.down,
    name: '20261124_122956_initial'
  },
  {
    up: migration_20261124_130000_rag_core.up,
    down: migration_20261124_130000_rag_core.down,
    name: '20261124_130000_rag_core'
  },
  {
    up: migration_20261124_150000_rag_crawl.up,
    down: migration_20261124_150000_rag_crawl.down,
    name: '20261124_150000_rag_crawl'
  },
  {
    up: migration_20261124_170000_rag_cms.up,
    down: migration_20261124_170000_rag_cms.down,
    name: '20261124_170000_rag_cms'
  },
  {
    up: migration_20261124_190000_rag_index.up,
    down: migration_20261124_190000_rag_index.down,
    name: '20261124_190000_rag_index'
  },
  {
    up: migration_20261125_090000_rag_search.up,
    down: migration_20261125_090000_rag_search.down,
    name: '20261125_090000_rag_search'
  },
  {
    up: migration_20261128_120000_rag_v2_clients.up,
    down: migration_20261128_120000_rag_v2_clients.down,
    name: '20261128_120000_rag_v2_clients'
  },
  {
    up: migration_20261128_150000_rag_v2_markdown.up,
    down: migration_20261128_150000_rag_v2_markdown.down,
    name: '20261128_150000_rag_v2_markdown'
  },
  {
    up: migration_20261128_170000_rag_bedrock.up,
    down: migration_20261128_170000_rag_bedrock.down,
    name: '20261128_170000_rag_bedrock'
  },
  {
    up: migration_20261128_190000_rag_v2_sync.up,
    down: migration_20261128_190000_rag_v2_sync.down,
    name: '20261128_190000_rag_v2_sync'
  },
  {
    up: migration_20261130_090000_rag_v2_integration.up,
    down: migration_20261130_090000_rag_v2_integration.down,
    name: '20261130_090000_rag_v2_integration'
  },
  {
    up: migration_20261130_150000_rag_v2_analytics.up,
    down: migration_20261130_150000_rag_v2_analytics.down,
    name: '20261130_150000_rag_v2_analytics'
  },
  {
    up: migration_20261130_180000_rag_v2_hardening.up,
    down: migration_20261130_180000_rag_v2_hardening.down,
    name: '20261130_180000_rag_v2_hardening'
  },
  {
    up: migration_20261130_210000_rag_v2_rendering.up,
    down: migration_20261130_210000_rag_v2_rendering.down,
    name: '20261130_210000_rag_v2_rendering'
  },
  {
    up: migration_20261130_230000_rag_v2_conversations.up,
    down: migration_20261130_230000_rag_v2_conversations.down,
    name: '20261130_230000_rag_v2_conversations'
  },
  {
    up: migration_20261202_090000_rag_v2_client_logins.up,
    down: migration_20261202_090000_rag_v2_client_logins.down,
    name: '20261202_090000_rag_v2_client_logins'
  },
  {
    up: migration_20261222_120000_rag_v2_routing.up,
    down: migration_20261222_120000_rag_v2_routing.down,
    name: '20261222_120000_rag_v2_routing'
  },
];
