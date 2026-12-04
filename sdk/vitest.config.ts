import { defineConfig } from 'vitest/config'

// Unit tests only: e2e/ holds the Playwright widget tests (npm run test:e2e).
export default defineConfig({ test: { include: ['test/**/*.test.ts'], environment: 'node' } })
