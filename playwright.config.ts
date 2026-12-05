import { defineConfig, devices } from '@playwright/test';

/**
 * Port of the local X API stand-in started by tests/e2e/mock-x-api.ts.
 * Hardcoded rather than imported so loading this config never depends on the
 * test sources — keep in sync with MOCK_X_API_PORT there.
 */
const MOCK_X_API_PORT = 4599;
const MOCK_X_API_BASE = `http://127.0.0.1:${MOCK_X_API_PORT}/2`;

/** Split into its own project below — see the comment there. */
const EXTENSION_SPEC = /extension\.spec\.ts/;

export default defineConfig({
  testDir: './tests/e2e',
  // Starts the mock X API and returns its teardown. The bookmark sync fetches
  // X server-side, so page-level route interception cannot reach it — see the
  // comment at the top of tests/e2e/mock-x-api.ts.
  globalSetup: './tests/e2e/mock-x-api.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: EXTENSION_SPEC,
    },
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
      testIgnore: EXTENSION_SPEC,
    },
    {
      // The extension test owns a single Chrome profile, a single MV3 service
      // worker and a single mock server on a fixed port, so its tests must
      // share one worker and run in order. Under the top-level
      // `fullyParallel: true` they would be spread across workers, each
      // launching its own browser and racing for the same port.
      //
      // It also gets no `devices` entry: extensions cannot load in a
      // device-emulated or headless context, so the spec launches its own
      // persistent context and ignores `use` entirely.
      name: 'extension',
      testMatch: EXTENSION_SPEC,
      fullyParallel: false,
      workers: 1,
    },
  ],

  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
    // The dev server is the process that actually calls the X API, so it is the
    // one that needs the override. Set here rather than in globalSetup because
    // the web server may boot first.
    env: {
      ...(process.env as Record<string, string>),
      X_API_BASE: MOCK_X_API_BASE,
    },
  },
});
