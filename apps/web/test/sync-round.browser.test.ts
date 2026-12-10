import { startTestSyncServer } from "../../../packages/sync-test-server/src/index.js";
import { installBrowserPlatform } from "@gumply/sync-engine/browser";
import { resetPlatformForTests } from "@gumply/sync-engine/core";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserEngineFs } from "../src/engine/sync-fs.js";
import { runBrowserRound } from "../src/engine/sync-round.js";

const account = "00000000-0000-4000-8000-00000000b9b2";
const device = "00000000-0000-4000-8000-00000000d3v1";

const fs = createBrowserEngineFs();

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

/**
 * B9-2 (Node half): the same `runBrowserRound` the Worker runs, on the browser
 * platform, does one full round against the in-process test server and uploads
 * the vault's files.
 */
describe("browser-platform round", () => {
  it("uploads a seeded vault in one round against the in-process test server", async () => {
    const server = await startTestSyncServer({
      accountId: account,
      deviceSession: () => device,
      auth: {
        verify: async () => ({ subject: "browser" }),
        resolveAccount: async () => ({ id: account }),
        isAllowlisted: async () => true,
      },
    });
    close = () => server.close();
    const vaultId = server.createVault(account);

    // The B9a setup installs the Node platform for every test; swap in browser.
    resetPlatformForTests();
    installBrowserPlatform({ fs });

    await fs.mkdir("/vault", { recursive: true });
    await fs.writeFile("/vault/one.md", new TextEncoder().encode("# One\n\nfirst page\n"));
    await fs.writeFile("/vault/two.md", new TextEncoder().encode("# Two\n\nsecond page\n"));

    const result = await runBrowserRound({
      baseUrl: server.baseUrl,
      vaultId,
      account,
      device,
      deviceName: "Browser",
      token: "token",
      deviceSession: "session",
    });

    expect(result.uploaded).toBeGreaterThanOrEqual(1);
    expect(result.seq).toBeGreaterThanOrEqual(1);
    expect(server.headSeq(vaultId)).toBeGreaterThanOrEqual(1);
    expect(server.commits(vaultId).length).toBeGreaterThanOrEqual(1);
    expect(server.blobRows(vaultId).length).toBeGreaterThanOrEqual(2);
  });
});
