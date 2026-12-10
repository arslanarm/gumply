import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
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

/** Pick a free loopback port for the in-process sync test server (no fixed ports). */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
// Share one URL between the runner (Vite proxy) and the spec (which starts the
// server), even if this module is evaluated more than once.
const cacheDir = join(repoRoot, 'node_modules', '.cache');
const syncUrlFile = join(cacheDir, 'gumply-sync-test-url.txt');
async function syncTestUrl(): Promise<string> {
  if (process.env.GUMPLY_SYNC_TEST_URL) return process.env.GUMPLY_SYNC_TEST_URL;
  if (existsSync(syncUrlFile)) {
    const cached = readFileSync(syncUrlFile, 'utf8').trim();
    if (cached) return cached;
  }
  const url = `http://127.0.0.1:${await freePort()}`;
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(syncUrlFile, url);
  return url;
}
const SYNC_TEST_URL = await syncTestUrl();
process.env.GUMPLY_SYNC_TEST_URL = SYNC_TEST_URL;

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
    command: `GUMPLY_BUILD_SYNC_WORKER=1 node apps/web/scripts/build-engine-worker.mjs && VITE_GUMPLY_WORKER=1 npx vite apps/web --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
    cwd: repoRoot,
    env: { ...process.env, GUMPLY_SYNC_TEST_URL: SYNC_TEST_URL },
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
