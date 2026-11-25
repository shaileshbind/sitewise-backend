import { defineConfig } from 'vitest/config'

const integrationDb = {
  // One disposable pgvector container per run (see tests/integration/globalSetup.ts).
  globalSetup: ['./tests/integration/globalSetup.ts'],
  setupFiles: ['./tests/integration/setupEnv.ts'],
  fileParallelism: false,
}

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    projects: [
      {
        extends: true,
        test: { name: 'unit', environment: 'node', include: ['tests/unit/**/*.test.ts'] },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          ...integrationDb,
          testTimeout: 30_000,
          hookTimeout: 180_000,
        },
      },
      // Opt-in only (npm run test:load): minutes long, prints a report instead of guarding behaviour.
      ...(process.env.RAG_LOAD_TEST
        ? [{ extends: true, test: { name: 'load', environment: 'node' as const, include: ['tests/load/**/*.load.ts'], ...integrationDb, testTimeout: 600_000, hookTimeout: 1_800_000 } }]
        : []),
    ],
  },
})
