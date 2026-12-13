import { createServer } from 'node:net';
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
// Pick one free loopback port. Playwright forks workers with this process's
// environment, so the spec (which starts the test server) sees the same URL.
// No cache file: each run gets a new port, so parallel/shared worktrees don't
// collide on a stale one.
const SYNC_TEST_URL = process.env.GUMPLY_SYNC_TEST_URL ?? `http://127.0.0.1:${await freePort()}`;
process.env.GUMPLY_SYNC_TEST_URL = SYNC_TEST_URL;
console.log(`[browser] sync test server: ${SYNC_TEST_URL}`);
const AUTH_TEST_URL = process.env.GUMPLY_AUTH_TEST_URL ?? `http://127.0.0.1:${await freePort()}`;
process.env.GUMPLY_AUTH_TEST_URL = AUTH_TEST_URL;
console.log(`[browser] auth test issuer: ${AUTH_TEST_URL}`);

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
    command: `npm run build -w @gumply/core && npm run build -w @gumply/sync-crypto && node scripts/build-wasm.mjs && GUMPLY_BUILD_SYNC_WORKER=1 node apps/web/scripts/build-engine-worker.mjs && VITE_GUMPLY_WORKER=1 VITE_GUMPLY_E2E=1 npx vite apps/web --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
    cwd: repoRoot,
    env: { ...process.env, GUMPLY_SYNC_TEST_URL: SYNC_TEST_URL, GUMPLY_AUTH_TEST_URL: AUTH_TEST_URL },
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
