import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeBlobId, decryptCommit, encryptCommit, frameHash } from "@gumply/sync-crypto";
import type { SyncDatabase } from "../../../../sync-api/src/database.js";
import { migrate } from "../../../../sync-api/src/migrate.js";
import { startSyncApi, type RunningSyncApi } from "../../../../sync-api/src/start.js";
import { asSqlDatabase } from "../../../../sync-api/test/support/pglite.js";
import { SyncApiError } from "../../../src/sync/client.js";
import { buildCommit, addsBlobs } from "../../../src/sync/engine/commit.js";
import { loadOutbox, newClientCommitId, saveOutbox } from "../../../src/sync/engine/outbox.js";
import { conflictCopyName, resolveNameClashes } from "../../../src/sync/engine/names.js";
import { maybeWriteSnapshot, uploadRound } from "../../../src/sync/engine/outgoing.js";
import { createHttpRemote } from "../../../src/sync/engine/remote.js";
import type { Change } from "../../../src/sync/engine/types.js";

let raw: PGlite;
let db: ReturnType<typeof asSqlDatabase>;
let running: RunningSyncApi | null = null;
let vaultId = "";
let dir = "";
let outbox = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

beforeEach(async () => {
  raw = new PGlite();
  db = asSqlDatabase(raw);
  await migrate(db);
  await db.query("insert into accounts (id, oidc_issuer, oidc_subject) values ($1, 'https://issuer.test', 'ada')", [accountId]);
  const vault = await db.query<{ id: string }>("insert into vaults default values returning id");
  vaultId = vault.rows[0]!.id;
  await db.query("insert into vault_members (vault_id, account_id, role) values ($1, $2, 'owner')", [vaultId, accountId]);
  dir = await mkdtemp(join(tmpdir(), "gumply-outgoing-"));
  outbox = join(dir, "outbox.json");
  running = await startSyncApi({
    config: {
      env: "test",
      host: "127.0.0.1",
      port: 0,
      databaseUrl: null,
      logLevel: "error",
      oidc: null,
      blobs: { kind: "fs", dir: join(dir, "blobs") },
    },
    gcIntervalMs: 60_000,
    database: { ...db, close: async () => undefined } as unknown as SyncDatabase,
    deps: {
      checkDatabase: async () => true,
      auth: {
        logger: undefined as never,
        verify: async () => ({ issuer: "https://issuer.test", subject: "ada" }),
        resolveAccount: async () => ({ id: accountId }),
      },
      isAllowlisted: async () => true,
      deviceSession: async (c: any, next: any) => {
        c.set("deviceId", deviceId);
        await next();
      },
    },
  });
});
afterEach(async () => {
  await running?.close();
  running = null;
  await raw.close();
  await rm(dir, { recursive: true, force: true });
});

function remote() {
  return createHttpRemote({
    baseUrl: () => `http://127.0.0.1:${running!.port}`,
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
    const row = await db.query<{ adds_blobs: string[] }>("select adds_blobs from vault_commits where vault_id = $1", [vaultId]);
    expect(row.rows[0]!.adds_blobs).toEqual([change.op === "put" ? change.blobId : ""]);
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
    const rows = await db.query<{ seq: string; adds_blobs: string[] }>(
      "select seq, adds_blobs from vault_commits where vault_id = $1 order by seq",
      [vaultId],
    );
    expect(rows.rows.map((row) => Number(row.seq))).toEqual(Array.from({ length: result.commits }, (_, index) => index + 1));
    const counters = await db.query<{ frames: string }>("select frames from vault_frame_counters where vault_id = $1 and epoch = 1", [vaultId]);
    // one blob (1 frame) plus one frame per commit
    expect(Number(counters.rows[0]!.frames)).toBe(result.commits + 1);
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
    const rows = await db.query<{ count: string }>("select count(*)::text as count from vault_commits where vault_id = $1", [vaultId]);
    expect(rows.rows[0]!.count).toBe("1");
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
    const rows = await db.query<{ seq: string; epoch: number; frame: Buffer }>(
      "select seq, epoch, frame from vault_commits where vault_id = $1 order by seq",
      [vaultId],
    );
    expect(rows.rows).toHaveLength(2);
    const paths: string[] = [];
    for (const row of rows.rows) {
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
    const row = await db.query<{ seq: string; epoch: number; frame: Buffer }>("select seq, epoch, frame from vault_commits where vault_id = $1", [vaultId]);
    const plaintext = await decryptCommit({
      vaultKey,
      epoch: row.rows[0]!.epoch,
      vaultId,
      seq: Number(row.rows[0]!.seq),
      frame: row.rows[0]!.frame,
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
    const row = await db.query<{ frame: Buffer; epoch: number }>("select frame, epoch from vault_commits where vault_id = $1 and seq = 4", [vaultId]);
    const plaintext = await decryptCommit({ vaultKey, epoch: row.rows[0]!.epoch, vaultId, seq: 4, frame: row.rows[0]!.frame } as never);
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
    const rows = await db.query<{ count: string }>("select count(*)::text as count from vault_commits where vault_id = $1", [vaultId]);
    expect(rows.rows[0]!.count).toBe("1");
  });

  it("re-uploads an old-epoch blob under the current epoch with a new id", async () => {
    const bytes = new TextEncoder().encode("epoch");
    const oldKey = new Uint8Array(32).fill(9);
    const newKey = vaultKey;
    const oldBlobId = await computeBlobId(oldKey, vaultId, bytes);
    const newBlobId = await computeBlobId(newKey, vaultId, bytes);
    expect(newBlobId).not.toBe(oldBlobId);
    await db.query("update vaults set current_key_epoch = 2 where id = $1", [vaultId]);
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
    const row = await db.query<{ adds_blobs: string[] }>("select adds_blobs from vault_commits where vault_id = $1", [vaultId]);
    expect(row.rows[0]!.adds_blobs).toEqual([newBlobId]);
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
    await db.query("update vaults set current_key_epoch = 2 where id = $1", [vaultId]);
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
    const row = await db.query<{ live_blobs: string[] }>("select live_blobs from vault_snapshots where vault_id = $1", [vaultId]);
    expect(row.rows[0]!.live_blobs).toEqual([blobId]);
    expect(await maybeWriteSnapshot(params)).toBe(false);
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
    const rows = await db.query<{ id: string }>("select client_commit_id as id from vault_commits where vault_id = $1", [vaultId]);
    expect(new Set(rows.rows.map((row) => row.id)).size).toBe(3);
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
