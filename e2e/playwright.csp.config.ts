import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * B7 smoke: the produced browser build, served with the headers shipped in
 * dist/_headers.caddy. Runs only while TRIAL is clear.
 *
 *   npx playwright test --config e2e/playwright.csp.config.ts
 */
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.GUMPLY_CSP_PORT ?? 5491);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './browser-csp',
  testMatch: /.*\.csp\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  outputDir: '../test-results/csp',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npm run build -w @gumply/core && VITE_GUMPLY_WORKER=1 npm run build -w @gumply/web && node scripts/serve-web-dist.mjs apps/web/dist ${PORT}`,
    cwd: repoRoot,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
