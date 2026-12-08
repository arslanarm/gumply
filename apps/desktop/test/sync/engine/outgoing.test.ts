import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeBlobId, decryptCommit, encryptCommit, frameHash } from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../../packages/sync-test-server/src/index.js";
import { SyncApiError } from "../../../src/sync/client.js";
import { buildCommit, addsBlobs } from "../../../src/sync/engine/commit.js";
import { loadOutbox, newClientCommitId, saveOutbox } from "../../../src/sync/engine/outbox.js";
import { conflictCopyName, resolveNameClashes } from "../../../src/sync/engine/names.js";
import { maybeWriteSnapshot, uploadRound } from "../../../src/sync/engine/outgoing.js";
import { createHttpRemote } from "../../../src/sync/engine/remote.js";
import type { Change } from "../../../src/sync/engine/types.js";

let server: TestSyncServer | null = null;
let vaultId = "";
let dir = "";
let outbox = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-outgoing-"));
  outbox = join(dir, "outbox.json");
  server = await startTestSyncServer({ accountId, deviceSession: () => deviceId });
  vaultId = server.createVault(accountId);
});
afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true });
});

function remote() {
  return createHttpRemote({
    baseUrl: () => server!.baseUrl,
    getAccessToken: async () => "token",
    getDeviceSession: async () => "session",
  });
}

async function putChange(fileId: string, path: string, bytes: Uint8Array): Promise<Change> {
  return {
    op: "put",
    fileId,
    path,
    kind: "file",
    hash: "0".repeat(64),
    size: bytes.length,
    blobId: await computeBlobId(vaultKey, vaultId, bytes),
    epoch: 1,
    base: null,
  };
}

const author = { account: accountId, device: deviceId, deviceName: "Laptop" };

