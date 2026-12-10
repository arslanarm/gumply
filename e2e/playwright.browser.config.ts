import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * B1 acceptance runs (plan/web-app §8): the static web app with the engine in a
 * Worker (VITE_GUMPLY_WORKER=1). Separate from the normal suite's config so the
 * server-backed app is untouched.
 *
 * Browser vaults live in OPFS/IndexedDB, which are per browser profile, so each
 * test creates a fresh context. No server and no real vault is involved.
 *
 * Run: npx playwright test --config e2e/playwright.browser.config.ts --project=chromium
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const WEB_PORT = Number(process.env.GUMPLY_BROWSER_WEB_PORT ?? 5291);
const BASE_URL = `http://127.0.0.1:${WEB_PORT}`;

export default defineConfig({
  testDir: './browser',
  testMatch: /.*\.browser\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: '../playwright-report/browser' }]],
  outputDir: '../test-results/browser',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: `node apps/web/scripts/build-engine-worker.mjs && VITE_GUMPLY_WORKER=1 npx vite apps/web --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
    cwd: repoRoot,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
