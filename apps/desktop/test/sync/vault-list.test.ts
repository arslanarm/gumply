import { describe, expect, it } from "vitest";
import { encryptCommit, encryptSnapshot } from "@gumply/sync-crypto";
import { listVaultFacts } from "../../src/sync/vault-list.js";
import { encodeSnapshot } from "../../src/sync/engine/manifest.js";

const key = new Uint8Array(32).fill(3);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

describe("W-11 sync.vault.list facts", () => {
  it("decrypts the first commit's device/date and the latest snapshot's file count", async () => {
    const vaultId = "11111111-1111-4111-8111-111111111111";
    const commit = new TextEncoder().encode(JSON.stringify({
      v: 1, prev: null, author: { account: "a", device: "d", deviceName: "Laptop" }, at: "2026-12-03T10:00:00.000Z", intent: "put", changes: [],
    }));
    const snapshot = new TextEncoder().encode(JSON.stringify({
      v: 1, seq: 1, prev: null,
      files: [{ fileId: "f1", path: "A.md", kind: "page", hash: "h", size: 1, blobId: "b", epoch: 1 }, { fileId: "f2", path: "B.md", kind: "page", hash: "h", size: 1, blobId: "c", epoch: 1 }],
      folders: [],
    }));
    const frame = await encryptCommit({ vaultKey: key, epoch: 1, vaultId, seq: 1, plaintext: commit });
    const container = await encryptSnapshot({ vaultKey: key, epoch: 1, vaultId, seq: 1, plaintext: encodeSnapshot(JSON.parse(new TextDecoder().decode(snapshot))) });
    const calls: string[] = [];
    const items = await listVaultFacts({
      keys: { vaultKeysFor: async (id: string) => (id === vaultId ? new Map([[1, key]]) : new Map()) },
      remote: {
        listVaults: async () => { calls.push("list"); return [vaultId, "22222222-2222-4222-8222-222222222222"]; },
        getVaultInfo: async (id: string) => { calls.push(`info:${id}`); return id === vaultId ? { id, keyEpoch: 1 } : null; },
        listCommits: async () => ({ commits: [{ seq: 1, frame: b64(frame) }], head: 1 }),
        latestSnapshot: async () => ({ seq: 1, epoch: 1, container: b64(container) }),
        putWrapping: async () => undefined,
      } as never,
    });
    expect(items[0]).toEqual({ vaultId, readable: true, deviceName: "Laptop", createdAt: "2026-12-03T10:00:00.000Z", fileCount: 2 });
    expect(items[1]).toEqual({ vaultId: "22222222-2222-4222-8222-222222222222", readable: false });
    expect(calls).toEqual(["list", `info:${vaultId}`, "info:22222222-2222-4222-8222-222222222222"]);
  });
});
