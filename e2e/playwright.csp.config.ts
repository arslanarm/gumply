import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * B7 smoke: the produced browser build, served with the headers shipped in
 * dist/_headers. Runs only while TRIAL is clear.
 *
 *   npx playwright test --config e2e/playwright.csp.config.ts
 */
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** A free loopback port (never a fixed common one). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const PORT = Number(process.env.GUMPLY_CSP_PORT) || (await freePort());
// Workers re-evaluate this config: pin the chosen port for them too, so the
// test and the webServer agree.
process.env.GUMPLY_CSP_PORT = String(PORT);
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
  // The CSP build includes the same E2E-only auth override path the browser
  // suite uses, so the test issuer can live at a same-origin path. Production
  // builds leave the flag unset and drop that path (see auth-config.ts).
  webServer: {
    command: `npm run build -w @gumply/core && npm run build -w @gumply/sync-crypto && VITE_GUMPLY_WORKER=1 VITE_GUMPLY_E2E=1 npm run build -w @gumply/web && node scripts/serve-web-dist.mjs apps/web/dist ${PORT}`,
    cwd: repoRoot,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
