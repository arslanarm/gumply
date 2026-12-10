import { startTestSyncServer } from "../../../packages/sync-test-server/src/index.js";
import { installBrowserPlatform } from "@gumply/sync-engine/browser";
import { resetPlatformForTests } from "@gumply/sync-engine/core";
import { bytesToBase64Url } from "@gumply/sync-engine/encoding";
import { decryptCommit } from "@gumply/sync-crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserEngineFs } from "../src/engine/sync-fs.js";
import { runBrowserRound } from "../src/engine/sync-round.js";

const account = "00000000-0000-4000-8000-00000000b9b2";
const device = "00000000-0000-4000-8000-00000000d3v1";
const vaultKey = new Uint8Array(32).map((_, index) => (index * 7 + 1) & 0xff);
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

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
      vaultKey,
    });

    expect(result.uploaded).toBeGreaterThanOrEqual(1);
    expect(result.seq).toBeGreaterThanOrEqual(1);
    expect(server.headSeq(vaultId)).toBeGreaterThanOrEqual(1);
    expect(server.commits(vaultId).length).toBeGreaterThanOrEqual(1);
    expect(server.blobRows(vaultId).length).toBeGreaterThanOrEqual(2);

    // Must 1: ids are real base64url (not comma lists) — decrypt the commits
    // and check every file id. On 641e04c2 `newFileId()` produced "12,200,…".
    const fileIds: string[] = [];
    for (const row of server.commits(vaultId)) {
      const plaintext = await decryptCommit({ vaultKey, vaultId, seq: row.seq, epoch: row.epoch, frame: new Uint8Array(row.frame), plaintext: new Uint8Array(0) });
      const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as { changes: Array<{ fileId?: string }> };
      for (const change of parsed.changes) if (change.fileId) fileIds.push(change.fileId);
    }
    expect(fileIds.length).toBeGreaterThanOrEqual(2);
    for (const id of fileIds) expect(id).toMatch(ID_RE);
    // The binding-id helper uses the same encoder.
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    expect(bytesToBase64Url(random)).toMatch(ID_RE);
  });
});
