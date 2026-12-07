import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 30_000,
  retries: 0,
  webServer: [
    {
      command: 'bun scripts/verify-server.ts harness',
      cwd: path.resolve(import.meta.dirname, '../../..'),
      wait: {
        stdout:
          /Workbench verification server ready (?<PLAYWRIGHT_TEST_BASE_URL>http:\/\/127\.0\.0\.1:\d+)\s/,
      },
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    },
    {
      command: 'bun scripts/verify-server.ts vibe',
      cwd: path.resolve(import.meta.dirname, '../../..'),
      wait: {
        stdout:
          /Workbench verification server ready (?<WORKBENCH_VIBE_URL>http:\/\/127\.0\.0\.1:\d+)\s/,
      },
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    },
  ],
  projects: [
    {
      name: 'chromium-desktop',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'webkit-desktop',
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'webkit-touch',
      use: {
        ...devices['iPhone 14'],
        browserName: 'webkit',
        hasTouch: true,
      },
    },
  ],
})