describe("outgoing commits against the real API", () => {
  it("uploads a put's blob, then the commit, and dedupes addsBlobs", async () => {
    const bytes = new TextEncoder().encode("hello blob");
    const change = await putChange("f1", "note.txt", bytes);
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change, await putChange("f2", "copy.txt", bytes)],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
    });
    expect(result.commits).toBe(1);
    expect(result.uploadedBlobs).toBe(1);
    const commits = server!.commits(vaultId);
    expect(commits[0]!.addsBlobs).toEqual([change.op === "put" ? change.blobId : ""]);
    expect(await remote().headBlob(vaultId, change.op === "put" ? change.blobId : "")).toBe(true);
  });

  it("splits a round at the byte cap with part [i, n]", async () => {
    const bytes = new TextEncoder().encode("x");
    const changes: Change[] = [];
    for (let index = 0; index < 6; index += 1) {
      changes.push(await putChange(`f${index}`, `${"a".repeat(400)}-${index}.txt`, bytes));
    }
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes,
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
      maxCommitBytes: 1_200,
    });
    expect(result.commits).toBeGreaterThan(1);
    const rows = server!.commits(vaultId);
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: result.commits }, (_, index) => index + 1));
    // one blob (1 frame) plus one frame per commit
    expect(server!.frameCounter(vaultId, 1)).toBe(result.commits + 1);
  });

  it("retries the same frame and clientCommitId after a lost ack", async () => {
    const bytes = new TextEncoder().encode("once");
    const change = await putChange("f1", "once.txt", bytes);
    const inner = remote();
    let failed = false;
    const remoteOnce = {
      ...inner,
      headBlob: inner.headBlob.bind(inner),
      putBlob: inner.putBlob.bind(inner),
      listCommits: inner.listCommits.bind(inner),
      putSnapshot: inner.putSnapshot.bind(inner),
      latestSnapshot: inner.latestSnapshot.bind(inner),
      postCommit: async (...args: Parameters<typeof inner.postCommit>) => {
        const result = await inner.postCommit(...args);
        if (!failed) {
          failed = true;
          throw new SyncApiError(503, "retry");
        }
        return result;
      },
    };
    const result = await uploadRound({
      remote: remoteOnce,
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
      sleep: async () => undefined,
    });
    expect(result.commits).toBe(1);
    expect(server!.commits(vaultId)).toHaveLength(1);
  });

  it("drains a crash-left outbox before committing the new round", async () => {
    const firstBytes = new TextEncoder().encode("A");
    const secondBytes = new TextEncoder().encode("B");
    const changeA = await putChange("f1", "a.txt", firstBytes);
    const changeB = await putChange("f2", "b.txt", secondBytes);
    const inner = remote();
    let crashed = false;
    const crashOnce = {
      ...inner,
      headBlob: inner.headBlob.bind(inner),
      putBlob: inner.putBlob.bind(inner),
      listCommits: inner.listCommits.bind(inner),
      putSnapshot: inner.putSnapshot.bind(inner),
      latestSnapshot: inner.latestSnapshot.bind(inner),
      postCommit: async (...args: Parameters<typeof inner.postCommit>) => {
        const result = await inner.postCommit(...args);
        if (!crashed) {
          crashed = true;
          throw new Error("app crashed after the POST");
        }
        return result;
      },
    };
    const common = {
      vaultId,
      epoch: 1,
      vaultKey,
      author,
      intent: { kind: "initial" as const },
      outboxFile: outbox,
      existingPaths: new Map<string, string>(),
    };
    await expect(
      uploadRound({ ...common, remote: crashOnce, seq: 1, prev: null, changes: [changeA], readBlob: async () => firstBytes }),
    ).rejects.toThrow(/crashed/);
    const second = await uploadRound({
      ...common,
      remote: remote(),
      seq: 1,
      prev: null,
      changes: [changeB],
      readBlob: async () => secondBytes,
    });
    expect(second.commits).toBe(0);
    expect(second.drained).toBe(true);
    const third = await uploadRound({
      ...common,
      remote: remote(),
      seq: second.seq,
      prev: second.prev,
      changes: [changeB],
      readBlob: async () => secondBytes,
    });
    expect(third.commits).toBe(1);
    const rows = server!.commits(vaultId);
    expect(rows).toHaveLength(2);
    const paths: string[] = [];
    for (const row of rows) {
      const plaintext = await decryptCommit({
        vaultKey,
        epoch: row.epoch,
        vaultId,
        seq: Number(row.seq),
        frame: row.frame,
      } as never);
      const commit = JSON.parse(Buffer.from(plaintext).toString("utf8")) as { changes: Array<{ path?: string }> };
      paths.push(...commit.changes.map((change) => change.path ?? ""));
    }
    expect(paths).toEqual(["a.txt", "b.txt"]);
  });

  it("returns the local renames that match the committed paths", async () => {
    const bytes = new TextEncoder().encode("rename");
    const change = await putChange("f1", "Plan.md", bytes);
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change],
      outboxFile: outbox,
      readBlob: async () => bytes,
      existingPaths: new Map([["plan.md", "other"]]),
    });
    expect(result.renamed).toHaveLength(1);
    const renamedTo = result.renamed[0]!.to;
    const row = server!.commits(vaultId)[0]!;
    const plaintext = await decryptCommit({
      vaultKey,
      epoch: row.epoch,
      vaultId,
      seq: row.seq,
      frame: row.frame,
    } as never);
    const commit = JSON.parse(Buffer.from(plaintext).toString("utf8")) as { changes: Array<{ path: string }> };
    expect(commit.changes[0]!.path).toBe(renamedTo);
  });

  it("does not rewind seq/prev when a pending entry is older than the caller", async () => {
    const bytes = new TextEncoder().encode("A1");
    const first = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [await putChange("f1", "a1.txt", bytes)],
      outboxFile: outbox,
      readBlob: async () => bytes,
      existingPaths: new Map(),
    });
    const manual = async (seq: number, prev: string | null, fileId: string, path: string) => {
      const plaintext = new TextEncoder().encode(
        JSON.stringify(
          buildCommit({
            seq,
            prev,
            author,
            at: new Date().toISOString(),
            intent: { kind: "edit" },
            changes: [
              { op: "put", fileId, path, kind: "file", hash: "0".repeat(64), size: 1, blobId: "bMANUAL".padEnd(44, "a"), epoch: 1, base: null },
            ],
          }),
        ),
      );
      const frame = await encryptCommit({ vaultKey, epoch: 1, vaultId, seq, plaintext });
      return { frame, hash: await frameHash(frame), plaintext };
    };
    const second = await manual(2, first.prev, "f2", "manual.txt");
    const acceptedTwo = newClientCommitId();
    await saveOutbox(outbox, {
      seq: 2,
      epoch: 1,
      clientCommitId: acceptedTwo,
      plaintext: Buffer.from(second.plaintext).toString("base64"),
      frame: Buffer.from(second.frame).toString("base64"),
      blobIds: [],
    });
    await remote().postCommit(vaultId, {
      seq: 2,
      epoch: 1,
      clientCommitId: acceptedTwo,
      addsBlobs: [],
      frame: second.frame,
    });
    // This outbox entry is not what the server stored under that id, so save
    // the accepted id separately by re-reading the row is unnecessary: the
    // drain in the call below uses the saved id and gets the first result.
    const third = await manual(3, second.hash, "f3", "third.txt");
    await remote().postCommit(vaultId, { seq: 3, epoch: 1, clientCommitId: "accepted-three", addsBlobs: [], frame: third.frame });

    const bBytes = new TextEncoder().encode("B");
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 4,
      prev: third.hash,
      author,
      intent: { kind: "edit" },
      changes: [await putChange("f4", "b.txt", bBytes)],
      outboxFile: outbox,
      readBlob: async () => bBytes,
      existingPaths: new Map(),
    });
    expect(result.commits).toBe(1);
    expect(result.seq).toBe(5);
    const row = server!.commits(vaultId).find((item) => item.seq === 4)!;
    const plaintext = await decryptCommit({ vaultKey, epoch: row.epoch, vaultId, seq: 4, frame: row.frame } as never);
    const commit = JSON.parse(Buffer.from(plaintext).toString("utf8")) as { prev: string };
    expect(commit.prev).toBe(third.hash);
  });

  it("clears a pending outbox whose blob is gone and commits the new round", async () => {
    const ghost = new TextEncoder().encode(
      JSON.stringify(
        buildCommit({
          seq: 1,
          prev: null,
          author,
          at: new Date().toISOString(),
          intent: { kind: "edit" },
          changes: [
            { op: "put", fileId: "ghost", path: "ghost.txt", kind: "file", hash: "0".repeat(64), size: 1, blobId: "bGHOST".padEnd(44, "a"), epoch: 1, base: null },
          ],
        }),
      ),
    );
    const ghostFrame = await encryptCommit({ vaultKey, epoch: 1, vaultId, seq: 1, plaintext: ghost });
    await saveOutbox(outbox, {
      seq: 1,
      epoch: 1,
      clientCommitId: newClientCommitId(),
      plaintext: Buffer.from(ghost).toString("base64"),
      frame: Buffer.from(ghostFrame).toString("base64"),
      blobIds: ["bGHOST".padEnd(44, "a")],
    });
    const bytes = new TextEncoder().encode("real");
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [await putChange("f1", "real.txt", bytes)],
      outboxFile: outbox,
      readBlob: async () => bytes,
      existingPaths: new Map(),
    });
    expect(result.commits).toBe(1);
    expect(await loadOutbox(outbox)).toBeNull();
    expect(server!.commits(vaultId)).toHaveLength(1);
  });

  it("re-uploads an old-epoch blob under the current epoch with a new id", async () => {
    const bytes = new TextEncoder().encode("epoch");
    const oldKey = new Uint8Array(32).fill(9);
    const newKey = vaultKey;
    const oldBlobId = await computeBlobId(oldKey, vaultId, bytes);
    const newBlobId = await computeBlobId(newKey, vaultId, bytes);
    expect(newBlobId).not.toBe(oldBlobId);
    server!.setVaultEpoch(vaultId, 2);
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 2,
      vaultKey: newKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [
        { op: "put", fileId: "f1", path: "epoch.txt", kind: "file", hash: "0".repeat(64), size: bytes.length, blobId: oldBlobId, epoch: 1, base: null },
      ],
      outboxFile: outbox,
      readBlob: async () => bytes,
      existingPaths: new Map(),
    });
    expect(result.commits).toBe(1);
    expect(server!.commits(vaultId)[0]!.addsBlobs).toEqual([newBlobId]);
  });

  it("logs and skips a corrupt outbox, then commits the round", async () => {
    await import("node:fs/promises").then(({ writeFile }) => writeFile(outbox, "not json"));
    const logs: string[] = [];
    const bytes = new TextEncoder().encode("after corrupt");
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [await putChange("f1", "ok.txt", bytes)],
      outboxFile: outbox,
      readBlob: async () => bytes,
      existingPaths: new Map(),
      log: (event) => logs.push(event),
    });
    expect(logs).toEqual(["outbox_unreadable"]);
    expect(result.commits).toBe(1);
  });

  it("refuses a stale base and a stale epoch", async () => {
    const bytes = new TextEncoder().encode("stale");
    const change = await putChange("f1", "stale.txt", bytes);
    const base = {
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" } as const,
      changes: [change],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
    };
    await uploadRound(base);
    await expect(uploadRound({ ...base, outboxFile: join(dir, "stale.json") })).rejects.toMatchObject({ code: "stale" });
    server!.setVaultEpoch(vaultId, 2);
    await expect(
      uploadRound({ ...base, seq: 2, prev: "abc", outboxFile: join(dir, "epoch.json") }),
    ).rejects.toMatchObject({ code: "stale_epoch" });
  });

  it("re-uploads a blob after missing_blob and retries the commit", async () => {
    const bytes = new TextEncoder().encode("missing");
    const change = await putChange("f1", "missing.txt", bytes);
    const inner = remote();
    let puts = 0;
    const flaky = {
      ...inner,
      headBlob: async () => false,
      putBlob: async (...args: Parameters<typeof inner.putBlob>) => {
        puts += 1;
        if (puts === 1) return;
        return inner.putBlob(...args);
      },
      postCommit: inner.postCommit.bind(inner),
      listCommits: inner.listCommits.bind(inner),
      putSnapshot: inner.putSnapshot.bind(inner),
      latestSnapshot: inner.latestSnapshot.bind(inner),
    };
    const result = await uploadRound({
      remote: flaky,
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
      sleep: async () => undefined,
    });
    expect(result.commits).toBe(1);
  });

  it("writes an idempotent snapshot with every live blob", async () => {
    const bytes = new TextEncoder().encode("snap");
    const change = await putChange("f1", ".trash/abc/page.md", bytes);
    const blobId = change.op === "put" ? change.blobId : "";
    await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
    });
    const manifest = {
      files: new Map([["f1", { fileId: "f1", path: ".trash/abc/page.md", kind: "page" as const, hash: "0".repeat(64), size: 4, blobId, epoch: 1 }]]),
      folders: new Set<string>(),
    };
    const params = {
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      manifest,
      seq: 1,
      prev: null,
      commitsSinceSnapshot: 1,
      commitBytesSinceSnapshot: 0,
      maxCommits: 1,
    };
    expect(await maybeWriteSnapshot(params)).toBe(true);
    expect(await remote().latestSnapshot(vaultId)).toMatchObject({ seq: 1, epoch: 1 });
    expect(server!.snapshots(vaultId)[0]!.liveBlobs).toEqual([blobId]);
    expect(await maybeWriteSnapshot(params)).toBe(false);
  });

  it("A-2 peak memory stays under size/4 + 32 MB; the buffered path can fail it", { timeout: 180_000 }, async () => {
    const { createReadStream } = await import("node:fs");
    const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createBlobIdHasher } = await import("@gumply/sync-crypto");
    const root = await mkdtemp(join(tmpdir(), "gumply-a2-"));
    const path = join(root, "big.bin");
    const size = 90 * 1024 * 1024;
    const bound = size / 4 + 32 * 1024 * 1024;
    await writeFile(path, Buffer.alloc(size, 3));
    const hasher = await createBlobIdHasher(vaultKey, vaultId);
    for await (const chunk of createReadStream(path)) hasher.update(chunk as Uint8Array);
    const blobId = hasher.digest();
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose_gc");
    const gc = vm.runInNewContext("gc") as () => void;
    const sample = (peak: { value: number }, baseline: number) => {
      gc();
      const usage = process.memoryUsage();
      peak.value = Math.max(peak.value, usage.heapUsed + usage.arrayBuffers - baseline);
    };
    const run = async (streamed: boolean): Promise<number> => {
      const peak = { value: 0 };
      const fake = {
        headBlob: async () => false,
        putBlob: async () => undefined,
        putBlobStream: async (_v: string, _b: string, _e: number, body: any) => {
          for await (const chunk of body) sample(peak, baseline.value);
        },
        postCommit: async () => ({ seq: 1 }),
        listCommits: async () => ({ commits: [], head: 0 }),
        putSnapshot: async () => undefined,
        latestSnapshot: async () => null,
      };
      const baseline = { value: 0 };
      const buffer = streamed ? undefined : new Uint8Array(await readFile(path));
      (globalThis as { gc?: () => void }).gc?.();
      baseline.value = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
      const timer = setInterval(() => sample(peak, baseline.value), 10);
      try {
        await uploadRound({
          remote: fake as never,
          vaultId,
          epoch: 1,
          vaultKey,
          seq: 1,
          prev: null,
          author,
          intent: { kind: "initial" },
          changes: [{ op: "put", fileId: "f1", path: "big.bin", kind: "file", hash: "0".repeat(64), size, blobId, epoch: 1, base: null }],
          outboxFile: join(root, `${streamed ? "stream" : "buffer"}.json`),
          readBlob: async () => buffer!,
          ...(streamed ? { blobFile: () => ({ path, size }) } : {}),
          existingPaths: new Map(),
        });
      } finally {
        clearInterval(timer);
      }
      return peak.value;
    };
    try {
      expect(await run(true)).toBeLessThan(bound);
      expect(await run(false)).toBeGreaterThan(bound);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("A-7 page edits commit before a large attachment upload starts", { timeout: 180_000 }, async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "gumply-a7-"));
    const path = join(root, "big.bin");
    const size = 9 * 1024 * 1024;
    await writeFile(path, Buffer.alloc(size, 5));
    const pageBytes = new TextEncoder().encode("page\n");
    const largeId = await computeBlobId(vaultKey, vaultId, new Uint8Array(Buffer.alloc(size, 5)));
    const pageId = await computeBlobId(vaultKey, vaultId, pageBytes);
    const events: string[] = [];
    let seq = 0;
    const fake = {
      headBlob: async () => false,
      putBlob: async () => { events.push("small-blob"); },
      putBlobStream: async (_v: string, _b: string, _e: number, body: any) => {
        events.push("large-stream");
        for await (const _chunk of body) { /* consume */ }
      },
      postCommit: async (_v: string, input: any) => {
        events.push(`commit-${input.seq}`);
        seq = input.seq;
        return { seq: input.seq };
      },
      listCommits: async () => ({ commits: [], head: seq }),
      putSnapshot: async () => undefined,
      latestSnapshot: async () => null,
    };
    try {
      await uploadRound({
        remote: fake as never,
        vaultId,
        epoch: 1,
        vaultKey,
        seq: 1,
        prev: null,
        author,
        intent: { kind: "edit" },
        changes: [
          { op: "put", fileId: "page", path: "Plan.md", kind: "page", hash: "0".repeat(64), size: pageBytes.length, blobId: pageId, epoch: 1, base: null },
          { op: "put", fileId: "big", path: "big.bin", kind: "file", hash: "0".repeat(64), size, blobId: largeId, epoch: 1, base: null },
        ],
        outboxFile: join(root, "outbox.json"),
        readBlob: async () => pageBytes,
        blobFile: (change) => (change.fileId === "big" ? { path, size } : null),
        existingPaths: new Map(),
      });
      expect(events.indexOf("commit-1")).toBeLessThan(events.indexOf("large-stream"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("A-3 a file rewritten between the two passes aborts with no commit", { timeout: 120_000 }, async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "gumply-a3-"));
    const path = join(root, "big.bin");
    const first = Buffer.alloc(9 * 1024 * 1024, 1);
    await writeFile(path, first);
    const blobId = await computeBlobId(vaultKey, vaultId, new Uint8Array(first));
    let commits = 0;
    let stored = false;
    const fake = {
      headBlob: async () => false,
      putBlob: async () => { stored = true; },
      putBlobStream: async (_v: string, _b: string, _e: number, body: any, _len: number) => {
        await writeFile(path, Buffer.alloc(9 * 1024 * 1024, 2));
        for await (const _chunk of body) { /* consume: pass 2 sees the changed bytes */ }
        stored = true;
      },
      postCommit: async () => { commits += 1; return { seq: 1 }; },
      listCommits: async () => ({ commits: [], head: 0 }),
      putSnapshot: async () => undefined,
      latestSnapshot: async () => null,
    };
    const change = {
      op: "put" as const,
      fileId: "f1",
      path: "big.bin",
      kind: "file" as const,
      hash: "0".repeat(64),
      size: first.length,
      blobId,
      epoch: 1,
      base: null,
    };
    try {
      const result = await uploadRound({
        remote: fake as never,
        vaultId,
        epoch: 1,
        vaultKey,
        seq: 1,
        prev: null,
        author,
        intent: { kind: "initial" },
        changes: [change],
        outboxFile: join(root, "outbox.json"),
        readBlob: async () => first,
        blobFile: () => ({ path, size: first.length }),
        existingPaths: new Map(),
      });
      expect(result.changed).toEqual(["big.bin"]);
      expect(commits).toBe(0);
      expect(stored).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a file that grows or shrinks during pass 2 is refused with no commit", { timeout: 120_000 }, async () => {
    const { mkdtemp, writeFile, truncate, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "gumply-a3b-"));
    const path = join(root, "big.bin");
    const size = 9 * 1024 * 1024;
    for (const variant of ["grow", "shrink"] as const) {
      await writeFile(path, Buffer.alloc(size, 1));
      const blobId = await computeBlobId(vaultKey, vaultId, new Uint8Array(Buffer.alloc(size, 1)));
      let commits = 0;
      const fake = {
        headBlob: async () => false,
        putBlob: async () => undefined,
        putBlobStream: async (_v: string, _b: string, _e: number, body: any) => {
          if (variant === "grow") await writeFile(path, Buffer.alloc(size + 1, 1));
          else await truncate(path, size - 1);
          for await (const _chunk of body) { /* consume */ }
        },
        postCommit: async () => { commits += 1; return { seq: 1 }; },
        listCommits: async () => ({ commits: [], head: 0 }),
        putSnapshot: async () => undefined,
        latestSnapshot: async () => null,
      };
      const result = await uploadRound({
        remote: fake as never,
        vaultId,
        epoch: 1,
        vaultKey,
        seq: 1,
        prev: null,
        author,
        intent: { kind: "initial" },
        changes: [{ op: "put", fileId: "f1", path: "big.bin", kind: "file", hash: "0".repeat(64), size, blobId, epoch: 1, base: null }],
        outboxFile: join(root, `${variant}.json`),
        readBlob: async () => { throw new Error("must stream"); },
        blobFile: () => ({ path, size }),
        existingPaths: new Map(),
      });
      expect(result.changed).toEqual(["big.bin"]);
      expect(commits).toBe(0);
    }
    await rm(root, { recursive: true, force: true });
  });

  it("lists an over-cap file as too large and commits nothing", async () => {
    const bytes = new TextEncoder().encode("1234567890");
    const change = await putChange("f1", "big.bin", bytes);
    const result = await uploadRound({
      remote: remote(),
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "initial" },
      changes: [change],
      existingPaths: new Map(),
      outboxFile: outbox,
      readBlob: async () => bytes,
      maxBlobBytes: 3,
    });
    expect(result.commits).toBe(0);
    expect(result.tooLarge).toEqual(["big.bin"]);
  });
});

  it("W-8: a stop between parts keeps the uncommitted files for the next round", async () => {
    const bytes = [new TextEncoder().encode("one"), new TextEncoder().encode("two"), new TextEncoder().encode("three")];
    const changes = [await putChange("s1", "one.txt", bytes[0]!), await putChange("s2", "two.txt", bytes[1]!), await putChange("s3", "three.txt", bytes[2]!)];
    let posts = 0;
    let stop = false;
    const inner = remote();
    const wrapped = {
      ...inner,
      postCommit: async (...args: Parameters<typeof inner.postCommit>) => {
        const result = await inner.postCommit(...args);
        posts += 1;
        if (posts === 1) stop = true;
        return result;
      },
    } as typeof inner;
    const params = {
      remote: wrapped,
      vaultId,
      epoch: 1,
      vaultKey,
      seq: 1,
      prev: null,
      author,
      intent: { kind: "edit" as const },
      changes,
      outboxFile: outbox,
      readBlob: async (change: Extract<Change, { op: "put" }>) => bytes[Number(change.fileId.slice(1)) - 1]!,
      existingPaths: new Map<string, string>(),
      maxCommitBytes: 800,
      shouldStop: () => stop,
    };
    const first = await uploadRound(params);
    expect(first.commits).toBe(1);
    expect(first.stopped).toBe(true);
    stop = false;
    const second = await uploadRound({ ...params, changes: changes.slice(first.committedChanges.length), seq: first.seq, prev: first.prev });
    expect(second.commits + first.commits).toBe(3);
    const ids = server!.commits(vaultId).map((row) => row.clientCommitId);
    expect(new Set(ids).size).toBe(3);
  });

