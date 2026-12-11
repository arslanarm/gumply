import { describe, expect, it } from "vitest";
import { computeBlobId, encryptBlob, encryptCommit, encryptSnapshot, exportAccountPublicKey, generateAccountKeyPair, generateVaultKeyBytes, wrapVaultKey } from "@gumply/sync-crypto";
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

  it("marks a wrapping from another sender unreadable without writing a key", async () => {
    const vaultId = "33333333-3333-4333-8333-333333333333";
    const account = await generateAccountKeyPair();
    const other = await generateAccountKeyPair();
    const wrapped = await wrapVaultKey({ vaultKey: generateVaultKeyBytes(), sender: other, recipientPublicKey: await exportAccountPublicKey(account), vaultId, epoch: 1 });
    let stored = false;
    const items = await listVaultFacts({
      account,
      keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => { stored = true; } } as never,
      remote: {
        listVaults: async () => [vaultId],
        getVaultInfo: async () => ({ id: vaultId, keyEpoch: 1 }),
        getWrapping: async () => wrapped,
      } as never,
    });
    expect(items).toEqual([{ vaultId, readable: false }]);
    expect(stored).toBe(false);
  });

  it("rejects transport errors instead of calling the vault unreadable", async () => {
    await expect(listVaultFacts({
      keys: { vaultKeysFor: async () => new Map([[1, key]]) },
      remote: {
        listVaults: async () => ["44444444-4444-4444-8444-444444444444"],
        getVaultInfo: async () => ({ id: "44444444-4444-4444-8444-444444444444", keyEpoch: 1 }),
        listCommits: async () => { throw Object.assign(new Error("down"), { status: 503 }); },
      } as never,
    })).rejects.toMatchObject({ status: 503 });
  });

  it("a pruned first commit is readable with no device or date", async () => {
    const vaultId = "55555555-5555-4555-8555-555555555555";
    const snapshot = encodeSnapshot({ v: 1, seq: 9, prev: null, files: [{ fileId: "f", path: "A.md", kind: "page", hash: "h", size: 1, blobId: "b", epoch: 1 }], folders: [] });
    const container = await encryptSnapshot({ vaultKey: key, epoch: 1, vaultId, seq: 9, plaintext: snapshot });
    const items = await listVaultFacts({
      keys: { vaultKeysFor: async () => new Map([[1, key]]) },
      remote: {
        listVaults: async () => [vaultId],
        getVaultInfo: async () => ({ id: vaultId, keyEpoch: 1 }),
        listCommits: async () => { throw Object.assign(new Error("pruned"), { status: 410 }); },
        latestSnapshot: async () => ({ seq: 9, epoch: 1, container: b64(container) }),
      } as never,
    });
    expect(items).toEqual([{ vaultId, readable: true, fileCount: 1 }]);
  });

  it("a vault with no commits or snapshot is readable without a count", async () => {
    const vaultId = "66666666-6666-4666-8666-666666666666";
    const items = await listVaultFacts({
      keys: { vaultKeysFor: async () => new Map([[1, key]]) },
      remote: {
        listVaults: async () => [vaultId],
        getVaultInfo: async () => ({ id: vaultId, keyEpoch: 1 }),
        listCommits: async () => ({ commits: [], head: 0 }),
        latestSnapshot: async () => null,
      } as never,
    });
    expect(items).toEqual([{ vaultId, readable: true }]);
  });

  it("names a vault from its vault.json, also under an older key, and falls back when that can't be read (#qbasczih)", async () => {
    const vaultId = "77777777-7777-4777-8777-777777777777";
    const account = await generateAccountKeyPair();
    const oldKey = new Uint8Array(32).fill(8);
    const wrapped = await wrapVaultKey({ vaultKey: oldKey, sender: account, recipientPublicKey: await exportAccountPublicKey(account), vaultId, epoch: 1 });
    const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, name: "Home notes" }));
    const blobId = await computeBlobId(oldKey, vaultId, plaintext);
    const blob = await encryptBlob({ vaultKey: oldKey, epoch: 1, vaultId, blobId, plaintext });
    const snapshot = encodeSnapshot({ v: 1, seq: 9, prev: null, files: [{ fileId: "n", path: ".gumply/vault.json", kind: "settings", hash: "h", size: 1, blobId, epoch: 1 }], folders: [] });
    const container = await encryptSnapshot({ vaultKey: key, epoch: 2, vaultId, seq: 9, plaintext: snapshot });
    const list = (getBlob: () => Promise<unknown>) => listVaultFacts({
      account,
      keys: { vaultKeysFor: async () => new Map([[2, key]]) },
      remote: {
        listVaults: async () => [vaultId],
        getVaultInfo: async () => ({ id: vaultId, keyEpoch: 2 }),
        getWrapping: async (_: string, epoch: number) => (epoch === 1 ? wrapped : null),
        listCommits: async (_: string, after: number) => { if (after < 9) throw Object.assign(new Error("pruned"), { status: 410 }); return { commits: [], head: 9 }; },
        latestSnapshot: async () => ({ seq: 9, epoch: 2, container: b64(container) }),
        getBlob,
      } as never,
    });
    expect(await list(async () => ({ container: blob, epoch: 1 }))).toEqual([{ vaultId, readable: true, name: "Home notes", fileCount: 1 }]);
    expect(await list(async () => { throw new Error("down"); })).toEqual([{ vaultId, readable: true, fileCount: 1 }]);
  });
});
