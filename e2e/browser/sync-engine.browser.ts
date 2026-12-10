import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";

const ACCOUNT = "00000000-0000-4000-8000-00000000b9b2";
const DEVICE = "00000000-0000-4000-8000-00000000d3v1";
// The Playwright config picks a free port and puts it here; Vite proxies
// /__sync-test to the same URL (apps/web/vite.config.ts).
function syncTestUrl(): string {
  if (process.env.GUMPLY_SYNC_TEST_URL) return process.env.GUMPLY_SYNC_TEST_URL;
  const file = `${process.cwd()}/node_modules/.cache/gumply-sync-test-url.txt`;
  const cached = readFileSync(file, "utf8").trim();
  if (!cached) throw new Error("sync test server URL is missing");
  return cached;
}
const TEST_PORT = Number(new URL(syncTestUrl()).port);

/**
 * B9-2: the sync engine on browser ports inside a Worker.
 *
 * 1. Ports: the streaming blob-id HMAC equals `computeBlobId`, the Worker fs
 *    round-trips bytes, zlib round-trips, and a core function runs.
 * 2. A full round: the Worker uploads a seeded two-file vault to the
 *    in-process test server (same-origin through the Vite proxy), which records
 *    the blobs and commit.
 */
test("the sync engine runs on browser ports in a Worker", async ({ page }) => {
  const server = await startTestSyncServer({
    accountId: ACCOUNT,
    port: TEST_PORT,
    deviceSession: () => DEVICE,
    auth: {
      verify: async () => ({ subject: "browser" }),
      resolveAccount: async () => ({ id: ACCOUNT }),
      isAllowlisted: async () => true,
    },
  });
  const vaultId = server.createVault(ACCOUNT);
  try {
    await page.goto("/");

    const ports = await page.evaluate(async () => {
      const worker = new Worker("/sync-engine-worker.js");
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent) => {
          const data = event.data as { type?: string; error?: string };
          if (data.type === "error") reject(new Error(data.error ?? "worker error"));
          else resolve(event.data as Record<string, unknown>);
        };
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage({ type: "run" });
      });
    });
    expect(ports.type).toBe("result");
    expect(ports.hmacMatches).toBe(true);
    expect(ports.fsRoundTrip).toBe(true);
    expect(ports.zlibRoundTrip).toBe(true);
    expect(ports.manifestPath).toBe("a/b.md");

    const round = await page.evaluate(
      async ({ baseUrl, vaultId, account, device }) => {
        const worker = new Worker("/sync-engine-worker.js");
        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent) => {
            const data = event.data as { type?: string; error?: string };
            if (data.type === "error") reject(new Error(data.error ?? "worker error"));
            else resolve(event.data as Record<string, unknown>);
          };
          worker.onerror = (event) => reject(new Error(event.message));
          worker.postMessage({ type: "round", baseUrl, vaultId, account, device });
        });
      },
      { baseUrl: `${new URL(page.url()).origin}/__sync-test`, vaultId, account: ACCOUNT, device: DEVICE },
    );
    expect(round.type).toBe("round-result");
    expect(Number(round.uploaded)).toBeGreaterThanOrEqual(1);
    expect(server.headSeq(vaultId)).toBeGreaterThanOrEqual(1);
    expect(server.blobRows(vaultId).length).toBeGreaterThanOrEqual(2);
  } finally {
    await server.close();
  }
});
