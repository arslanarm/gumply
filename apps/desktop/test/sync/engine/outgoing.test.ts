import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeBlobId } from "@gumply/sync-crypto";
import type { SyncDatabase } from "../../../../sync-api/src/database.js";
import { migrate } from "../../../../sync-api/src/migrate.js";
import { startSyncApi, type RunningSyncApi } from "../../../../sync-api/src/start.js";
import { asSqlDatabase } from "../../../../sync-api/test/support/pglite.js";
import { SyncApiError } from "../../../src/sync/client.js";
import { buildCommit, addsBlobs } from "../../../src/sync/engine/commit.js";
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
      outboxFile: outbox,
      readBlob: async () => bytes,
      sleep: async () => undefined,
    });
    expect(result.commits).toBe(1);
    const rows = await db.query<{ count: string }>("select count(*)::text as count from vault_commits where vault_id = $1", [vaultId]);
    expect(rows.rows[0]!.count).toBe("1");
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
      outboxFile: outbox,
      readBlob: async () => bytes,
      maxBlobBytes: 3,
    });
    expect(result.commits).toBe(0);
    expect(result.tooLarge).toEqual(["big.bin"]);
  });
});

describe("names before commit", () => {
  it("renames portable clashes and reserved names to conflict copies", () => {
    const now = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(conflictCopyName("Note.md", "Laptop", now)).toBe(
      "Note (Gumply sync conflict 2026-01-02 030405 Laptop).md",
    );
    const changes = resolveNameClashes(
      [{ op: "put", fileId: "f1", path: "Plan.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Set(["plan.md"]),
      "Laptop",
      now,
    );
    expect(changes[0]).toMatchObject({ path: "Plan (Gumply sync conflict 2026-01-02 030405 Laptop).md" });
    const reserved = resolveNameClashes(
      [{ op: "put", fileId: "f2", path: "aux.md", kind: "page", hash: "0".repeat(64), size: 1, blobId: "b".padEnd(44, "a"), epoch: 1, base: null }],
      new Set(),
      "Laptop",
      now,
    );
    expect(reserved[0]).toMatchObject({ path: "aux (Gumply sync conflict 2026-01-02 030405 Laptop).md" });
  });
});
