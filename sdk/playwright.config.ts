import { defineConfig, devices } from '@playwright/test'

/**
 * Widget tests in real browsers (PLAN_V2 §21, Phases 6 and 8). No server is started: each test routes a fake client
 * site (https://shop.test) and a fake platform (https://platform.test) that serves the built widget (dist/) and
 * scripted API answers. Run `npm run build` first.
 */
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  reporter: [['list']],
  use: { trace: 'off' },
  // Chromium, Firefox and WebKit (Safari's engine), PLAN_V2 A4.
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
})
