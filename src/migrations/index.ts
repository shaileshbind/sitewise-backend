import * as migration_20261124_122956_initial from './20261124_122956_initial';
import * as migration_20261124_130000_rag_core from './20261124_130000_rag_core';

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
];