describe("names before commit", () => {
  it("renames portable clashes and reserved names to conflict copies", () => {
    const now = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(conflictCopyName("Note.md", "Laptop", now)).toBe(
      "Note (Gumply sync conflict 2026-01-02 030405 Laptop).md",
    );
    expect(conflictCopyName("Note.md", "Ada (work)", now)).toBe(
      "Note (Gumply sync conflict 2026-01-02 030405 Ada work).md",
    );
    const changes = resolveNameClashes(
      [{ op: "put", fileId: "f1", path: "Plan.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Map([["plan.md", "other"]]),
      "Laptop",
      now,
    );
    expect(changes.changes[0]).toMatchObject({ path: "Plan (Gumply sync conflict 2026-01-02 030405 Laptop).md" });
    expect(changes.renamed).toEqual([
      { fileId: "f1", from: "Plan.md", to: "Plan (Gumply sync conflict 2026-01-02 030405 Laptop).md" },
    ]);
    const reserved = resolveNameClashes(
      [{ op: "put", fileId: "f2", path: "aux.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Map(),
      "Laptop",
      now,
    );
    expect(reserved.changes[0]).toMatchObject({ path: "aux (Gumply sync conflict 2026-01-02 030405 Laptop).md" });
    const inFolder = "Notes/Plan (Gumply sync conflict 2026-01-02 030405 Laptop).md";
    const folder = resolveNameClashes(
      [{ op: "put", fileId: "f3", path: "Notes/Plan.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Map([["notes/plan.md", "other"], [inFolder.toLowerCase(), "other2"]]),
      "Laptop",
      now,
    );
    expect(folder.changes[0]).toMatchObject({
      path: "Notes/Plan (Gumply sync conflict 2026-01-02 030405 Laptop) 2.md",
    });

    const own = resolveNameClashes(
      [{ op: "put", fileId: "f1", path: "Plan.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Map([["plan.md", "f1"]]),
      "Laptop",
      now,
    );
    expect(own.changes[0]).toMatchObject({ path: "Plan.md" });
  });
});
