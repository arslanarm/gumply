import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHistory, historyDir } from "../../../../server/src/history.js";
import { computeBlobId, decryptCommit } from "@gumply/sync-crypto";
import { VaultStore } from "../../../../server/src/vault-store.js";
import { startTestSyncServer, type TestSyncServer } from "../../../../../packages/sync-test-server/src/index.js";
import { fetchRemoteManifest } from "@gumply/sync-engine";
import { createHttpRemote, type Remote } from "../../../src/sync/engine/remote.js";
import { uploadRound } from "../../../src/sync/engine/outgoing.js";
import type { Change } from "../../../src/sync/engine/types.js";
import { logPlace } from "@gumply/sync-engine/log-place";
import { assertCommitRevives, cameBackApplies, PART_WAIT_CAP_MS, answerHeldBack, isHeldBack, markReader, VaultSync } from "../../../src/sync/engine/loop.js";
import { scratchDir } from "../../../../../test-support/scratch-dir";

let server: TestSyncServer | null = null;
let vaultId = "";
let dir = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

beforeEach(async () => {
  dir = await scratchDir("gumply-loop-");
  server = await startTestSyncServer({ accountId, deviceSession: () => deviceId });
  vaultId = server.createVault(accountId);
});

afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = () =>
  createHttpRemote({
    baseUrl: () => server!.baseUrl,
    getAccessToken: async () => "token",
    getDeviceSession: async () => "session",
  });

interface Device {
  root: string;
  binding: string;
  store: VaultStore;
  remote: Remote;
  sync: VaultSync;
  restart(overrides?: Record<string, unknown>): VaultSync;
}

async function device(name: string, files: Record<string, string> = {}, wrapRemote?: (base: Remote) => Remote, overrides: Record<string, unknown> = {}): Promise<Device> {
  const root = join(dir, name, "vault");
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, text);
  }
  const store = new VaultStore(root);
  await store.init();
  const binding = join(dir, name, "appdata");
  const transport = wrapRemote ? wrapRemote(remote()) : remote();
  const params = {
    root,
    bindingDir: binding,
    vaultId,
    remote: transport,
    store,
    vaultKey,
    keysByEpoch: new Map([[1, vaultKey]]),
    epoch: 1,
    author: { account: accountId, device: deviceId, deviceName: name },
    now: () => new Date("2026-12-08T04:30:05Z"),
    ...overrides,
  };
  return { root, binding, store, remote: transport, sync: new VaultSync(params), restart: (overrides = {}) => new VaultSync({ ...params, ...overrides }) };
}

function manyPages(count: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) files[`n${index}.md`] = `page ${index}\n`;
  return files;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** 8000 bytes per part splits a 60-page delete (move + meta put per page) into 3 parts. */
const SPLIT_BYTES = 8300;

/** Wrap A's transport so its first delete part is held until B has run. */
function gatedRemote(hooks: { onFirstPart: () => void; release: Promise<void>; armed: () => boolean }): (base: Remote) => Remote {
  let posts = 0;
  return (base) => ({
    ...base,
    postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
      const result = await base.postCommit(...args);
      if (hooks.armed()) {
        posts += 1;
        if (posts === 1) {
          hooks.onFirstPart();
          await hooks.release;
        }
      }
      return result;
    },
  });
}

describe("E7 sync loop against the open test server", () => {
  it("uploads an initial page and delivers a later edit with before-sync/sync History", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const b = await device("B", { "Plan.md": "one\n" });
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("one\n");

    await writeFile(join(a.root, "Plan.md"), "two\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("two\n");
    const { entries } = await readHistory(historyDir(b.root, "Plan"));
    expect(entries.some((entry) => entry.reason === "before-sync")).toBe(true);
    expect(entries.some((entry) => entry.reason === "sync")).toBe(true);
  });

  it("W-8: a stopped round leaves the uncommitted files for the next round", async () => {
    let stop = false;
    let posts = 0;
    const a = await device(
      "A",
      { "One.md": "one\n", "Two.md": "two\n", "Three.md": "three\n" },
      (base) => ({
        ...base,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          const result = await base.postCommit(...args);
          posts += 1;
          if (posts === 1) stop = true;
          return result;
        },
      }),
      { shouldStop: () => stop, maxCommitBytes: 800 },
    );
    await a.sync.run();
    expect(posts).toBe(1);
    stop = false;
    await a.restart({ shouldStop: () => false }).run();
    expect(posts).toBe(3);
    const ids = server!.commits(vaultId).map((row) => row.clientCommitId);
    expect(new Set(ids).size).toBe(3);
  });

  it("a stop between the small and large halves keeps the large file for next round", { timeout: 120_000 }, async () => {
    let posts = 0;
    let stop = false;
    const a = await device("A", { "Plan.md": "one\n" }, (base) => ({
      ...base,
      postCommit: async (...args: any[]) => {
        const result = await (base as any).postCommit(...args);
        posts += 1;
        if (posts >= 2) stop = true;
        return result;
      },
    }) as Remote);
    await a.sync.run();
    stop = false;
    await writeFile(join(a.root, "Plan.md"), "two\n");
    const big = Buffer.alloc(9 * 1024 * 1024, 9);
    await writeFile(join(a.root, "big.bin"), big);
    const stopped = await a.restart({ shouldStop: () => stop }).run();
    expect(stopped.stopped).toBe(true);
    const rows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string }> };
    expect(rows.rows.some((row) => row.path === "big.bin")).toBe(false);
    stop = false;
    await a.restart({ shouldStop: () => false }).run();
    const after = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string }> };
    expect(after.rows.some((row) => row.path === "big.bin")).toBe(true);
    expect(Buffer.from(await readFile(join(a.root, "big.bin"))).equals(big)).toBe(true);
  });

  it("serializes concurrent triggers into one round at a time", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const [first, second] = await Promise.all([a.sync.run(), a.sync.run()]);
    expect(first.uploaded + second.uploaded).toBe(1);
    const head = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { head: { seq: number } };
    expect(head.head.seq).toBe(1);
  });

  it("records no base when the commit fails; the next round re-decides the same change", async () => {
    let fail = true;
    const a = await device("A", { "Plan.md": "one\n" }, (base) => ({
      ...base,
      postCommit: async (...args) => {
        if (fail) throw new Error("boom");
        return base.postCommit(...args);
      },
    }));
    await expect(a.sync.run()).rejects.toThrow("boom");
    const index = await readFile(join(dir, "A", "appdata", "index.json"), "utf8").catch(() => null);
    expect(index === null || (JSON.parse(index) as { rows: unknown[] }).rows.length === 0).toBe(true);
    fail = false;
    await a.sync.run();
    const saved = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: unknown[]; head: { seq: number } };
    expect(saved.rows).toHaveLength(1);
    expect(saved.head.seq).toBe(1);
  });

  it("lists an over-cap file as tooLarge and still syncs the rest", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const { writeFile: write, truncate } = await import("node:fs/promises");
    const { MAX_SYNC_BYTES } = await import("../../../src/sync/engine/scan.js");
    await write(join(a.root, "big.bin"), "");
    await truncate(join(a.root, "big.bin"), MAX_SYNC_BYTES + 1);
    const outcome = await a.sync.run();
    expect(outcome.tooLarge).toEqual(["big.bin"]);
    expect(outcome.uploaded).toBe(1);
  });

  it("reads each changed file once; a different second read never reaches the commit", async () => {
    const fs = await import("node:fs/promises");
    let reads = 0;
    const a = await device("A", { "Plan.md": "one\n" }, undefined, {
      readFile: async (path: string) => {
        reads += 1;
        if (reads > 1) return new Uint8Array(Buffer.from("different\n"));
        return new Uint8Array(await fs.readFile(path));
      },
    });
    const outcome = await a.sync.run();
    expect(outcome.uploaded).toBe(1);
    expect(reads).toBe(1);
  });

  it("skips a file when the reused scan hash disagrees with the round's first read", async () => {
    const fs = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const a = await device("A", { "Plan.md": "one\n" });
    const b = await device("B", { "Plan.md": "one\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "two\n");
    await a.sync.run();
    await writeFile(join(b.root, "Plan.md"), "mine\n");
    // Make the index look like the last scan saw "mine", with matching stat.
    const indexFile = join(dir, "B", "appdata", "index.json");
    const index = JSON.parse(await fs.readFile(indexFile, "utf8")) as { rows: Array<Record<string, unknown>> };
    const info = await fs.lstat(join(b.root, "Plan.md"));
    const row = index.rows.find((item) => item.path === "Plan.md")!;
    Object.assign(row, {
      scanSize: info.size,
      scanMtimeMs: info.mtimeMs,
      scanCtimeMs: info.ctimeMs,
      scanIno: info.ino,
      scanHash: createHash("sha256").update("mine\n").digest("hex"),
      scanAt: Date.now() - 10_000,
    });
    await fs.writeFile(indexFile, JSON.stringify(index));

    const stubbed = b.restart({
      readFile: async () => new Uint8Array(Buffer.from("other\n")),
    });
    const skipped = await stubbed.run();
    expect(skipped.uploaded).toBe(0);
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("mine\n");
    const names = await fs.readdir(b.root);
    expect(names.some((name) => name.includes("Gumply sync conflict"))).toBe(false);

    const next = await b.restart({ readFile: undefined }).run();
    expect(next.uploaded + next.applied).toBeGreaterThan(0);
  });

  it("keeps sync state out of the vault", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    await a.sync.run();
    const walk = async (at: string, prefix = ""): Promise<string[]> => {
      const out: string[] = [];
      for (const entry of await (await import("node:fs/promises")).readdir(at, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        out.push(rel);
        if (entry.isDirectory()) out.push(...(await walk(join(at, entry.name), rel)));
      }
      return out;
    };
    const tree = await walk(a.root);
    expect(tree.filter((path) => path.includes("sync") || path.includes("index.json") || path.includes("outbox") || path.includes("state.json"))).toEqual([]);
    expect(tree).toContain("Plan.md");
  });
});

describe("E7 two-device outcomes", () => {
  it("merges edits to different lines from both devices", async () => {
    const base = "one\ntwo\nthree\nfour\nfive\n";
    const a = await device("A", { "Plan.md": base });
    const b = await device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "ONE\ntwo\nthree\nfour\nfive\n");
    await writeFile(join(b.root, "Plan.md"), "one\ntwo\nTHREE\nfour\nfive\n");
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    await b.sync.run();
    const aText = await readFile(join(a.root, "Plan.md"), "utf8");
    const bText = await readFile(join(b.root, "Plan.md"), "utf8");
    expect(aText).toContain("ONE");
    expect(bText).toContain("THREE");
    expect(aText).toContain("THREE");
    expect(bText).toContain("ONE");
  });

  it("makes a conflict copy when both edit the same line", async () => {
    const a = await device("A", { "Plan.md": "same\n" });
    const b = await device("B", { "Plan.md": "same\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "from A\n");
    await writeFile(join(b.root, "Plan.md"), "from B\n");
    await a.sync.run();
    const outcome = await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("from B\n");
    const names = await (await import("node:fs/promises")).readdir(b.root);
    expect(names.some((name) => name.includes("Gumply sync conflict"))).toBe(true);
    expect(outcome.conflictCopies.some((path) => path.includes("Gumply sync conflict"))).toBe(true);
  });

  it("#9gq4f5u7 uploads a server Keep-mine conflict copy as an ordinary new file, without adopting or pairing it", async () => {
    const logs: string[] = [];
    const collect = (line: string) => logs.push(line);
    const a = await device("A", {}, undefined, { log: collect });
    const b = await device("B", {}, undefined, { log: collect });
    const COPY = "Plan (Gumply sync conflict 2026-12-08 043000).md";
    await writeFile(join(a.root, COPY), "the other device's version\n");
    const outA = await a.sync.run();
    expect(outA.uploaded).toBe(1);
    await b.sync.run();
    expect(await readFile(join(a.root, COPY), "utf8")).toBe("the other device's version\n");
    expect(await readFile(join(b.root, COPY), "utf8")).toBe("the other device's version\n");
    await a.sync.run();
    await b.sync.run();
    expect((await readdir(a.root)).filter((name) => name !== ".gumply")).toEqual([COPY]);
    expect((await readdir(b.root)).filter((name) => name !== ".gumply")).toEqual([COPY]);
    await expect(readdir(join(b.root, ".gumply", "conflicts"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(logs.filter((line) => line.startsWith("conflict_copy_legacy"))).toEqual([]);
    expect(logs.filter((line) => line.startsWith("conflict_copy_dropped") || line.startsWith("conflict_copy_adopt_failed"))).toEqual([]);
  });

  it("#9gq4f5u7 pins today's legacy path: a server Keep-mine copy matching an earlier remote copy gets to Trash, both versions stay reachable", async () => {
    const logs: string[] = [];
    const a = await device("A", { "Plan.md": "mine\n" }, undefined, { log: (line: string) => logs.push(line) });
    const b = await device("B", { "Plan.md": "mine\n" });
    await a.sync.run();
    await b.sync.run();
    const EARLIER = "Plan (Gumply sync conflict 2026-12-08 043000 Laptop).md";
    await writeFile(join(a.root, EARLIER), "theirs\n");
    await a.sync.run();
    await b.sync.run();
    // A's Keep-mine copy of the same page and overwritten bytes, with no copy metadata or handoff.
    const LATE = "Plan (Gumply sync conflict 2026-12-08 043010).md";
    await writeFile(join(a.root, LATE), "theirs\n");
    logs.length = 0;
    const out = await a.sync.run();
    const [trashFolder] = await readdir(join(a.root, ".trash"));
    const trashed = `.trash/${trashFolder}/${LATE}`;
    expect(out.uploaded).toBe(0);
    expect(logs).toContain("conflict_copy_legacy:missing");
    expect(logs).toContain(`conflict_copy_dropped:${logPlace(LATE)}:${logPlace(EARLIER)}:${logPlace(trashed)}`);
    expect(logs.filter((line) => line.includes("Plan"))).toEqual([]);
    const copiesIn = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict")).sort();
    expect(await copiesIn(a.root)).toEqual([EARLIER]);
    await expect(readFile(join(a.root, LATE), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    // Both versions remain reachable: the page keeps "mine", the overwritten "theirs" is in the kept
    // remote copy on both devices and in A's Trash copy.
    expect(await readFile(join(a.root, trashed), "utf8")).toBe("theirs\n");
    expect(await readFile(join(a.root, EARLIER), "utf8")).toBe("theirs\n");
    await b.sync.run();
    expect(await copiesIn(b.root)).toEqual([EARLIER]);
    expect(await readFile(join(b.root, EARLIER), "utf8")).toBe("theirs\n");
    for (const root of [a.root, b.root]) expect(await readFile(join(root, "Plan.md"), "utf8")).toBe("mine\n");
  });

  it("#9gq4f5u7 a different-hash server Keep-mine copy uploads as a plain new file and both copies stay", async () => {
    const logs: string[] = [];
    const a = await device("A", { "Plan.md": "mine\n" }, undefined, { log: (line: string) => logs.push(line) });
    const b = await device("B", { "Plan.md": "mine\n" });
    await a.sync.run();
    await b.sync.run();
    const EARLIER = "Plan (Gumply sync conflict 2026-12-08 043000 Laptop).md";
    await writeFile(join(a.root, EARLIER), "theirs\n");
    await a.sync.run();
    await b.sync.run();
    const LATE = "Plan (Gumply sync conflict 2026-12-08 043010).md";
    await writeFile(join(a.root, LATE), "other overwritten version\n");
    logs.length = 0;
    const out = await a.sync.run();
    expect(out.uploaded).toBe(1);
    expect(logs.filter((line) => line.startsWith("conflict_copy_dropped"))).toEqual([]);
    const copiesIn = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict")).sort();
    expect(await copiesIn(a.root)).toEqual([EARLIER, LATE]);
    await b.sync.run();
    expect(await copiesIn(b.root)).toEqual([EARLIER, LATE]);
    await a.sync.run();
    for (const root of [a.root, b.root]) {
      expect(await readFile(join(root, EARLIER), "utf8")).toBe("theirs\n");
      expect(await readFile(join(root, LATE), "utf8")).toBe("other overwritten version\n");
      expect(await readFile(join(root, "Plan.md"), "utf8")).toBe("mine\n");
      expect(await readdir(join(root, ".trash")).catch(() => [])).toEqual([]);
    }
  });

  it("keeps B's edit, gives no note on B, and returns it to A after A's Trash delete", async () => {
    const a = await device("A", { "Plan.md": "base\n" });
    const b = await device("B", { "Plan.md": "base\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "edited on B\n");
    await (await import("node:fs/promises")).rm(join(a.root, "Plan.md"));
    await a.sync.run();
    const bOut = await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("edited on B\n");
    expect(bOut.notes.some((note) => note.kind === "came-back")).toBe(false);
    const aOut = await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("edited on B\n");
    expect(aOut.notes.filter((note) => note.kind === "came-back")).toHaveLength(1);
    const again = await a.sync.run();
    expect(again.uploaded).toBe(0);
    expect(again.notes.some((note) => note.kind === "came-back")).toBe(false);
    const c = await device("C", {});
    const cOut = await c.sync.run();
    expect(cOut.notes.some((note) => note.kind === "came-back")).toBe(false);
  });

  it("shows the note only when the revived put lands outside Trash", () => {
    expect(cameBackApplies(".trash/abc/Plan.md", "Plan.md")).toBe(true);
    expect(cameBackApplies(".trash/abc/Plan.md", ".trash/abc/Plan.md")).toBe(false);
    expect(cameBackApplies("Plan.md", "Plan.md")).toBe(false);
    expect(cameBackApplies(undefined, "Plan.md")).toBe(false);
  });

  it("accepts old commits without revives and refuses a malformed one", () => {
    const base = {
      v: 1 as const,
      prev: null,
      author: { account: "a", device: "d", deviceName: "D" },
      at: "2026-12-08T00:00:00Z",
      intent: { kind: "edit" as const },
    };
    const put = { op: "put" as const, fileId: "f1", path: "A.md", kind: "page" as const, hash: "0".repeat(64), size: 1, blobId: `b${"a".repeat(43)}`, epoch: 1, base: null };
    expect(() => assertCommitRevives({ ...base, changes: [put] })).not.toThrow();
    expect(() => assertCommitRevives({ ...base, changes: [{ ...put, revives: "f0" }] })).not.toThrow();
    expect(() => assertCommitRevives({ ...base, changes: [{ ...put, revives: "f1" }] })).toThrow();
    expect(() => assertCommitRevives({ ...base, changes: [{ ...put, revives: 1 as never }] })).toThrow();
    expect(() => assertCommitRevives({ ...base, changes: [{ op: "remove", fileId: "f1" }] })).not.toThrow();
  });


  it("a phantom Trash row survives offline rounds and recovers online", { timeout: 60_000 }, async () => {
    let blobFail = false;
    const a = await device("A", { "pic.bin": "\u0001\u0002bytes" }, (base) => ({
      ...base,
      getBlob: async (...args: any[]) => {
        if (blobFail) throw new Error("offline blob");
        return (base as any).getBlob(...args);
      },
    }) as Remote);
    const b = await device("B");
    await a.sync.run();
    await b.sync.run();
    const rows = async () => (JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: any[] }).rows;
    blobFail = true;
    await rm(join(a.root, "pic.bin"));
    await a.sync.run();
    expect((await rows())[0].phantom).toBe(true);
    await b.sync.run();
    const second = await a.sync.run();
    expect(second.uploaded).toBe(0);
    expect((await rows())[0].phantom).toBe(true);
    const trashB = async () => readdir(join(b.root, ".trash"), { recursive: true });
    expect((await trashB()).some((name) => name.endsWith("pic.bin"))).toBe(true);
    const bAfter = await b.sync.run();
    expect(bAfter.uploaded).toBe(0);
    expect((await trashB()).some((name) => name.endsWith("pic.bin"))).toBe(true);
    blobFail = false;
    const third = await a.sync.run();
    expect(third.uploaded).toBe(0);
    expect((await rows())[0].phantom).toBe(false);
    const [entry] = (await readdir(join(a.root, ".trash"), { recursive: true })).filter((name) => name.endsWith("pic.bin"));
    expect(entry).toBeDefined();
    expect(await readFile(join(a.root, ".trash", entry!), "utf8")).toContain("bytes");
  });

  it("W-8c: a stopped outside delete leaves one Trash entry per item", { timeout: 60_000 }, async () => {
    const a = await device("A", { "pic.bin": "attachment", "Plan.md": "page" });
    const b = await device("B", { "pic.bin": "attachment", "Plan.md": "page" });
    await a.sync.run();
    await b.sync.run();
    await rm(join(a.root, "pic.bin"));
    await rm(join(a.root, "Plan.md"));
    const stopped = await a.restart({ shouldStop: () => true }).run();
    expect(stopped.uploaded).toBe(0);
    const afterStop = await readdir(join(a.root, ".trash"), { recursive: true }).catch(() => [] as string[]);
    expect(afterStop.filter((name) => name.endsWith("pic.bin") || name.endsWith("Plan.md"))).toHaveLength(0);
    await a.restart({ shouldStop: () => false }).run();
    await b.sync.run();
    const trashA = await readdir(join(a.root, ".trash"), { recursive: true });
    const trashB = await readdir(join(b.root, ".trash"), { recursive: true });
    expect(trashA.filter((name) => name.endsWith("pic.bin"))).toHaveLength(1);
    expect(trashA.filter((name) => name.endsWith("Plan.md"))).toHaveLength(1);
    expect(trashB.filter((name) => name.endsWith("pic.bin"))).toHaveLength(1);
    expect(trashB.filter((name) => name.endsWith("Plan.md"))).toHaveLength(1);
    const pic = trashB.find((name) => name.endsWith("pic.bin"))!;
    expect(await readFile(join(b.root, ".trash", pic), "utf8")).toBe("attachment");
    const plan = trashB.find((name) => name.endsWith("Plan.md"))!;
    expect(await readFile(join(b.root, ".trash", plan), "utf8")).toBe("page");
    const { decryptCommit, frameEpoch } = await import("@gumply/sync-crypto");
    const listed = await remote().listCommits(vaultId, 0, 500);
    const moves: string[] = [];
    const puts: string[] = [];
    for (const item of listed.commits) {
      const frame = new Uint8Array(Buffer.from(item.frame, "base64"));
      const plain = await decryptCommit({ vaultKey, vaultId, epoch: frameEpoch(frame), seq: item.seq, frame, plaintext: new Uint8Array() });
      const commit = JSON.parse(Buffer.from(plain).toString("utf8")) as { changes: Array<{ op: string; path?: string }> };
      for (const change of commit.changes) {
        if (change.op === "move" && change.path?.startsWith(".trash/")) moves.push(change.path);
        if (change.op === "put" && change.path?.startsWith(".trash/")) puts.push(change.path);
      }
    }
    expect(moves.filter((path) => path.endsWith("pic.bin"))).toHaveLength(1);
    expect(moves.filter((path) => path.endsWith("Plan.md"))).toHaveLength(1);
    expect(puts).toHaveLength(2);
  });

  it("W-8: a stop before a phantom delete still reaches the server next round", { timeout: 60_000 }, async () => {
    let blobFail = false;
    const a = await device("A", { "pic.bin": "delete me" }, (base) => ({
      ...base,
      getBlob: async (...args: any[]) => {
        if (blobFail) throw new Error("offline blob");
        return (base as any).getBlob(...args);
      },
    }) as Remote);
    const b = await device("B", { "pic.bin": "delete me" });
    await a.sync.run();
    await b.sync.run();
    blobFail = true;
    await rm(join(a.root, "pic.bin"));
    const stopped = await a.restart({ shouldStop: () => true }).run();
    expect(stopped.uploaded).toBe(0);
    const afterStop = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: any[] };
    const stoppedRow = afterStop.rows.find((row) => row.localPath.includes("pic.bin"));
    expect(stoppedRow?.localPath).toBe("pic.bin");
    expect(stoppedRow?.phantom).toBeFalsy();
    await a.restart({ shouldStop: () => false }).run();
    await b.sync.run();
    const trash = await readdir(join(b.root, ".trash"), { recursive: true });
    expect(trash.some((name) => name.endsWith("pic.bin"))).toBe(true);
  });

  it("B can restore an outside-deleted page from its Trash meta", { timeout: 60_000 }, async () => {
    const a = await device("A", { "Plan.md": "restore me\n" });
    const b = await device("B", { "Plan.md": "restore me\n" });
    await a.sync.run();
    await b.sync.run();
    await rm(join(a.root, "Plan.md"));
    await a.sync.run();
    await b.sync.run();
    const trashId = (await readdir(join(b.root, ".trash")))[0]!;
    expect(await readFile(join(b.root, ".trash", trashId, "meta.json"), "utf8")).toContain("Plan.md");
    await b.store.restore(trashId);
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("restore me\n");
  });

  it("a large file changing during pass 2 is skipped and uploads next round", { timeout: 120_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v1 = Buffer.alloc(size, 1);
    const v2 = Buffer.alloc(size, 2);
    const v3 = Buffer.alloc(size, 3);
    let mutate = false;
    const a = await device("A", { "Plan.md": "one\n" }, (base) => ({
      ...base,
      putBlobStream: async (...args: any[]) => {
        if (mutate) {
          mutate = false;
          await writeFile(join(a.root, "big.bin"), v3);
        }
        return (base as any).putBlobStream(...args);
      },
    }) as Remote);
    const b = await device("B", { "Plan.md": "one\n" });
    await writeFile(join(a.root, "big.bin"), v1);
    await a.sync.run();
    await b.sync.run();
    const beforeRows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as {
      rows: Array<{ path: string; fileId: string; base: string }>;
    };
    const bigRow = beforeRows.rows.find((row) => row.path === "big.bin")!;
    await writeFile(join(a.root, "Plan.md"), "two\n");
    await writeFile(join(a.root, "big.bin"), v2);
    mutate = true;
    const first = await a.sync.run();
    expect(first.changed).toContain("big.bin");
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("two\n");
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(v1)).toBe(true);
    const rows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as {
      rows: Array<{ path: string; fileId: string; base: string }>;
    };
    const kept = rows.rows.find((row) => row.path === "big.bin")!;
    expect(kept.fileId).toBe(bigRow.fileId);
    expect(kept.base).toBe(createHash("sha256").update(v1).digest("hex"));
    expect((await readdir(a.root)).filter((name) => !name.startsWith(".")).sort()).toEqual(["Plan.md", "big.bin"]);
    await writeFile(join(a.root, "big.bin"), v2);
    await a.sync.run();
    await b.sync.run();
    expect(Buffer.from(await readFile(join(a.root, "big.bin"))).equals(v2)).toBe(true);
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(v2)).toBe(true);
    expect((await readdir(b.root)).filter((name) => !name.startsWith(".")).sort()).toEqual(["Plan.md", "big.bin"]);
    const bRows = JSON.parse(await readFile(join(dir, "B", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string; fileId: string }> };
    expect(bRows.rows.find((row) => row.path === "big.bin")?.fileId).toBe(bigRow.fileId);
    // Third round: no duplicate ids, no copy and nothing in Trash.
    await a.sync.run();
    await b.sync.run();
    for (const [root, expected] of [
      [a.root, v2],
      [b.root, v2],
    ] as const) {
      expect((await readdir(root)).filter((name) => !name.startsWith(".")).sort()).toEqual(["Plan.md", "big.bin"]);
      expect(Buffer.from(await readFile(join(root, "big.bin"))).equals(expected)).toBe(true);
      const trash = await readdir(join(root, ".trash"), { recursive: true }).catch(() => []);
      expect(trash.some((name) => name.endsWith("big.bin"))).toBe(false);
    }
  });

  it("a new large file changing during pass 2 uploads once next round", { timeout: 120_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v1 = Buffer.alloc(size, 4);
    const v2 = Buffer.alloc(size, 5);
    let mutate = false;
    const a = await device("A", {}, (base) => ({
      ...base,
      putBlobStream: async (...args: any[]) => {
        if (mutate) {
          mutate = false;
          await writeFile(join(a.root, "new.bin"), v2);
        }
        return (base as any).putBlobStream(...args);
      },
    }) as Remote);
    const b = await device("B", {});
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "new.bin"), v1);
    mutate = true;
    const first = await a.sync.run();
    expect(first.changed).toContain("new.bin");
    const rows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string }> };
    expect(rows.rows.some((row) => row.path === "new.bin")).toBe(false);
    await a.sync.run();
    await b.sync.run();
    expect(Buffer.from(await readFile(join(b.root, "new.bin"))).equals(v2)).toBe(true);
  });

  it("a phantom outside delete still carries meta so B can restore", { timeout: 60_000 }, async () => {
    let blobFail = false;
    const a = await device("A", { "pic.bin": "restore me" }, (base) => ({
      ...base,
      getBlob: async (...args: any[]) => {
        if (blobFail) throw new Error("offline blob");
        return (base as any).getBlob(...args);
      },
    }) as Remote);
    const b = await device("B", { "pic.bin": "restore me" });
    await a.sync.run();
    await b.sync.run();
    const oldId = (JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: any[] }).rows[0].fileId as string;
    blobFail = true;
    await rm(join(a.root, "pic.bin"));
    await a.sync.run();
    await b.sync.run();
    const trashId = (await readdir(join(b.root, ".trash")))[0]!;
    await b.store.restore(trashId);
    await b.sync.run();
    blobFail = false;
    await a.sync.run();
    const rows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: any[] };
    expect(rows.rows.find((row) => row.fileId === oldId)?.phantom).toBeFalsy();
  });

  it("A-1 a 60 MB attachment streams upload and downloads byte-identically", { timeout: 180_000 }, async () => {
    const bytes = Buffer.alloc(60 * 1024 * 1024);
    for (let offset = 0; offset < bytes.length; offset += 4096) bytes[offset] = offset % 251;
    const a = await device("A", {});
    await writeFile(join(a.root, "big.bin"), bytes);
    await a.sync.run();
    const b = await device("B", {});
    await b.sync.run();
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(bytes)).toBe(true);
    const blobId = await computeBlobId(vaultKey, vaultId, new Uint8Array(bytes));
    const rows = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string; blobId: string }> };
    expect(rows.rows.find((row) => row.path === "big.bin")?.blobId).toBe(blobId);
    // B's index records the same blob id, and its copy is byte-identical.
    const bRows = JSON.parse(await readFile(join(dir, "B", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string; blobId: string; base: string }> };
    expect(bRows.rows.find((row) => row.path === "big.bin")?.blobId).toBe(blobId);
    expect(bRows.rows.find((row) => row.path === "big.bin")?.base).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("A-2 a 90 MB download stays under size/4 + 32 MB of extra heap", { timeout: 180_000 }, async () => {
    const size = 90 * 1024 * 1024;
    const bound = size / 4 + 32 * 1024 * 1024;
    let bytes: Buffer | null = Buffer.alloc(size, 7);
    const a = await device("A", {});
    await writeFile(join(a.root, "big.bin"), bytes);
    await a.sync.run();
    let streamed = 0;
    const b = await device("B", {}, (base) => ({
      ...base,
      getBlobStream: async (...args) => {
        streamed += 1;
        return (base as any).getBlobStream(...args);
      },
    }) as Remote);
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose_gc");
    const gc = vm.runInNewContext("gc") as () => void;
    // V8 frees ArrayBuffer memory on a background thread after a GC, so one gc() can leave
    // garbage in `arrayBuffers`: a baseline full of it hid a whole buffered download, and a late
    // sweep counted every chunk ever received. A second GC first finishes the previous sweep.
    // `external`, not `arrayBuffers` (#7azjdm6g): decrypted frames are counted only in
    // `external`, so a mutant holding the whole 90 MB of plaintext passed with a 13 MB peak.
    const settled = () => {
      gc();
      gc();
      const usage = process.memoryUsage();
      return usage.heapUsed + usage.external;
    };
    // Paced by its own cost (#nb4szqib): each sample is two full GCs, ~13 ms here but much more
    // on CI, where a fixed 20 ms interval ran samples back to back and the test took 100 s of its
    // 180 s. Waiting max(20 ms, 3 × the last sample's cost) keeps sampling at ≤ 25% of the run on
    // any machine. A buffered download holds its memory for the whole run, so it is still seen:
    // streamed peaks ~17 MB, the buffered control ~272 MB, a plaintext-holding mutant ~97 MB.
    const measure = async (phase: string, run: () => Promise<unknown>): Promise<number> => {
      const baseline = settled();
      let peak = 0;
      let samples = 0;
      let sampling = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sample = () => {
        const t = performance.now();
        peak = Math.max(peak, settled() - baseline);
        const cost = performance.now() - t;
        samples += 1;
        sampling += cost;
        timer = setTimeout(sample, Math.max(20, 3 * cost));
      };
      const t0 = performance.now();
      timer = setTimeout(sample, 20);
      try {
        await run();
      } finally {
        clearTimeout(timer);
      }
      // Counts only, so a slow CI run shows whether the time went to sampling (GC) or the work.
      console.log(`[A-2] ${phase}: ${Math.round(performance.now() - t0)} ms, ${samples} samples, ${Math.round(sampling)} ms sampling`);
      return peak;
    };
    const download = await measure("download", () => b.sync.run());
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(bytes!)).toBe(true);
    expect(streamed).toBeGreaterThan(0);
    expect(download).toBeLessThan(bound);
    bytes = null;
    let next: Buffer | null = Buffer.alloc(size, 8);
    await writeFile(join(a.root, "big.bin"), next);
    await a.sync.run();
    const fastForward = await measure("fast-forward", () => b.sync.run());
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(next!)).toBe(true);
    next = null;
    expect(fastForward).toBeLessThan(bound);
    // Control: the same 90 MB through getBlob/openBlob must exceed the bound,
    // otherwise this measurement cannot see a buffered body.
    const buffered = await device("C", {}, (base) => ({ ...base, getBlobStream: undefined as never }));
    const control = await measure("buffered control", () => buffered.sync.run());
    expect(control).toBeGreaterThan(bound);
    // Fast-forward store path in isolation: old attachment bytes must not be read.
    const ffRoot = join(dir, "A2ff");
    await mkdir(ffRoot, { recursive: true });
    const ffStore = new VaultStore(ffRoot);
    await ffStore.init();
    await writeFile(join(ffRoot, "big.bin"), Buffer.alloc(size, 1));
    const source = join(ffRoot, "source.bin");
    await writeFile(source, Buffer.alloc(size, 2));
    const storePeak = await measure("store fast-forward", () => ffStore.syncWriteFromFile({ path: "big.bin", sourcePath: source, kind: "file", history: "sync-before", client: "A" }));
    expect(storePeak).toBeLessThan(bound);
    expect(ffStore.syncReadOldBytes).toBe(0);
  });

  it("A-4 a tampered last frame or short body leaves the target untouched", { timeout: 120_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v1 = Buffer.alloc(size, 11);
    const v2 = Buffer.alloc(size, 22);
    const a = await device("A", {});
    let mode: "pass" | "tamper" | "short" = "pass";
    const logs: string[] = [];
    const b2 = await device(
      "B",
      {},
      (base) => ({
        ...base,
        getBlobStream: async (vault: string, blobId: string) => {
          const real = await base.getBlobStream!(vault, blobId);
          // A-4 only: hold the body so the last frame can be damaged.
          const chunks: Uint8Array[] = [];
          for await (const chunk of real.stream) chunks.push(chunk as Uint8Array);
          let body = Buffer.concat(chunks);
          if (mode === "tamper") {
            body = Buffer.from(body);
            body[body.length - 1] = body[body.length - 1]! ^ 0xff;
          } else if (mode === "short") {
            body = body.subarray(0, body.length - 10);
          }
          return { stream: Readable.from([body]), epoch: real.epoch };
        },
      }),
      { log: (event: string) => logs.push(event) },
    );
    await writeFile(join(a.root, "big.bin"), v1);
    await a.sync.run();
    await b2.sync.run();
    expect(Buffer.from(await readFile(join(b2.root, "big.bin"))).equals(v1)).toBe(true);
    await writeFile(join(a.root, "big.bin"), v2);
    await a.sync.run();
    const baseHref = createHash("sha256").update(v1).digest("hex");
    for (const bad of ["tamper", "short"] as const) {
      mode = bad;
      await expect(b2.sync.run()).rejects.toThrow();
      expect(Buffer.from(await readFile(join(b2.root, "big.bin"))).equals(v1)).toBe(true);
      const rows = JSON.parse(await readFile(join(dir, "B", "appdata", "index.json"), "utf8")) as { rows: Array<{ path: string; base: string }> };
      expect(rows.rows.find((row) => row.path === "big.bin")?.base).toBe(baseHref);
      const temp = await readdir(join(b2.root, ".gumply", "tmp")).catch(() => [] as string[]);
      expect(temp).toEqual([]);
    }
    expect(logs.some((event) => event.startsWith("download_failed:"))).toBe(true);
    mode = "pass";
    await b2.sync.run();
    expect(Buffer.from(await readFile(join(b2.root, "big.bin"))).equals(v2)).toBe(true);
  });

  it("A-5 a crash before the rename keeps the old bytes; the next round retries", { timeout: 120_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v1 = Buffer.alloc(size, 33);
    const v2 = Buffer.alloc(size, 44);
    const a = await device("A", {});
    const b = await device("B", {});
    await writeFile(join(a.root, "big.bin"), v1);
    await a.sync.run();
    await b.sync.run();
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(v1)).toBe(true);
    await writeFile(join(a.root, "big.bin"), v2);
    await a.sync.run();
    const original = b.store.syncWriteFromFile.bind(b.store);
    b.store.syncWriteFromFile = async () => {
      // Stand-in for a crash between the temp write and the rename.
      throw new Error("simulated crash before rename");
    };
    const logs: string[] = [];
    const crashed = b.restart({ log: (event: string) => logs.push(event) });
    let failed = false;
    try {
      await crashed.run();
    } catch {
      failed = true;
    }
    b.store.syncWriteFromFile = original;
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(v1)).toBe(true);
    expect(failed || logs.some((event) => event.startsWith("download_failed:"))).toBe(true);
    // A crash can leave a temp behind; the next start clears it and retries.
    const tempDir = join(b.root, ".gumply", "tmp");
    await mkdir(tempDir, { recursive: true });
    await writeFile(join(tempDir, "stale.tmp"), "leftover");
    await b.sync.run();
    expect(Buffer.from(await readFile(join(b.root, "big.bin"))).equals(v2)).toBe(true);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("A-8 two devices change the same attachment; both versions survive", { timeout: 60_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v0 = Buffer.alloc(size, 1);
    const va = Buffer.alloc(size, 2);
    const vb = Buffer.alloc(size, 3);
    let copyStreams = 0;
    let wholeCopies = 0;
    const a = await device("A", {});
    const b = await device("B", {}, (base) => ({
      ...base,
      getBlobStream: async (...args: Parameters<NonNullable<Remote["getBlobStream"]>>) => {
        copyStreams += 1;
        return base.getBlobStream!(...args);
      },
    }));
    const originalCopy = b.store.syncWriteConflictCopy.bind(b.store);
    b.store.syncWriteConflictCopy = async (path, bytes) => {
      if (bytes.length > 8 * 1024 * 1024) wholeCopies += 1;
      return originalCopy(path, bytes);
    };
    await writeFile(join(a.root, "doc.bin"), v0);
    await a.sync.run();
    await b.sync.run();
    expect(Buffer.from(await readFile(join(b.root, "doc.bin"))).equals(v0)).toBe(true);
    copyStreams = 0;
    wholeCopies = 0;
    await writeFile(join(a.root, "doc.bin"), va);
    await writeFile(join(b.root, "doc.bin"), vb);
    await a.sync.run();
    await b.sync.run();
    for (let round = 0; round < 3; round += 1) {
      await a.sync.run();
      await b.sync.run();
    }
    const collect = async (root: string): Promise<Set<string>> => {
      const found = new Set<string>();
      for (const name of await readdir(root, { recursive: true })) {
        if (name.startsWith(".gumply") || name.startsWith(".trash")) continue;
        try {
          const bytes = await readFile(join(root, name));
          found.add(createHash("sha256").update(bytes).digest("hex"));
        } catch {
          // a directory
        }
      }
      return found;
    };
    const hashes = [va, vb].map((bytes) => createHash("sha256").update(bytes).digest("hex"));
    for (const root of [a.root, b.root]) {
      const found = await collect(root);
      for (const hash of hashes) expect(found.has(hash)).toBe(true);
      const names = (await readdir(root, { recursive: true })).filter((name) => name.includes("Gumply sync conflict"));
      expect(names.length).toBeGreaterThan(0);
      const copies = await Promise.all(names.map(async (name) => createHash("sha256").update(await readFile(join(root, name))).digest("hex")));
      expect(copies.some((hash) => hashes.includes(hash))).toBe(true);
    }
    // The copying device streams the large remote version; it never buffers it
    // whole into syncWriteConflictCopy.
    expect(wholeCopies).toBe(0);
    expect(copyStreams).toBeGreaterThan(0);
  });

  it("a restore-remote of a large attachment streams on the restoring device", { timeout: 120_000 }, async () => {
    const size = 9 * 1024 * 1024;
    const v0 = Buffer.alloc(size, 1);
    const v1 = Buffer.alloc(size, 2);
    let streams = 0;
    let wholeWrites = 0;
    const a = await device("A", {}, (base) => ({
      ...base,
      getBlobStream: async (...args: Parameters<NonNullable<Remote["getBlobStream"]>>) => {
        streams += 1;
        return base.getBlobStream!(...args);
      },
    }));
    const originalWrite = a.store.syncWrite.bind(a.store);
    a.store.syncWrite = async (request) => {
      if (request.bytes.length > 8 * 1024 * 1024) wholeWrites += 1;
      return originalWrite(request);
    };
    const b = await device("B", {});
    await writeFile(join(a.root, "doc.bin"), v0);
    await writeFile(join(b.root, "doc.bin"), v0);
    await a.sync.run();
    await b.sync.run();
    // A moves its copy to Trash without syncing; B edits the live file.
    await mkdir(join(a.root, ".trash", "manual"), { recursive: true });
    await rename(join(a.root, "doc.bin"), join(a.root, ".trash", "manual", "doc.bin"));
    await writeFile(join(b.root, "doc.bin"), v1);
    await b.sync.run();
    streams = 0;
    wholeWrites = 0;
    const outcome = await a.sync.run();
    expect(Buffer.from(await readFile(join(a.root, "doc.bin"))).equals(v1)).toBe(true);
    expect(outcome.notes.some((note) => note.kind === "came-back")).toBe(true);
    expect(wholeWrites).toBe(0);
    expect(streams).toBeGreaterThan(0);
  });

  it("a failed first Trash upload retries as one move, not a second entry", async () => {
    let fail = false;
    const a = await device("A", { "Plan.md": "x\n" }, (base) => ({
      ...base,
      postCommit: async (...args) => {
        if (fail) throw new Error("offline");
        return base.postCommit(...args);
      },
    }));
    const b = await device("B", { "Plan.md": "x\n" });
    await a.sync.run();
    await b.sync.run();
    fail = true;
    await (await import("node:fs/promises")).rm(join(a.root, "Plan.md"));
    await expect(a.sync.run()).rejects.toThrow("offline");
    fail = false;
    await a.sync.run();
    await b.sync.run();
    const index = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as {
      rows: Array<{ path: string }>;
    };
    const trashed = index.rows.filter((row) => !row.path.endsWith("meta.json"));
    expect(trashed).toHaveLength(1);
    expect(trashed[0]!.path.startsWith(".trash/")).toBe(true);
    expect(await readdir(join(a.root, ".trash"))).toHaveLength(1);
    expect(await readdir(join(b.root, ".trash"))).toHaveLength(1);
  });

  it("a failed upload after a conflict copy does not write a second copy", async () => {
    let fail = false;
    const a = await device("A", { "Plan.md": "same\n" });
    const b = await device("B", { "Plan.md": "same\n" }, (base) => ({
      ...base,
      postCommit: async (...args) => {
        if (fail) throw new Error("offline");
        return base.postCommit(...args);
      },
    }));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "from A\n");
    await writeFile(join(b.root, "Plan.md"), "from B\n");
    await a.sync.run();
    fail = true;
    await expect(b.sync.run()).rejects.toThrow("offline");
    const copies = async () => (await (await import("node:fs/promises")).readdir(b.root)).filter((name) => name.includes("Gumply sync conflict"));
    expect(await copies()).toHaveLength(1);
    fail = false;
    await b.sync.run();
    expect(await copies()).toHaveLength(1);
  });

  describe("a copy of the same bytes is kept once (#md2pi5xe)", () => {
    const copiesIn = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict")).sort();
    /** A copy of Plan.md another device made, as a live join keeps one. */
    const COPY = "Plan (Gumply sync conflict 2026-12-08 043000 Laptop).md";
    /** A's earlier copy (04:30:00) while B's sync round makes its later copy (04:30:05) of the same bytes. */
    const setupTwoCopies = async (wrapA?: (base: Remote) => Remote) => {
      const a = await device("A", { "Plan.md": "same\n" }, wrapA, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      await writeFile(join(a.root, COPY), "from A\n");
      await writeFile(join(a.root, "Plan.md"), "from B\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const made = await copiesIn(b.root);
      expect(made).toHaveLength(1);
      expect(made[0]).not.toBe(COPY);
      return { a, b, made: made[0]! };
    };
    const copyRows = async (d: Device, name: string) => {
      const index = JSON.parse(await readFile(join(d.binding, "index.json"), "utf8")) as {
        rows: Array<{ fileId: string; path: string; localPath: string; base: string | null }>;
      };
      return index.rows.filter((row) => row.path === name || row.localPath === name);
    };

    it("no second copy when the server has one with the same bytes", async () => {
      const logs: string[] = [];
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { log: (line: string) => logs.push(line) });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(a.root, COPY), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      const outcome = await b.sync.run();
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("from B\n");
      expect(await copiesIn(b.root)).toEqual([COPY]);
      expect(await readFile(join(b.root, COPY), "utf8")).toBe("from A\n");
      expect(outcome.conflictCopies).toEqual([]);
      // #952e56mm: the copy as its kind and a hash, never its name.
      expect(logs.some((line) => line.startsWith("conflict_copy_skipped:") && line.endsWith(`:${logPlace(COPY)}`))).toBe(true);
      expect(logs.filter((line) => line.includes("Plan"))).toEqual([]);
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([COPY]);
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("from B\n");
    });

    it("no second copy when this device has one with the same bytes", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await writeFile(join(b.root, COPY), "from A\n");
      await a.sync.run();
      expect((await b.sync.run()).conflictCopies).toEqual([]);
      expect(await copiesIn(b.root)).toEqual([COPY]);
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([COPY]);
    });

    it("a read member makes no second copy either", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { role: "read" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(b.root, "Plan.md"), "local edit\n");
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(a.root, COPY), "from A\n");
      await a.sync.run();
      expect((await b.sync.run()).conflictCopies).toEqual([]);
      await b.sync.run();
      expect(await copiesIn(b.root)).toEqual([COPY]);
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("local edit\n");
    });

    it("a copy with other bytes is kept beside it, as before", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(a.root, COPY), "older\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      const outcome = await b.sync.run();
      expect(outcome.conflictCopies).toHaveLength(1);
      // And both stay, on both devices, once B's copy is sent.
      await b.sync.run();
      await a.sync.run();
      for (const root of [a.root, b.root]) {
        const copies = await copiesIn(root);
        expect(copies).toHaveLength(2);
        expect((await Promise.all(copies.map((name) => readFile(join(root, name), "utf8")))).sort()).toEqual(["from A\n", "older\n"]);
      }
    });

    it("a copy of another page with the same bytes doesn't count", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(a.root, "Other (Gumply sync conflict 2026-12-08 043000 Laptop).md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      expect((await b.sync.run()).conflictCopies).toHaveLength(1);
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(b.root)).toHaveLength(2);
      expect(await copiesIn(a.root)).toHaveLength(2);
    });

    it("two copies with the same bytes that were both sent already both stay", async () => {
      const second = "Plan (Gumply sync conflict 2026-12-08 043001 Desktop).md";
      const a = await device("A", { "Plan.md": "same\n", [COPY]: "kept\n", [second]: "kept\n" });
      const b = await device("B");
      await a.sync.run();
      await a.sync.run();
      await b.sync.run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([COPY, second]);
      expect(await copiesIn(b.root)).toEqual([COPY, second]);
    });

    it("a copy deleted here doesn't count: the same bytes get a new copy", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await writeFile(join(a.root, COPY), "from A\n");
      await a.sync.run();
      await b.sync.run();
      expect(await copiesIn(b.root)).toEqual([COPY]);
      await rm(join(b.root, COPY));
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      expect((await b.sync.run()).conflictCopies).toHaveLength(1);
      const copies = await copiesIn(b.root);
      expect(copies).toHaveLength(1);
      expect(copies[0]).not.toBe(COPY);
      expect(await readFile(join(b.root, copies[0]!), "utf8")).toBe("from A\n");
    });

    it("a copy deleted here doesn't make a new one with its bytes go", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await writeFile(join(a.root, COPY), "from A\n");
      await a.sync.run();
      await b.sync.run();
      // B deletes the copy and, at once, keeps the same bytes in another (as a live join can).
      const fresh = "Plan (Gumply sync conflict 2026-12-08 043009 Desktop).md";
      await rm(join(b.root, COPY));
      await writeFile(join(b.root, fresh), "from A\n");
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(b.root)).toEqual([fresh]);
      expect(await copiesIn(a.root)).toEqual([fresh]);
    });

    it("both devices kept the same copy before either sent it: the second to send takes the first's", async () => {
      let fail = false;
      const logs: string[] = [];
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" }, (base) => ({
        ...base,
        postCommit: async (...args) => {
          if (fail) throw new Error("offline");
          return base.postCommit(...args);
        },
      }), { log: (line: string) => logs.push(line) });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      // B keeps its copy of A's text, but can't send it.
      fail = true;
      await expect(b.sync.run()).rejects.toThrow("offline");
      const own = await copiesIn(b.root);
      expect(own).toHaveLength(1);
      expect(own[0]).not.toBe(COPY);
      // Meanwhile A kept the same bytes in a copy of its own, and sent it.
      await writeFile(join(a.root, COPY), "from A\n");
      await a.sync.run();
      fail = false;
      await b.sync.run();
      expect(await copiesIn(b.root)).toEqual([COPY]);
      expect(await readFile(join(b.root, COPY), "utf8")).toBe("from A\n");
      // B's own went to Trash, where it can be got back.
      const [trashFolder] = await readdir(join(b.root, ".trash"));
      const trashed = `.trash/${trashFolder}/${own[0]}`;
      expect(await readFile(join(b.root, trashed), "utf8")).toBe("from A\n");
      // #952e56mm: the log names the three as their kind and a hash, never their paths.
      expect(logs).toContain(`conflict_copy_dropped:${logPlace(own[0]!)}:${logPlace(COPY)}:${logPlace(trashed)}`);
      expect(logs.filter((line) => line.includes("Plan"))).toEqual([]);
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([COPY]);
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe(await readFile(join(b.root, "Plan.md"), "utf8"));
    });

    it("the earlier copy stays and the later identical copy takes its name (#5k57pn6q)", async () => {
      const { a, b } = await setupTwoCopies();
      // A's round sees the later copy: A's earlier copy stays (no new name appears).
      await a.sync.run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([COPY]);
      expect(await copiesIn(b.root)).toEqual([COPY]);
      for (const { root } of [a, b]) expect(await readFile(join(root, COPY), "utf8")).toBe("from A\n");
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("from B\n");
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("from B\n");
    });

    it("the other device keeps its file id and moves its copy to the kept name, with nothing trashed (#5k57pn6q)", async () => {
      const { a, b, made } = await setupTwoCopies();
      const before = await copyRows(b, made);
      expect(before).toHaveLength(1);
      const bId = before[0]!.fileId;
      await a.sync.run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(b.root)).toEqual([COPY]);
      const after = await copyRows(b, COPY);
      expect(after).toHaveLength(1);
      expect(after[0]!.fileId).toBe(bId);
      expect(await readFile(join(b.root, COPY), "utf8")).toBe("from A\n");
      expect(await readdir(join(b.root, ".trash")).catch(() => [])).toEqual([]);
    });

    it("a failed upload-move after the index is saved still ends with one copy and the same id (#5k57pn6q)", async () => {
      let failMove = false;
      const { a, b, made } = await setupTwoCopies((base) => ({
        ...base,
        postCommit: async (...args) => {
          if (failMove) {
            failMove = false;
            throw new Error("offline");
          }
          return base.postCommit(...args);
        },
      }));
      const bId = (await copyRows(b, made))[0]!.fileId;
      failMove = true;
      await expect(a.sync.run()).rejects.toThrow("offline");
      // The adopt row was saved before the failed commit: A's name, the server copy's id and path.
      const saved = await copyRows(a, COPY);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.fileId).toBe(bId);
      expect(saved[0]!.path).toBe(made);
      await a.sync.run();
      await b.sync.run();
      await a.sync.run();
      for (const { root } of [a, b]) {
        expect(await copiesIn(root)).toEqual([COPY]);
        expect(await readdir(join(root, ".trash")).catch(() => [])).toEqual([]);
      }
      for (const d of [a, b]) {
        const rows = await copyRows(d, COPY);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.fileId).toBe(bId);
        expect(await readFile(join(d.root, COPY), "utf8")).toBe("from A\n");
      }
    });

    it("a copy edited after the scan is kept and sent, not dropped", async () => {
      let fail = false;
      let editOwnCopy = false;
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" }, (base) => ({
        ...base,
        postCommit: async (...args) => {
          if (fail) throw new Error("offline");
          return base.postCommit(...args);
        },
      }), {
        // The scan reads B's copy as it was; right after, the copy is edited.
        readFile: async (path: string) => {
          const bytes = new Uint8Array(await readFile(path));
          if (editOwnCopy && path.includes("Gumply sync conflict") && !path.endsWith(COPY)) {
            editOwnCopy = false;
            await writeFile(path, "from A, edited\n");
          }
          return bytes;
        },
      });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      fail = true;
      await expect(b.sync.run()).rejects.toThrow("offline");
      const [own] = await copiesIn(b.root);
      await writeFile(join(a.root, COPY), "from A\n");
      await a.sync.run();
      fail = false;
      editOwnCopy = true;
      await b.sync.run();
      expect(editOwnCopy).toBe(false);
      await b.sync.run();
      await a.sync.run();
      for (const root of [a.root, b.root]) {
        expect(await copiesIn(root)).toEqual([COPY, own!].sort());
        expect(await readFile(join(root, own!), "utf8")).toBe("from A, edited\n");
      }
      expect(await readdir(join(b.root, ".trash")).catch(() => [])).toEqual([]);
    });

    it("a copy already sent stays, and a new one with its bytes goes", async () => {
      const a = await device("A", { "Plan.md": "same\n" });
      const b = await device("B", { "Plan.md": "same\n" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await a.sync.run();
      await b.sync.run();
      // A copy is new to the round after the one that wrote it: that one sends it.
      await b.sync.run();
      const sent = await copiesIn(b.root);
      expect(sent).toHaveLength(1);
      // A gets B's copy. A later copy on B with the same bytes is the one that goes.
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual(sent);
      // A later copy with the same bytes is the one that goes.
      const later = "Plan (Gumply sync conflict 2026-12-08 043010 Laptop).md";
      await writeFile(join(b.root, later), "from A\n");
      await b.sync.run();
      expect(await copiesIn(b.root)).toEqual(sent);
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual(sent);
    });
  });

  describe("#sedjmvjg: recorded conflict-copy origins and server order", () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const indexRows = async (d: Device) => {
      const index = JSON.parse(await readFile(join(d.binding, "index.json"), "utf8")) as {
        head: { seq: number; frameHash: string } | null;
        rows: Array<{ fileId: string; path: string; localPath: string; kind: string; base: string | null; blobId: string; copy?: unknown }>;
      };
      return index;
    };
    const writeHandoff = async (d: Device, copies: Array<{ path: string; of: string; base: string; seq?: number }>) => {
      await writeFile(join(d.binding, "conflict-origins.json"), JSON.stringify({ v: 1, copies }));
    };
    /** Append a commit (release-2 style) that adds the recorded origin to an already uploaded copy. */
    const stampCopy = async (d: Device, fileId: string, of: string, base: string) => {
      const index = await indexRows(d);
      const row = index.rows.find((entry) => entry.fileId === fileId);
      expect(row).toBeTruthy();
      const bytes = new Uint8Array(await readFile(join(d.root, row!.localPath)));
      const seq = (index.head?.seq ?? 0) + 1;
      const blobId = await computeBlobId(vaultKey, vaultId, bytes);
      const result = await uploadRound({
        remote: d.remote,
        vaultId,
        epoch: 1,
        vaultKey,
        seq,
        prev: index.head?.frameHash ?? null,
        author: { account: accountId, device: deviceId, deviceName: "stamp" },
        intent: { kind: "edit" },
        changes: [{
          op: "put",
          fileId,
          path: row!.path,
          kind: row!.kind as "page",
          hash: hash(Buffer.from(bytes).toString("utf8")),
          size: bytes.length,
          blobId,
          epoch: 1,
          base: row!.base,
          copy: { v: 1, of, base, seq },
        }],
        outboxFile: join(d.binding, `stamp-${fileId}.outbox`),
        readBlob: async () => new Uint8Array(bytes),
        existingPaths: new Map(),
        now: () => new Date("2026-12-08T04:30:05Z"),
      });
      expect(result.commits).toBe(1);
      return seq;
    };
    const uploadServerCopy = async (d: Device, path: string, content: string, of: string, base: string) => {
      const index = await indexRows(d);
      const seq = (index.head?.seq ?? 0) + 1;
      const bytes = new TextEncoder().encode(content);
      const blobId = await computeBlobId(vaultKey, vaultId, bytes);
      const result = await uploadRound({
        remote: d.remote,
        vaultId,
        epoch: 1,
        vaultKey,
        seq,
        prev: index.head?.frameHash ?? null,
        author: { account: accountId, device: deviceId, deviceName: "B" },
        intent: { kind: "edit" },
        changes: [{
          op: "put",
          fileId: `copy-${hash(path).slice(0, 16)}`,
          path,
          kind: "page",
          hash: hash(content),
          size: bytes.length,
          blobId,
          epoch: 1,
          base: null,
          copy: { v: 1, of, base, seq },
        }],
        outboxFile: join(d.binding, `server-copy-${hash(path).slice(0, 8)}.outbox`),
        readBlob: async () => bytes,
        existingPaths: new Map(),
        now: () => new Date("2026-12-08T04:30:05Z"),
      });
      expect(result.commits).toBe(1);
      return seq;
    };
    const copiesIn = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict")).sort();
    const OLD = "Plan (Gumply sync conflict 2026-12-08 043000 Laptop).md";
    /** Two copies carrying recorded origins: A's local copy has an earlier server seq than B's copy. */
    const setupAdoptMove = async () => {
      let failMove = false;
      const a = await device("A", { "Plan.md": "same\n\n" }, (base) => ({
        ...base,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          if (failMove) {
            failMove = false;
            throw new Error("offline");
          }
          return base.postCommit(...args);
        },
      }), { now: () => new Date("2026-12-08T04:30:10Z") });
      const bDownloads: string[] = [];
      const b = await device("B", { "Plan.md": "same\n\n" }, (base) => ({
        ...base,
        getBlob: async (...args: Parameters<NonNullable<Remote["getBlob"]>>) => {
          bDownloads.push(args[1]);
          return base.getBlob!(...args);
        },
      }), { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const [bMade] = await copiesIn(b.root);
      const bCopyId = (await indexRows(b)).rows.find((row) => row.path === bMade)!.fileId;
      const bSeq = await stampCopy(b, bCopyId, planId, fromA);
      expect(bSeq).toBeGreaterThan(1);
      const late = "Plan (Gumply sync conflict 2026-12-08 043010 Laptop).md";
      // A's local copy (later clock stamp) carries the earlier recorded server seq.
      await writeFile(join(a.root, late), "from A\n");
      await writeHandoff(a, [{ path: late, of: planId, base: fromA, seq: 1 }]);
      bDownloads.length = 0;
      return { a, b, planId, fromA, bMade: bMade!, bCopyId, late, bDownloads, failMove: (value: boolean) => { failMove = value; } };
    };

    it("matches same-conflict copies across a source-page rename by their recorded origin, keeping the server-first copy", async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      // The source page is renamed between the two copies.
      await a.store.syncMove("Plan.md", "Renamed.md", "rename");
      await a.sync.run();
      // A's local copy keeps the old name; the server copy has the new name and recorded origin.
      await writeFile(join(a.root, OLD), "from A\n");
      await writeHandoff(a, [{ path: OLD, of: planId, base: fromA }]);
      const bMade = "Renamed (Gumply sync conflict 2026-12-08 043005 B).md";
      await uploadServerCopy(a, bMade, "from A\n", planId, fromA);
      const logsA: string[] = [];
      await a.restart({ log: (line: string) => logsA.push(line) }).run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([bMade]);
      expect(await copiesIn(b.root)).toEqual([bMade]);
      for (const root of [a.root, b.root]) expect(await readFile(join(root, bMade!), "utf8")).toBe("from A\n");
      expect(logsA.some((line) => line.startsWith("conflict_copy_legacy"))).toBe(false);
      // The handoff entry was consumed once the copy was attached.
      expect(JSON.parse(await readFile(join(a.binding, "conflict-origins.json"), "utf8"))).toEqual({ v: 1, copies: [] });
    });

    it("orders same-conflict copies by server seq, not skewed device clocks; server-first adopts the local copy", async () => {
      const downloads: string[] = [];
      const aLogs: string[] = [];
      const a = await device("A", { "Plan.md": "same\n" }, (base) => ({
        ...base,
        getBlob: async (...args: Parameters<NonNullable<Remote["getBlob"]>>) => {
          downloads.push(args[1]);
          return base.getBlob!(...args);
        },
      }), { now: () => new Date("2026-12-08T04:30:00Z"), log: (line: string) => aLogs.push(line) });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      // A's local copy has the earlier clock stamp (04:30:00) but is not uploaded yet.
      await writeFile(join(a.root, OLD), "from A\n");
      await writeHandoff(a, [{ path: OLD, of: planId, base: fromA }]);
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const [bMade] = await copiesIn(b.root);
      expect(bMade).toContain("043005");
      const bCopyRow = (await indexRows(b)).rows.find((row) => row.path === bMade)!;
      const bCopyId = bCopyRow.fileId;
      const bCopyBlobId = bCopyRow.blobId;
      await stampCopy(b, bCopyId, planId, fromA);
      downloads.length = 0;
      aLogs.length = 0;
      const aSync = a.restart({ log: (line: string) => aLogs.push(line) });
      await aSync.run();
      await b.sync.run();
      // The server-first copy (B's, later clock) stays; A's unsent identical local copy is adopted
      // into B's path/fileId locally: no Trash, no download, no new id.
      expect(await copiesIn(a.root)).toEqual([bMade]);
      expect(await copiesIn(b.root)).toEqual([bMade]);
      expect(await readFile(join(a.root, bMade!), "utf8")).toBe("from A\n");
      expect((await indexRows(b)).rows.find((row) => row.path === bMade)?.fileId).toBe(bCopyId);
      expect((await indexRows(a)).rows.find((row) => row.localPath === bMade)?.fileId).toBe(bCopyId);
      expect((await indexRows(a)).rows.some((row) => row.path === OLD || row.localPath === OLD)).toBe(false);
      expect(await readdir(join(a.root, ".trash")).catch(() => [])).toEqual([]);
      expect(downloads).not.toContain(bCopyBlobId);
      expect(aLogs.some((line) => line.startsWith("conflict_copy_dropped"))).toBe(false);
      expect(aLogs.some((line) => line.startsWith("conflict_copy_kept"))).toBe(true);
    });

    it("both copies on the server with recorded seq: the lower seq wins, B adopts and keeps its fileId moved", async () => {
      const { a, b, bMade, bCopyId, late, bDownloads } = await setupAdoptMove();
      const bCopyBlobId = (await indexRows(b)).rows.find((row) => row.localPath === bMade)!.blobId;
      await a.sync.run();
      await b.sync.run();
      expect(await copiesIn(a.root)).toEqual([late]);
      expect(await copiesIn(b.root)).toEqual([late]);
      for (const root of [a.root, b.root]) expect(await readFile(join(root, late), "utf8")).toBe("from A\n");
      // B's own copy was moved in place to the kept name, keeping its fileId; nothing re-downloaded/trashed.
      const rowsB = (await indexRows(b)).rows;
      const movedB = rowsB.find((row) => row.localPath === late || row.path === late);
      expect(movedB?.fileId).toBe(bCopyId);
      expect(rowsB.some((row) => row.path === bMade)).toBe(false);
      expect((await indexRows(a)).rows.find((row) => row.localPath === late)?.fileId).toBe(bCopyId);
      expect(await readdir(join(b.root, ".trash")).catch(() => [])).toEqual([]);
      expect(bDownloads).not.toContain(bCopyBlobId);
    });

    it("a failed upload-move after the saved adopt row still ends with one copy and the same id", async () => {
      const { a, b, bMade, bCopyId, late, failMove } = await setupAdoptMove();
      failMove(true);
      await expect(a.sync.run()).rejects.toThrow("offline");
      const saved = (await indexRows(a)).rows.find((row) => row.localPath === late);
      expect(saved?.fileId).toBe(bCopyId);
      expect(saved?.path).toBe(bMade);
      await a.sync.run();
      await b.sync.run();
      await a.sync.run();
      for (const root of [a.root, b.root]) {
        expect(await copiesIn(root)).toEqual([late]);
        expect(await readFile(join(root, late), "utf8")).toBe("from A\n");
        const row = (await indexRows(root === a.root ? a : b)).rows.find((entry) => entry.localPath === late || entry.path === late);
        expect(row?.fileId).toBe(bCopyId);
        expect(await readdir(join(root, ".trash")).catch(() => [])).toEqual([]);
      }
    });

    const setupServerFirst = async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      await writeFile(join(a.root, OLD), "from A\n");
      await writeHandoff(a, [{ path: OLD, of: planId, base: fromA }]);
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const [bMade] = await copiesIn(b.root);
      const bCopyId = (await indexRows(b)).rows.find((row) => row.path === bMade)!.fileId;
      await stampCopy(b, bCopyId, planId, fromA);
      return { a, b, planId, fromA, bMade: bMade!, bCopyId };
    };

    it("a failed adopt rename logs a code, leaves the copy in place and retries next round without a new id", async () => {
      const { a, b, bMade, bCopyId } = await setupServerFirst();
      const baseMove = a.store.syncMove.bind(a.store);
      let fail = true;
      a.store.syncMove = async (from: string, to: string, event: "rename" | "move") => {
        if (fail) {
          fail = false;
          throw Object.assign(new Error("locked"), { code: "EPERM" });
        }
        return baseMove(from, to, event);
      };
      const logs: string[] = [];
      await a.restart({ log: (line: string) => logs.push(line) }).run();
      expect(logs).toContain("conflict_copy_adopt_failed:EPERM");
      expect(logs.some((line) => line.startsWith("conflict_copy_dropped"))).toBe(false);
      expect(await copiesIn(a.root)).toEqual([OLD]);
      expect(await readFile(join(a.root, OLD), "utf8")).toBe("from A\n");
      expect(await readdir(join(a.root, ".trash")).catch(() => [])).toEqual([]);
      expect(JSON.parse(await readFile(join(a.binding, "conflict-origins.json"), "utf8")).copies).toEqual([
        expect.objectContaining({ path: OLD }),
      ]);
      await a.sync.run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([bMade]);
      expect(await copiesIn(b.root)).toEqual([bMade]);
      expect((await indexRows(a)).rows.find((row) => row.localPath === bMade)?.fileId).toBe(bCopyId);
      expect((await indexRows(a)).rows.some((row) => row.path === OLD || row.localPath === OLD)).toBe(false);
      expect(await readFile(join(a.root, bMade), "utf8")).toBe("from A\n");
    });

    it("a crash after the local adopt rename (before the index save) settles on the winner id next round", async () => {
      const { a, b, bMade, bCopyId, planId, fromA } = await setupServerFirst();
      // Simulate the first step of the adopt (disk renamed) then a crash before saveIndex:
      // the index has no row for the copy, and the handoff still names the old path.
      await a.store.syncMove(OLD, bMade, "rename");
      const logs: string[] = [];
      await a.restart({ log: (line: string) => logs.push(line) }).run();
      await b.sync.run();
      await a.sync.run();
      expect(await copiesIn(a.root)).toEqual([bMade]);
      expect(await copiesIn(b.root)).toEqual([bMade]);
      const row = (await indexRows(a)).rows.find((entry) => entry.localPath === bMade || entry.path === bMade);
      expect(row?.fileId).toBe(bCopyId);
      expect(row?.copy).toMatchObject({ v: 1, of: planId, base: fromA });
      expect((await indexRows(a)).rows.filter((entry) => entry.path === bMade || entry.localPath === bMade)).toHaveLength(1);
      expect(await readFile(join(a.root, bMade), "utf8")).toBe("from A\n");
      expect(await readdir(join(a.root, ".trash")).catch(() => [])).toEqual([]);
      expect(JSON.parse(await readFile(join(a.binding, "conflict-origins.json"), "utf8")).copies).toEqual([]);
      expect(logs.some((line) => line.startsWith("conflict_copy_dropped") || line.startsWith("conflict_copy_adopt_failed"))).toBe(false);
    });

    it("keeps the local copy when the winner's path already exists locally (guard)", async () => {
      const { a, b, bMade, bCopyId } = await setupServerFirst();
      // First pull the server winner down; then A also has an unsent local copy at the old name.
      await a.restart().run();
      await writeFile(join(a.root, OLD), "from A\n");
      await writeHandoff(a, [{ path: OLD, of: (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId, base: hash("from A\n") }]);
      await expect(a.restart().run()).resolves.toBeTruthy();
      await b.sync.run();
      // Nothing overwritten or trashed: both copies stay, the winner keeps its id.
      for (const root of [a.root, b.root]) {
        const copies = await copiesIn(root);
        expect(copies).toHaveLength(2);
        expect((await Promise.all(copies.map((name) => readFile(join(root, name), "utf8")))).sort()).toEqual(["from A\n", "from A\n"]);
        expect(await readdir(join(root, ".trash")).catch(() => [])).toEqual([]);
      }
      expect((await indexRows(a)).rows.find((row) => row.localPath === bMade || row.path === bMade)?.fileId).toBe(bCopyId);
      expect(await readFile(join(a.root, bMade), "utf8")).toBe("from A\n");
      expect(await readFile(join(a.root, OLD), "utf8")).toBe("from A\n");
    });

    it("an edited copy is not the same conflict and is kept beside the other", async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      // Recorded base is A's version, but the local copy was edited afterwards.
      await writeFile(join(a.root, OLD), "from A edited\n");
      await writeHandoff(a, [{ path: OLD, of: planId, base: fromA }]);
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const [bMade] = await copiesIn(b.root);
      const bCopyId = (await indexRows(b)).rows.find((row) => row.path === bMade)!.fileId;
      await stampCopy(b, bCopyId, planId, fromA);
      await a.restart().run();
      await b.sync.run();
      await a.sync.run();
      for (const root of [a.root, b.root]) {
        const copies = await copiesIn(root);
        expect(copies).toHaveLength(2);
        expect((await Promise.all(copies.map((name) => readFile(join(root, name), "utf8")))).sort()).toEqual(["from A\n", "from A edited\n"]);
      }
      // `copy` is immutable: the edited copy keeps its recorded origin (base fromA); it still does
      // not merge because its current hash no longer equals base.
      const editedCopy = (await indexRows(a)).rows.find((row) => row.path !== "Plan.md" && row.path !== bMade);
      expect(editedCopy?.copy).toMatchObject({ v: 1, of: planId, base: fromA });
    });

    it("an edited existing copy with a recorded base cannot suppress the new copy of that version", async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(b)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      // B keeps an edited local copy whose recorded origin still names the pre-edit version.
      const existing = "Plan (Gumply sync conflict 2026-12-08 043005 B).md";
      await writeFile(join(b.root, existing), "from A edited\n");
      await writeHandoff(b, [{ path: existing, of: planId, base: fromA }]);
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      const outcome = await b.sync.run();
      // The remote version "from A" must still get its own copy, not be suppressed by the edited one.
      expect(outcome.conflictCopies).toHaveLength(1);
      expect(await copiesIn(b.root)).toHaveLength(2);
      expect((await Promise.all((await copiesIn(b.root)).map((name) => readFile(join(b.root, name), "utf8")))).sort()).toEqual(["from A\n", "from A edited\n"]);
    });

    it("two edited copies with the same stale recorded origin are not the same conflict", async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      const fromA = hash("from A\n");
      const edited = "from A edited\n";
      await writeFile(join(a.root, OLD), edited);
      await writeHandoff(a, [{ path: OLD, of: planId, base: fromA }]);
      const serverCopy = "Plan (Gumply sync conflict 2026-12-08 043005 B).md";
      // Both carry base=fromA, but both current hashes are the edited bytes.
      await uploadServerCopy(a, serverCopy, edited, planId, fromA);
      await a.restart().run();
      await b.sync.run();
      await a.sync.run();
      for (const root of [a.root, b.root]) {
        const copies = await copiesIn(root);
        expect(copies).toHaveLength(2);
        expect((await Promise.all(copies.map((name) => readFile(join(root, name), "utf8")))).sort()).toEqual([edited, edited]);
        expect(await readdir(join(root, ".trash")).catch(() => [])).toEqual([]);
      }
    });

    it("a forged or mismatched copy origin can never trash a copy", async () => {
      for (const forged of [
        { path: "wrong-of", of: "not-this-page", base: hash("from A\n") },
        { path: "wrong-base", of: "PLAN", base: hash("other\n") },
      ]) {
        const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
        const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
        await a.sync.run();
        await b.sync.run();
        const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
        const fromA = hash("from A\n");
        await writeFile(join(a.root, "Plan.md"), "from A\n");
        await a.sync.run();
        await writeFile(join(a.root, OLD), "from A\n");
        const of = forged.of === "PLAN" ? planId : forged.of;
        await writeHandoff(a, [{ path: OLD, of, base: forged.base }]);
        const serverCopy = "Plan (Gumply sync conflict 2026-12-08 043005 B).md";
        await uploadServerCopy(a, serverCopy, "from A\n", planId, fromA);
        await a.restart().run();
        await b.sync.run();
        await a.sync.run();
        expect(await copiesIn(a.root)).toHaveLength(2);
        expect((await readdir(join(a.root, ".trash")).catch(() => []))).toEqual([]);
      }
    });

    it("legacy copies without origins keep today's rule and log conflict_copy_legacy, and mixed falls back too", async () => {
      const a = await device("A", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:00Z") });
      const b = await device("B", { "Plan.md": "same\n" }, undefined, { now: () => new Date("2026-12-08T04:30:05Z") });
      await a.sync.run();
      await b.sync.run();
      const planId = (await indexRows(a)).rows.find((row) => row.path === "Plan.md")!.fileId;
      await writeFile(join(a.root, "Plan.md"), "from A\n");
      await a.sync.run();
      await writeFile(join(a.root, OLD), "from A\n");
      await writeFile(join(b.root, "Plan.md"), "from B\n");
      await b.sync.run();
      await b.sync.run();
      const [bMade] = await copiesIn(b.root);
      // Mixed: only the local copy has an origin. Legacy clock order keeps A's earlier name.
      await writeHandoff(a, [{ path: OLD, of: planId, base: hash("from A\n") }]);
      const logs: string[] = [];
      await a.restart({ log: (line: string) => logs.push(line) }).run();
      expect(logs).toContain("conflict_copy_legacy:mixed");
      expect(logs).toContain("conflict_copy_legacy:no_seq");
      expect(await copiesIn(a.root)).toEqual([OLD]);
      // An unreadable handoff is ignored and logged; it never fails the round.
      const c = await device("C", { "Plan.md": "same\n" });
      await c.sync.run();
      await writeFile(join(c.root, OLD), "from A\n");
      await writeFile(join(c.binding, "conflict-origins.json"), "{not json");
      const logs2: string[] = [];
      await expect(c.restart({ log: (line: string) => logs2.push(line) }).run()).resolves.toBeTruthy();
      expect(logs2).toContain("conflict_origins_unreadable:parse");
      expect(logs2.join("\n")).not.toContain(c.root);
      expect(logs2.join("\n")).not.toContain(c.binding);
    });

    it("snapshots, commits and the local index preserve a valid copy origin and drop an unknown version", async () => {
      const { applyCommit, decodeSnapshot, encodeSnapshot, snapshotOf } = await import("../../../src/sync/engine/manifest.js");
      const { emptyManifest, entryFromPut } = await import("../../../src/sync/engine/types.js");
      const { parseIndex } = await import("../../../src/sync/engine/local-index.js");
      const copy = { v: 1 as const, of: "page-origin", base: "a".repeat(64), seq: 7 };
      const put = { op: "put" as const, fileId: "copy-id", path: OLD, kind: "page" as const, hash: "a".repeat(64), size: 1, blobId: "b".repeat(44), epoch: 1, base: null, copy };
      expect(entryFromPut(put).copy).toEqual(copy);
      const manifest = applyCommit(emptyManifest(), { v: 1, prev: null, author: { account: "a", device: "d", deviceName: "A" }, at: "2026-12-08T04:30:05Z", intent: { kind: "edit" }, changes: [put] });
      expect(manifest.files.get("copy-id")?.copy).toEqual(copy);
      const decoded = decodeSnapshot(encodeSnapshot(snapshotOf(manifest, 1, null)));
      expect(decoded.files.find((entry) => entry.fileId === "copy-id")?.copy).toEqual(copy);
      // A newer copy version is ignored (legacy fallback), not a decode failure.
      const newer = snapshotOf(emptyManifest(), 1, null);
      newer.files = [{ ...put, copy: { ...copy, v: 2 } as unknown as typeof copy }];
      expect(decodeSnapshot(encodeSnapshot(newer)).files[0]?.copy).toBeUndefined();
      const index = parseIndex({ v: 1, head: null, rows: [{ fileId: "copy-id", path: OLD, localPath: OLD, kind: "page", base: null, blobId: "b".repeat(44), epoch: 1, copy }], folders: [] });
      expect(index.rows[0]?.copy).toEqual(copy);
      const newerIndex = parseIndex({ v: 1, head: null, rows: [{ fileId: "copy-id", path: OLD, localPath: OLD, kind: "page", base: null, blobId: "b".repeat(44), epoch: 1, copy: { ...copy, v: 9 } }], folders: [] });
      expect(newerIndex.rows[0]?.copy).toBeUndefined();
    });
  });

  it("at the snapshot threshold, the snapshot seq is the head and holds the new file", async () => {
    const a = await device("A", { "Plan.md": "one\n" }, undefined, { snapshotEveryCommits: 1, snapshotEveryBytes: 0 });
    await a.sync.run();
    const latest = await a.remote.latestSnapshot(vaultId);
    expect(latest?.seq).toBe(1);
    const { decryptSnapshot } = await import("@gumply/sync-crypto");
    const { decodeSnapshot } = await import("../../../src/sync/engine/manifest.js");
    const plain = await decryptSnapshot({
      vaultKey,
      vaultId,
      epoch: 1,
      seq: 1,
      container: new Uint8Array(Buffer.from(latest!.container, "base64")),
    });
    expect(decodeSnapshot(plain).files.some((file) => file.path === "Plan.md")).toBe(true);
  });

  it("a snapshot folds only committed changes (over-cap file excluded)", async () => {
    const a = await device("A", { "Plan.md": "one\n" }, undefined, { snapshotEveryCommits: 1, snapshotEveryBytes: 0 });
    const { writeFile: write, truncate } = await import("node:fs/promises");
    const { MAX_SYNC_BYTES } = await import("../../../src/sync/engine/scan.js");
    await write(join(a.root, "big.bin"), "");
    await truncate(join(a.root, "big.bin"), MAX_SYNC_BYTES + 1);
    const outcome = await a.sync.run();
    expect(outcome.uploaded).toBe(1);
    const latest = await a.remote.latestSnapshot(vaultId);
    const { decryptSnapshot } = await import("@gumply/sync-crypto");
    const { decodeSnapshot } = await import("../../../src/sync/engine/manifest.js");
    const plain = await decryptSnapshot({
      vaultKey,
      vaultId,
      epoch: 1,
      seq: latest!.seq,
      container: new Uint8Array(Buffer.from(latest!.container, "base64")),
    });
    const files = decodeSnapshot(plain).files;
    expect(files.map((file) => file.path)).toEqual(["Plan.md"]);
    const live = server!.snapshots(vaultId).find((row) => row.seq === latest!.seq)!;
    expect(live.liveBlobs).toEqual([files[0]!.blobId]);
  });

  it("delivers A's rename to B", async () => {
    const a = await device("A", { "P.md": "same\n" });
    const b = await device("B", { "P.md": "same\n" });
    await a.sync.run();
    await b.sync.run();
    await a.store.syncMove("P.md", "Q.md", "rename");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Q.md"), "utf8")).toBe("same\n");
  });

  it("B's brake trips on 60 deletes and Continue re-trips when 40 more arrive", { timeout: 30_000 }, async () => {
    const files = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`p${index}.md`, `page ${index}\n`]));
    const a = await device("A", files);
    const b = await device("B", files);
    const aInitial = await a.sync.run();
    if (aInitial.pending) await a.sync.continuePending();
    const first = await b.sync.run();
    if (first.pending) await b.sync.continuePending();
    for (let index = 0; index < 60; index += 1) await (await import("node:fs/promises")).rm(join(a.root, `p${index}.md`));
    const aDelete = await a.sync.run();
    if (aDelete.pending) await a.sync.continuePending();
    const tripped = await b.sync.run();
    expect((tripped.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
    // 40 more deletes arrive before Continue: the new round is not approved.
    for (let index = 60; index < 100; index += 1) await (await import("node:fs/promises")).rm(join(a.root, `p${index}.md`));
    const aMore = await a.sync.run();
    if (aMore.pending) await a.sync.continuePending();
    const restarted = b.restart();
    const reTripped = await restarted.continuePending();
    expect(((reTripped.pending as { items: unknown[] } | undefined)?.items.length ?? 0)).toBeGreaterThanOrEqual(100);
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
  });
});

describe("Continue with a new file that Gumply didn't write (#nuekzcis)", () => {
  /** A replaced 12 pages; B also holds `mine.md`, copied in from outside. B's brake lists all 13. */
  async function held() {
    const a = await device("A", manyPages(12));
    const b = await device("B");
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(manyPages(12))) await writeFile(join(a.root, name), `new ${name}\n`);
    expect((await a.sync.run()).pending).toBeTruthy();
    expect((await a.sync.continuePending()).pending).toBeUndefined();
    await writeFile(join(b.root, "mine.md"), "mine\n");
    const review = reviewed(await b.sync.run());
    expect(review).toEqual([...Object.keys(manyPages(12)), "mine.md"].sort());
    return { a, b };
  }
  const reviewed = (outcome: { pending?: unknown }) => (outcome.pending as { items: Array<{ path: string }> } | undefined)?.items.map((item) => item.path).sort();

  it("one Continue applies the review and uploads the file, also after a restart", async () => {
    const { a, b } = await held();
    expect(reviewed(await b.restart().continuePending())).toBeUndefined();
    expect(await readFile(join(b.root, "n0.md"), "utf8")).toBe("new n0.md\n");
    expect((await b.sync.run()).uploaded).toBe(0);
    await a.sync.run();
    expect(await readFile(join(a.root, "mine.md"), "utf8")).toBe("mine\n");
  });

  it("a file added after the review asks again, and the next Continue finishes", async () => {
    const { a, b } = await held();
    await writeFile(join(b.root, "later.md"), "later\n");
    expect(reviewed(await b.sync.continuePending())).toContain("later.md");
    expect(await readFile(join(b.root, "n0.md"), "utf8")).toBe("page 0\n");
    expect(reviewed(await b.sync.continuePending())).toBeUndefined();
    await a.sync.run();
    expect(await readFile(join(a.root, "later.md"), "utf8")).toBe("later\n");
    expect(await readFile(join(a.root, "mine.md"), "utf8")).toBe("mine\n");
  });

  it("a file renamed after the review asks again under its new name", async () => {
    const { a, b } = await held();
    await rename(join(b.root, "mine.md"), join(b.root, "renamed.md"));
    const again = reviewed(await b.sync.continuePending());
    expect(again).toContain("renamed.md");
    expect(again).not.toContain("mine.md");
    expect(reviewed(await b.sync.continuePending())).toBeUndefined();
    await a.sync.run();
    expect(await readdir(a.root)).toContain("renamed.md");
    expect(await readdir(a.root)).not.toContain("mine.md");
  });

  it("other bytes put at a reviewed rename's new path ask again as a new file, not as that page", async () => {
    const a = await device("A", { ...manyPages(12), "extra.md": "extra\n" });
    const b = await device("B");
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(manyPages(12))) await writeFile(join(a.root, name), `new ${name}\n`);
    await a.sync.run();
    expect((await a.sync.continuePending()).pending).toBeUndefined();
    await rename(join(b.root, "extra.md"), join(b.root, "moved.md"));
    expect(reviewed(await b.sync.run())).toContain("moved.md");
    await writeFile(join(b.root, "moved.md"), "something else\n");
    // A new file plus a deleted page, not the old page with someone else's bytes.
    const again = reviewed(await b.sync.continuePending());
    expect(again).toContain("moved.md");
    expect(again).toContain("extra.md");
    expect(reviewed(await b.sync.continuePending())).toBeUndefined();
  });

  it("a different new file at the same path on the other device is still kept as its own file", async () => {
    const { a, b } = await held();
    await writeFile(join(a.root, "mine.md"), "from A\n");
    await a.sync.run();
    expect(reviewed(await b.sync.continuePending())).toBeUndefined();
    await a.sync.run();
    for (const root of [a.root, b.root]) {
      const names = (await readdir(root)).filter((name) => name.startsWith("mine"));
      expect((await Promise.all(names.map((name) => readFile(join(root, name), "utf8")))).sort()).toEqual(["from A\n", "mine\n"]);
    }
  }, 30_000); // a held review plus four rounds of fsync'd writes timed out at the default 5 s in a busy run (#cmeg2q6x)
});

describe("a device's own mass change next to a first upload (#x2vtjxhc)", () => {
  const authorB = { account: accountId, device: "00000000-0000-4000-8000-000000000003", deviceName: "B" };
  const names = Object.keys(manyPages(12));
  const paths = (outcome: { pending?: unknown }) => (outcome.pending as { items: Array<{ path: string; action: string }> } | undefined)?.items.map((item) => `${item.action} ${item.path}`).sort();
  const linking = (files: Record<string, string>) => ({ author: authorB, linkUploads: new Map(Object.entries(files).map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")])) });

  /** A has 12 synced pages; B's link has just uploaded `b.md` as `initial`, which A hasn't pulled. */
  async function linked() {
    const a = await device("A", manyPages(12));
    await a.sync.run();
    const b = await device("B", { "b.md": "b\n" }, undefined, linking({ "b.md": "b\n" }));
    expect((await b.sync.run()).uploaded).toBe(1);
    const { commits } = await b.remote.listCommits(vaultId, 1, 10);
    const frame = new Uint8Array(Buffer.from(commits[0]!.frame, "base64"));
    const plain = await decryptCommit({ vaultKey, vaultId, epoch: 1, seq: 2, frame, plaintext: new Uint8Array() });
    expect(JSON.parse(new TextDecoder().decode(plain)).intent.kind).toBe("initial");
    return { a, b };
  }

  it("asks on both devices when A replaced its pages", async () => {
    const { a, b } = await linked();
    for (const name of names) await writeFile(join(a.root, name), `new ${name}\n`);
    const held = await a.sync.run();
    expect(paths(held)).toEqual(names.map((name) => `replace ${name}`).sort());
    expect(held.uploaded).toBe(0);
    expect(await readdir(a.root)).not.toContain("b.md");
    expect(paths(await a.sync.continuePending())).toBeUndefined();
    expect(await readFile(join(a.root, "b.md"), "utf8")).toBe("b\n");
    expect(paths(await b.restart({ linkUploads: undefined }).run())).toHaveLength(12);
    expect(await readFile(join(b.root, "n0.md"), "utf8")).toBe("page 0\n");
  });

  it("asks on both devices when A's pages were deleted", async () => {
    const { a, b } = await linked();
    for (const name of names) await rm(join(a.root, name));
    const held = await a.sync.run();
    expect(paths(held)).toHaveLength(12);
    expect(paths(held)!.every((item) => item.startsWith("delete "))).toBe(true);
    expect(held.uploaded).toBe(0);
    expect(paths(await a.sync.continuePending())).toBeUndefined();
    expect(paths(await b.restart({ linkUploads: undefined }).run())!.filter((item) => item.startsWith("delete "))).toHaveLength(12);
    expect(await readdir(b.root)).toContain("n0.md");
  });

  it("asks on A about many files added from outside: B's first upload isn't A's", async () => {
    const { a } = await linked();
    const added = Array.from({ length: 12 }, (_, index) => `added${index}.md`);
    for (const name of added) await writeFile(join(a.root, name), `${name}\n`);
    expect(paths(await a.sync.run())).toEqual(added.map((name) => `replace ${name}`).sort());
  });

  it.each([false, true])("asks about 60 deletes an older version sent as `initial` (next to an edit: %s)", async (withEdit) => {
    const a = await device("A", manyPages(60));
    await a.sync.run();
    const b = await device("B", {}, undefined, { author: authorB });
    await b.sync.run();
    const index = JSON.parse(await readFile(join(a.binding, "index.json"), "utf8")) as { head: { seq: number; frameHash: string }; rows: Array<{ fileId: string; path: string }> };
    const send = (seq: number, prev: string | null, kind: "initial" | "edit", changes: Change[]) => uploadRound({
      remote: a.remote, vaultId, epoch: 1, vaultKey, seq, prev,
      author: { account: accountId, device: deviceId, deviceName: "A" },
      intent: { kind }, changes, existingPaths: new Map(),
      outboxFile: join(dir, "old-outbox.json"),
      readBlob: async () => { throw new Error("no blobs"); },
    });
    const sent = await send(index.head.seq + 1, index.head.frameHash, "initial", index.rows.map((row) => ({ op: "move", fileId: row.fileId, path: `.trash/t/${row.path}` })));
    if (withEdit) await send(sent.seq, sent.prev, "edit", [{ op: "dir", path: "New" }]);
    const held = paths(await b.sync.run());
    expect(held).toHaveLength(60);
    expect(held!.every((item) => item.startsWith("delete "))).toBe(true);
    expect(await readdir(b.root)).toContain("n0.md");
  });

  /** Lets `count` commits through, then the connection is gone. */
  const dropsAfter = (count: number) => (base: Remote): Remote => ({
    ...base,
    postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
      if (count-- <= 0) throw new Error("offline");
      return base.postCommit(...args);
    },
  });

  it("doesn't ask about the rest of this device's own interrupted first upload", async () => {
    const a = await device("A", manyPages(40), dropsAfter(1), { maxCommitBytes: 3000 });
    await expect(a.sync.run()).rejects.toThrow();
    const resumed = await a.restart({ remote: remote() }).run();
    expect(paths(resumed)).toBeUndefined();
    const b = await device("B", {}, undefined, { author: authorB });
    expect(paths(await b.sync.run())).toBeUndefined();
    expect((await readdir(b.root)).filter((name) => name.endsWith(".md"))).toHaveLength(40);
  });

  it("still asks about synced pages replaced while this device's link was interrupted", async () => {
    const a = await device("A", manyPages(12));
    await a.sync.run();
    const added = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`b${index}.md`, `b ${index}\n`]));
    const b = await device("B", {}, undefined, { author: authorB });
    await b.sync.run();
    for (const [name, text] of Object.entries(added)) await writeFile(join(b.root, name), text);
    await expect(b.restart({ ...linking(added), maxCommitBytes: 3000, remote: dropsAfter(1)(remote()) }).run()).rejects.toThrow();
    for (const name of names) await writeFile(join(b.root, name), `new ${name}\n`);
    expect(paths(await b.sync.run())).toEqual(names.map((name) => `replace ${name}`).sort());
    // What goes up after Continue isn't this link any more: A is asked too.
    // One Continue covers the rest of the cut-off link too (#xxvjiekp).
    expect(paths(await b.sync.continuePending())).toBeUndefined();
    expect(paths(await a.sync.run())).toEqual(names.map((name) => `replace ${name}`).sort());
  });
});

describe("E7 triggers", () => {
  it("debounces WS/watch events and serializes them through one loop", async () => {
    const { VaultTriggers } = await import("../../../src/sync/engine/loop.js");
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    const triggers = new VaultTriggers(
      {
        run: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          runs += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
          return {} as never;
        },
      },
      { debounceMs: 5 },
    );
    triggers.notify("ws");
    triggers.notify("watch");
    await new Promise((resolve) => setTimeout(resolve, 80));
    triggers.notify("start");
    await new Promise((resolve) => setTimeout(resolve, 80));
    triggers.stop();
    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
  });
});

describe("E7 long absence", () => {
  it("records L=R, fast-forwards L=B, and makes a conflict copy for L≠B from a snapshot", async () => {
    const { computeBlobId, encryptBlob, encryptSnapshot } = await import("@gumply/sync-crypto");
    const { snapshotOf, encodeSnapshot } = await import("../../../src/sync/engine/manifest.js");
    const { emptyIndex, saveIndex, upsertRow } = await import("../../../src/sync/engine/local-index.js");
    const { createHash } = await import("node:crypto");
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");

    const root = join(dir, "L", "vault");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "Same.md"), "same\n");
    await writeFile(join(root, "Clean.md"), "old\n");
    await writeFile(join(root, "Edited.md"), "mine\n");
    const store = new VaultStore(root);
    await store.init();

    const blob = async (blobIdFor: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      const blobId = await computeBlobId(vaultKey, vaultId, bytes);
      const container = await encryptBlob({ vaultKey, epoch: 1, vaultId, blobId, plaintext: bytes });
      return { blobId, container };
    };
    const same = await blob("same", "same\n");
    const clean = await blob("clean", "new\n");
    const edited = await blob("edited", "remote\n");
    const entries = [
      { fileId: "Same", path: "Same.md", kind: "page" as const, hash: hash("same\n"), size: 5, blobId: same.blobId, epoch: 1 },
      { fileId: "Clean", path: "Clean.md", kind: "page" as const, hash: hash("new\n"), size: 4, blobId: clean.blobId, epoch: 1 },
      { fileId: "Edited", path: "Edited.md", kind: "page" as const, hash: hash("remote\n"), size: 7, blobId: edited.blobId, epoch: 1 },
    ];
    const document = snapshotOf({ files: new Map(entries.map((entry) => [entry.fileId, entry])), folders: new Set() }, 10, "previous-frame");
    const container = await encryptSnapshot({ vaultKey, epoch: 1, vaultId, seq: 10, plaintext: encodeSnapshot(document) });
    let index = emptyIndex();
    for (const entry of [entries[0]!, entries[1]!, entries[2]!]) {
      const base = entry.fileId === "Same" ? hash("same\n") : entry.fileId === "Clean" ? hash("old\n") : hash("old\n");
      index = upsertRow(index, { fileId: entry.fileId, path: entry.path, localPath: entry.path, kind: "page", base, blobId: "b".padEnd(44, "a"), epoch: 1 });
    }
    await saveIndex(join(dir, "L", "appdata", "index.json"), index);

    const blobs = new Map([same, clean, edited].map((item) => [item.blobId, item.container]));
    let firstList = true;
    const fake: Remote = {
      headBlob: async () => true,
      putBlob: async () => undefined,
      postCommit: async () => ({ seq: 0 }),
      listCommits: async () => {
        if (firstList) {
          firstList = false;
          const { SyncApiError } = await import("../../../src/sync/client.js");
          throw new SyncApiError(410, "pruned");
        }
        return { commits: [], head: 10 };
      },
      putSnapshot: async () => undefined,
      latestSnapshot: async () => ({ seq: 10, epoch: 1, container: Buffer.from(container).toString("base64") }),
      getBlob: async (_vault, blobId) => ({ container: blobs.get(blobId)!, epoch: 1 }),
    };
    const sync = new VaultSync({
      root,
      bindingDir: join(dir, "L", "appdata"),
      vaultId,
      remote: fake,
      store,
      vaultKey,
      keysByEpoch: new Map([[1, vaultKey]]),
      epoch: 1,
      author: { account: accountId, device: deviceId, deviceName: "L" },
      now: () => new Date("2026-12-08T04:30:05Z"),
    });
    const outcome = await sync.run();
    expect(outcome.longAbsent).toBe(true);
    expect(await readFile(join(root, "Same.md"), "utf8")).toBe("same\n");
    expect(await readFile(join(root, "Clean.md"), "utf8")).toBe("new\n");
    expect(await readFile(join(root, "Edited.md"), "utf8")).toBe("mine\n");
    const names = await (await import("node:fs/promises")).readdir(root);
    expect(names.some((name) => name.includes("Gumply sync conflict"))).toBe(true);
    const { entries: versions } = await readHistory(historyDir(root, "Clean"));
    expect(versions.some((entry) => entry.reason === "before-sync")).toBe(true);
  });
});

describe("E7 name clashes", () => {
  it("two devices creating the same path get two file ids and one conflict copy", async () => {
    const a = await device("A", { "Plan.md": "from A\n" });
    const b = await device("B", { "Plan.md": "from B\n" });
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    for (const device of [a, b]) {
      expect(await readFile(join(device.root, "Plan.md"), "utf8")).toBe("from A\n");
      const names = await (await import("node:fs/promises")).readdir(device.root);
      const copies = names.filter((name) => name.includes("Gumply sync conflict"));
      expect(copies).toHaveLength(1);
      expect(await readFile(join(device.root, copies[0]!), "utf8")).toBe("from B\n");
      const index = JSON.parse(await readFile(join(device.binding, "index.json"), "utf8")) as { rows: unknown[] };
      expect(index.rows).toHaveLength(2);
    }
  });
});

describe("E7 empty folders", () => {
  it("an empty folder on A appears on B, and deleting it removes it on B", async () => {
    const a = await device("A", {});
    const b = await device("B", {});
    await (await import("node:fs/promises")).mkdir(join(a.root, "Empty"));
    await a.sync.run();
    await b.sync.run();
    expect(await (await import("node:fs/promises")).stat(join(b.root, "Empty"))).toBeTruthy();
    await (await import("node:fs/promises")).rm(join(a.root, "Empty"), { recursive: true });
    const pending = await a.sync.run();
    if (pending.pending) await a.sync.continuePending();
    await b.sync.run();
    await expect((await import("node:fs/promises")).stat(join(b.root, "Empty"))).rejects.toThrow();
  });

  it("removes the empty source folder after A deletes a folder with files", async () => {
    const files: Record<string, string> = {};
    for (const name of ["a", "b", "c"]) files[`Projects/${name}.md`] = `${name}\n`;
    const a = await device("A", files);
    const b = await device("B", files);
    await a.sync.run();
    await b.sync.run();
    await (await import("node:fs/promises")).rm(join(a.root, "Projects"), { recursive: true });
    await a.sync.run();
    await b.sync.run();
    for (const device of [a, b]) {
      await expect((await import("node:fs/promises")).stat(join(device.root, "Projects"))).rejects.toThrow();
    }
  });

  it("B keeps an empty folder that became non-empty when A deletes it", async () => {
    const a = await device("A", {});
    const b = await device("B", {});
    await (await import("node:fs/promises")).mkdir(join(a.root, "Empty"));
    await a.sync.run();
    await b.sync.run();
    await (await import("node:fs/promises")).writeFile(join(b.root, "Empty/keep.md"), "kept\n");
    await (await import("node:fs/promises")).rm(join(a.root, "Empty"), { recursive: true });
    const pending = await a.sync.run();
    if (pending.pending) await a.sync.continuePending();
    await b.sync.run();
    expect(await readFile(join(b.root, "Empty/keep.md"), "utf8")).toBe("kept\n");
  });
});

describe("§8.1 one incoming brake per split round", () => {
  const headSeq = async (device: string): Promise<number> => {
    const index = JSON.parse(await readFile(join(dir, device, "appdata", "index.json"), "utf8")) as { head?: { seq: number } };
    return index.head?.seq ?? 0;
  };
  const trashCount = async (root: string, suffix = ".md"): Promise<number> =>
    (await readdir(join(root, ".trash"), { recursive: true })).filter((name) => name.endsWith(suffix)).length;

  it("S-1 a 3-part delete round gives B one brake with the full count", { timeout: 120_000 }, async () => {
    const files = manyPages(60);
    const a = await device("A", files);
    const b = await device("B", {}, undefined, { author: { account: "account-b", device: deviceId, deviceName: "B" } });
    await a.sync.run();
    await b.sync.run();
    const before = await headSeq("B");
    for (const name of Object.keys(files)) await rm(join(a.root, name));

    // A's own 60 deletes trip the outgoing brake first; Continue uploads them.
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    const firstPart = deferred();
    const release = deferred();
    let armed = true;
    const aSync = a.restart({
      maxCommitBytes: SPLIT_BYTES,
      remote: gatedRemote({ onFirstPart: () => firstPart.resolve(), release: release.promise, armed: () => armed })(a.remote),
    });
    const aRun = aSync.continuePending();
    await firstPart.promise;
    const bNamed = b.restart({ personNameFor: (account: string) => account === accountId ? "a@example.test" : undefined });
    const waiting = await bNamed.run();
    expect(waiting.waiting).toBeDefined();
    expect(waiting.waiting?.n).toBe(3);
    expect(waiting.pending).toBeUndefined();
    expect(waiting.applied).toBe(0);
    expect(await headSeq("B")).toBe(before);
    armed = false;
    release.resolve();
    await aRun;

    const braked = await bNamed.run();
    expect((braked.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    const brakeItems = (braked.pending as { items?: Array<{ device: string }> } | undefined)?.items ?? [];
    expect(brakeItems[0]?.device).toBe("A (a@example.test)");
    expect(braked.waiting).toBeUndefined();
    await bNamed.continuePending();
    expect(await trashCount(b.root)).toBe(60);
  });

  it("S-2 B pulls only after all 3 parts: one brake of 60, no wait", { timeout: 120_000 }, async () => {
    const files = manyPages(60);
    const a = await device("A", files);
    const b = await device("B");
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(files)) await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    await a.restart({ maxCommitBytes: SPLIT_BYTES }).continuePending();
    const braked = await b.sync.run();
    expect(braked.waiting).toBeUndefined();
    expect((braked.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
  });

  it("S-3 an interrupted sender waits, then falls back per part after 2 minutes", { timeout: 120_000 }, async () => {
    const files = manyPages(60);
    let clock = new Date("2026-12-08T04:30:05Z");
    const a = await device("A", files);
    const b = await device("B", {}, undefined, { now: () => clock });
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(files)) await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    let stop = false;
    let posts = 0;
    const aSync = a.restart({
      maxCommitBytes: SPLIT_BYTES,
      shouldStop: () => stop,
      remote: {
        ...a.remote,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          const result = await a.remote.postCommit(...args);
          posts += 1;
          if (posts === 2) stop = true;
          return result;
        },
      },
    });
    const stopped = await aSync.continuePending();
    expect(stopped.stopped).toBe(true);

    const waiting = await b.sync.run();
    expect(waiting.waiting).toBeDefined();
    expect(waiting.waiting?.n).toBe(3);
    expect(waiting.waiting?.partsSeen).toBe(2);
    clock = new Date(clock.getTime() + 120_001);
    const fallback = await b.sync.run();
    expect(fallback.waiting).toBeUndefined();
    expect((fallback.pending as { items: unknown[] } | undefined)?.items).toHaveLength(40);
    await b.sync.continuePending();

    const rest = await a.sync.run();
    if (rest.pending) await a.sync.continuePending();
    const last = await b.sync.run();
    expect(last.waiting).toBeUndefined();
    expect(await trashCount(b.root)).toBe(60);
  });

  it("S-4 a trailing commit closes the group: B runs at once with parts 1-2 plus the edit", { timeout: 120_000 }, async () => {
    const files = manyPages(60);
    let cClock = new Date("2026-12-08T04:30:05Z");
    const a = await device("A", files);
    const b = await device("B");
    const c = await device("C", files, undefined, { now: () => cClock });
    await a.sync.run();
    await b.sync.run();
    await c.sync.run();
    for (const name of Object.keys(files)) await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    let stop = false;
    let posts = 0;
    const aSync = a.restart({
      maxCommitBytes: SPLIT_BYTES,
      shouldStop: () => stop,
      remote: {
        ...a.remote,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          const result = await a.remote.postCommit(...args);
          posts += 1;
          if (posts === 2) stop = true;
          return result;
        },
      },
    });
    expect((await aSync.continuePending()).stopped).toBe(true);
    await writeFile(join(c.root, "n59.md"), "edited by C\n");
    // C waits too; advancing its clock past the idle limit makes it fall back
    // before it uploads the edit, so the edit lands after parts 1-2.
    expect((await c.sync.run()).waiting).toBeDefined();
    cClock = new Date(cClock.getTime() + 120_001);
    const cFallback = await c.sync.run();
    if (cFallback.pending) await c.sync.continuePending();
    const braked = await b.sync.run();
    expect(braked.waiting).toBeUndefined();
    // 40 deletes from parts 1-2 plus C's replace of n59.
    expect((braked.pending as { items: unknown[] } | undefined)?.items).toHaveLength(41);
  });

  it("S-5 a part group of new-file puts only never waits", { timeout: 120_000 }, async () => {
    const a = await device("A", {});
    const b = await device("B", {});
    await a.sync.run();
    await b.sync.run();
    for (let index = 0; index < 9; index += 1) await writeFile(join(a.root, `new${index}.md`), `new ${index}\n`);
    const firstPart = deferred();
    const release = deferred();
    const aRun = a.restart({
      maxCommitBytes: 1300,
      remote: gatedRemote({ onFirstPart: () => firstPart.resolve(), release: release.promise, armed: () => true })(a.remote),
    }).run();
    await firstPart.promise;
    const first = await b.sync.run();
    expect(first.waiting).toBeUndefined();
    expect(first.applied).toBeGreaterThan(0);
    release.resolve();
    await aRun;
    const rest = await b.sync.run();
    expect(rest.waiting).toBeUndefined();
    expect((await readdir(b.root)).filter((name) => name.startsWith("new")).length).toBe(9);
  });

  it("S-6 the 10-minute cap ends a steady stream of parts", { timeout: 120_000 }, async () => {
    const files = manyPages(30);
    let clock = new Date("2026-12-08T04:30:05Z");
    const a = await device("A", files);
    const b = await device("B", {}, undefined, { now: () => clock });
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(files)) await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(30);
    const first = deferred();
    const eighth = deferred();
    const releaseFirst = deferred();
    const releaseEighth = deferred();
    let posts = 0;
    const aSync = a.restart({
      maxCommitBytes: 1300,
      remote: {
        ...a.remote,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          const result = await a.remote.postCommit(...args);
          posts += 1;
          clock = new Date(clock.getTime() + 90_000);
          if (posts === 1) {
            first.resolve();
            await releaseFirst.promise;
          }
          if (posts === 8) {
            eighth.resolve();
            await releaseEighth.promise;
          }
          return result;
        },
      },
    });
    const aRun = aSync.continuePending();
    await first.promise;
    const early = await b.sync.run();
    expect(early.waiting).toBeDefined();
    releaseFirst.resolve();
    await eighth.promise;
    const capped = await b.sync.run();
    expect(capped.waiting).toBeUndefined();
    const cappedItems = (capped.pending as { items: unknown[] } | undefined)?.items.length ?? capped.applied;
    expect(cappedItems).toBeGreaterThan(0);
    releaseEighth.resolve();
    await aRun;
  });

  it("S-7 a local edit while waiting is not uploaded until the group ends", { timeout: 120_000 }, async () => {
    const files = { ...manyPages(60), "keep.md": "original\n" };
    const a = await device("A", files);
    const b = await device("B");
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(files)) if (name !== "keep.md") await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    const firstPart = deferred();
    const release = deferred();
    let armed = true;
    const aSync = a.restart({
      maxCommitBytes: SPLIT_BYTES,
      remote: gatedRemote({ onFirstPart: () => firstPart.resolve(), release: release.promise, armed: () => armed })(a.remote),
    });
    const aRun = aSync.continuePending();
    await firstPart.promise;
    const before = await headSeq("B");
    await writeFile(join(b.root, "keep.md"), "edited while waiting\n");
    const whileWaiting = await b.sync.run();
    expect(whileWaiting.waiting).toBeDefined();
    expect(whileWaiting.applied).toBe(0);
    expect(await headSeq("B")).toBe(before);
    armed = false;
    release.resolve();
    await aRun;
    const braked = await b.sync.run();
    expect((braked.pending as { items: unknown[] } | undefined)?.items.length).toBeGreaterThanOrEqual(60);
    await b.sync.continuePending();
    await b.sync.run();
    await a.sync.run();
    expect(await readFile(join(a.root, "keep.md"), "utf8")).toBe("edited while waiting\n");
  });

  it("S-8b the waiting state survives a restart and the cap still holds", { timeout: 120_000 }, async () => {
    const files = manyPages(60);
    let clock = new Date("2026-12-08T04:30:05Z");
    const a = await device("A", files);
    const b = await device("B", {}, undefined, { now: () => clock });
    await a.sync.run();
    await b.sync.run();
    for (const name of Object.keys(files)) await rm(join(a.root, name));
    const aPending = await a.sync.run();
    expect((aPending.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    const firstPart = deferred();
    const release = deferred();
    let armed = true;
    const aSync = a.restart({
      maxCommitBytes: SPLIT_BYTES,
      remote: gatedRemote({ onFirstPart: () => firstPart.resolve(), release: release.promise, armed: () => armed })(a.remote),
    });
    const aRun = aSync.continuePending();
    await firstPart.promise;
    expect((await b.sync.run()).waiting).toBeDefined();
    clock = new Date(clock.getTime() + PART_WAIT_CAP_MS + 1);
    const capped = await b.restart({ now: () => clock }).run();
    expect(capped.waiting).toBeUndefined();
    armed = false;
    release.resolve();
    await aRun;
  });
});

describe("H2: read-only members", () => {
  it("H2-2 a read member never uploads; a remote edit to a local edit becomes a copy", { timeout: 60_000 }, async () => {
    const files = { "Plan.md": "one\n" };
    const a = await device("A", files);
    const b = await device("B", files, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    const before = server!.commits(vaultId).length;

    await writeFile(join(b.root, "Plan.md"), "local edit\n");
    const quiet = await b.sync.run();
    expect(quiet.notSynced).toContain("Plan.md");
    expect(server!.commits(vaultId)).toHaveLength(before);
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("local edit\n");

    await writeFile(join(a.root, "Plan.md"), "remote edit\n");
    await a.sync.run();
    const copied = await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("local edit\n");
    const copies = async () => (await readdir(b.root)).filter((name) => name.includes("Gumply sync conflict"));
    expect(await copies()).toHaveLength(1);

    await b.sync.run();
    expect(await copies()).toHaveLength(1);
    expect(copied.applied).toBeGreaterThan(0);
  });

  describe("#5vjgzpbb: a reader's page that differs only in its own `updated:` stamp", () => {
    const plan = (updated: string, body = "Body.\n", title = "Plan") =>
      `---\ntitle: ${title}\ntags: []\ncreated: 2026-12-01T00:00:00.000Z\nupdated: ${updated}\n---\n\n${body}`;
    const SYNCED = plan("2026-12-13T04:08:26.207Z");
    const THEIRS = plan("2026-12-13T04:09:00.000Z", "Their next version.\n");
    const copies = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict"));

    /** A and reader B in step on SYNCED; B's file then becomes `mine`, and A commits THEIRS. */
    async function drifted(mine: string, options: { role?: "read" | "edit"; failHistory?: boolean } = {}) {
      const logs: string[] = [];
      const a = await device("A", { "Plan.md": SYNCED });
      const b = await device("B", { "Plan.md": SYNCED }, undefined, { role: options.role ?? "read", log: (line: string) => logs.push(line) });
      await a.sync.run();
      await b.sync.run();
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(SYNCED);
      await writeFile(join(b.root, "Plan.md"), mine);
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), THEIRS);
      await a.sync.run();
      if (options.failHistory) {
        const write = b.store.syncWrite.bind(b.store);
        vi.spyOn(b.store, "syncWrite").mockImplementation(async (input) => {
          if (input.history === "sync-before") throw Object.assign(new Error("history full"), { code: "ENOSPC" });
          return write(input);
        });
      }
      await b.sync.run();
      return { a, b, logs };
    }

    it("takes the owner's version, keeps its own bytes in History, and follows later edits", { timeout: 60_000 }, async () => {
      const mine = plan("2026-12-13T04:08:26.210Z");
      const { a, b, logs } = await drifted(mine);
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(THEIRS);
      expect(await copies(b.root)).toEqual([]);
      const { entries } = await readHistory(historyDir(b.root, "Plan"));
      const kept = createHash("sha256").update(mine).digest("hex");
      expect(entries.some((entry) => entry.reason === "before-sync" && entry.sha256 === kept)).toBe(true);
      expect(logs).toContain("reader_stale_stamp_healed:1");
      expect(logs.join("\n")).not.toMatch(/Plan|Body/);

      const later = plan("2026-12-13T04:10:00.000Z", "Later.\n");
      await writeFile(join(a.root, "Plan.md"), later);
      await a.sync.run();
      await b.sync.run();
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(later);
      expect(await copies(b.root)).toEqual([]);
    });

    for (const [what, mine] of [
      ["a body byte", plan("2026-12-13T04:08:26.210Z", "Body!\n")],
      ["another frontmatter key", plan("2026-12-13T04:08:26.210Z", "Body.\n", "Plans")],
      ["a frontmatter that can't be read", SYNCED.replace("---\n\nBody.", "\nBody.").replace("updated: 2026-12-13T04:08:26.207Z", "updated: 2026-12-13T04:08:26.210Z")],
      ["the line endings", plan("2026-12-13T04:08:26.210Z").replace(/\n/g, "\r\n")],
    ] as const) {
      it(`still makes a copy when ${what} differs too`, { timeout: 60_000 }, async () => {
        const { b, logs } = await drifted(mine);
        expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(mine);
        expect(await copies(b.root)).toHaveLength(1);
        expect(logs.some((line) => line.startsWith("reader_stale_stamp_healed"))).toBe(false);
      });
    }

    it("makes a copy, and leaves the file, when History can't keep its bytes", { timeout: 60_000 }, async () => {
      const mine = plan("2026-12-13T04:08:26.210Z");
      const { b, logs } = await drifted(mine, { failHistory: true });
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(mine);
      expect(await copies(b.root)).toHaveLength(1);
      expect(logs).toContain("reader_stale_stamp_heal_failed:ENOSPC:1");
      expect(logs.some((line) => line.startsWith("reader_stale_stamp_healed"))).toBe(false);
    });

    it("a former reader who kept the page here (now a writer) still gets a copy, as before", { timeout: 60_000 }, async () => {
      const mine = plan("2026-12-13T04:08:26.210Z");
      const logs: string[] = [];
      const a = await device("A", { "Plan.md": SYNCED });
      const b = await device("B", { "Plan.md": SYNCED }, undefined, { role: "read" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(b.root, "Plan.md"), mine);
      await b.sync.run();
      const editor = b.restart({ role: "edit", log: (line: string) => logs.push(line) });
      await editor.run();
      await answerHeldBack(b.binding, { upload: false, files: ["Plan.md"] });
      await writeFile(join(a.root, "Plan.md"), THEIRS);
      await a.sync.run();
      await editor.run();
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(mine);
      expect(await copies(b.root)).toHaveLength(1);
      expect(logs.some((line) => line.startsWith("reader_stale_stamp"))).toBe(false);
    });

    it("a writer's stamp-only change goes the writer's way, not this one", { timeout: 60_000 }, async () => {
      const { b, logs } = await drifted(plan("2026-12-13T04:08:26.210Z"), { role: "edit" });
      expect(logs.some((line) => line.startsWith("reader_stale_stamp"))).toBe(false);
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toContain("Their next version.");
    });
  });

  it("H2-3/H2-6 read edits wait; switching to edit uploads them only after a yes (#v6nns3e8)", { timeout: 60_000 }, async () => {
    const files = { "Plan.md": "one\n" };
    const a = await device("A", files);
    const b = await device("B", files, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "kept local\n");
    expect((await b.sync.run()).notSynced).toContain("Plan.md");
    // The owner granted edit: the next rounds may upload, but ask first.
    const editor = b.restart({ role: "edit" });
    for (let round = 0; round < 2; round += 1) {
      expect((await editor.run()).heldBack).toEqual([{ path: "Plan.md", action: "upload", ask: true }]);
    }
    await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("one\n");
    await answerHeldBack(b.binding, { upload: true, files: ["Plan.md"] });
    expect(await editor.run()).not.toHaveProperty("heldBack");
    await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("kept local\n");
  });

  for (const [how, base, mine, theirs] of [
    ["to the same line", "one\n", "mine\n", "theirs\n"],
    // These two would merge, and the merged page would no longer be what the person kept.
    ["to another paragraph", "top\n\nmiddle\n\nend\n", "my top\n\nmiddle\n\nend\n", "top\n\nmiddle\n\ntheir end\n"],
  ] as const) it(`a kept edit takes the other side's edit ${how} as a copy, and neither is sent (#v6nns3e8)`, { timeout: 60_000 }, async () => {
    const files = { "Plan.md": base };
    const a = await device("A", files);
    const b = await device("B", files, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), mine);
    const editor = b.restart({ role: "edit" });
    await editor.run();
    await answerHeldBack(b.binding, { upload: false, files: ["Plan.md"] });
    await writeFile(join(a.root, "Plan.md"), theirs);
    await a.sync.run();
    const commits = server!.commits(vaultId).length;
    for (let round = 0; round < 2; round += 1) {
      const out = await editor.run();
      expect(out.heldBack).toEqual([{ path: "Plan.md", action: "upload", ask: false }]);
    }
    expect(server!.commits(vaultId)).toHaveLength(commits);
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(mine);
    expect((await readdir(b.root)).filter((name) => name.includes("Gumply sync conflict"))).toHaveLength(1);
  });

  describe("after Keep or before an answer (#v6nns3e8 review)", { timeout: 60_000 }, () => {
    const serverFiles = async () => [...(await fetchRemoteManifest({ remote: remote(), vaultId, vaultKey, keysByEpoch: new Map([[1, vaultKey]]) } as never)).manifest.files.values()].map((file) => file.path).sort();
    /** B changed something as a reader and may edit now. `offline.now` makes B's commits fail. */
    const promoted = async (change: (root: string) => Promise<unknown>, files: Record<string, string> = { "Plan.md": "one\n" }) => {
      const offline = { now: false };
      const a = await device("A", files);
      const b = await device("B", files, (base) => ({ ...base, postCommit: async (...args) => { if (offline.now) throw new Error("fetch failed"); return base.postCommit(...args); } }), { role: "read" });
      await a.sync.run();
      await b.sync.run();
      await change(b.root);
      const editor = b.restart({ role: "edit" });
      const first = (await editor.run()).heldBack!;
      const answer = async (upload: boolean) => answerHeldBack(b.binding, { upload, files: first.map((file) => file.path) });
      return { a, b, editor, offline, answer };
    };
    const diary = (root: string) => writeFile(join(root, "Diary.md"), "SECRET\n");
    const copies = async (root: string) => (await readdir(root)).filter((name) => name.includes("Gumply sync conflict"));

    it("a kept file renamed under a new file with its old name isn't sent, nor is a copy of one", async () => {
      const { b, editor, answer } = await promoted(diary);
      await answer(false);
      await rename(join(b.root, "Diary.md"), join(b.root, "Old diary.md"));
      await diary(b.root);
      await writeFile(join(b.root, "Diary.md"), "a new one\n");
      await editor.run();
      await writeFile(join(b.root, "Diary 2.md"), "SECRET\n");
      await editor.run();
      expect(await serverFiles()).toEqual(["Plan.md"]);
    });

    for (const keep of [true, false]) {
      it(`a held file moved aside for another person's isn't forgotten when the round then fails (kept: ${keep})`, async () => {
        const { a, b, editor, offline, answer } = await promoted(diary);
        if (keep) await answer(false);
        await writeFile(join(a.root, "Diary.md"), "theirs\n");
        await a.sync.run();
        await writeFile(join(b.root, "Other.md"), "for everyone\n");
        offline.now = true;
        await expect(editor.run()).rejects.toThrow("fetch failed");
        offline.now = false;
        const out = await editor.run();
        const [aside] = await copies(b.root);
        expect(await readFile(join(b.root, aside!), "utf8")).toBe("SECRET\n");
        expect(out.heldBack).toEqual([{ path: aside, action: "upload", ask: !keep }]);
        expect(await serverFiles()).toEqual(["Diary.md", "Other.md", "Plan.md"]);
      });
    }

    it("nor when it is also edited before the next round", async () => {
      const { a, b, editor, offline } = await promoted(diary);
      await writeFile(join(a.root, "Diary.md"), "theirs\n");
      await a.sync.run();
      await writeFile(join(b.root, "Other.md"), "for everyone\n");
      offline.now = true;
      await expect(editor.run()).rejects.toThrow("fetch failed");
      offline.now = false;
      const [aside] = await copies(b.root);
      await writeFile(join(b.root, aside!), "SECRET, longer\n");
      expect((await editor.run()).heldBack).toEqual([{ path: aside, action: "upload", ask: true }]);
      expect(await serverFiles()).toEqual(["Diary.md", "Other.md", "Plan.md"]);
    });

    it("a held file moved aside is listed under its new name at once, and stays held when edited next", async () => {
      const { a, b, editor, answer } = await promoted(diary);
      await answer(false);
      await writeFile(join(a.root, "Diary.md"), "theirs\n");
      await a.sync.run();
      const out = await editor.run();
      const [aside] = await copies(b.root);
      expect(out.heldBack).toEqual([{ path: aside, action: "upload", ask: false }]);
      await writeFile(join(b.root, aside!), "SECRET, longer\n");
      expect((await editor.run()).heldBack).toEqual([{ path: aside, action: "upload", ask: true }]);
      expect(await serverFiles()).toEqual(["Diary.md", "Plan.md"]);
    });

    it("a kept file renamed in a round that stops for the many-changes review isn't forgotten", async () => {
      const files = manyPages(12);
      const { a, b, editor, answer } = await promoted(diary, files);
      await answer(false);
      for (const path of Object.keys(files)) await writeFile(join(a.root, path), `theirs ${path}\n`);
      await a.sync.run();
      await a.sync.continuePending();
      await rename(join(b.root, "Diary.md"), join(b.root, "Old diary.md"));
      await writeFile(join(b.root, "Diary.md"), "a new one\n");
      expect((await editor.run()).pending).toBeDefined();
      await writeFile(join(b.root, "Old diary.md"), "SECRET, longer\n");
      await editor.continuePending();
      await editor.run();
      expect(await readFile(join(b.root, Object.keys(files)[0]!), "utf8")).toContain("theirs");
      expect(await serverFiles()).toEqual(Object.keys(files).sort());
    });

    it("nor when moving it aside fails", async () => {
      const { a, b, editor } = await promoted(diary);
      await writeFile(join(a.root, "Diary.md"), "theirs\n");
      await a.sync.run();
      const move = vi.spyOn(b.store, "syncMove").mockRejectedValueOnce(new Error("EBUSY"));
      await expect(editor.run()).rejects.toThrow("EBUSY");
      move.mockRestore();
      await editor.run();
      expect(await serverFiles()).toEqual(["Diary.md", "Plan.md"]);
    });

    it("Upload merges with what the other person changed meanwhile, also after a failed round", async () => {
      const { a, b, editor, offline, answer } = await promoted((root) => writeFile(join(root, "Plan.md"), "my top\n\nmiddle\n\nend\n"), { "Plan.md": "top\n\nmiddle\n\nend\n" });
      await writeFile(join(a.root, "Plan.md"), "top\n\nmiddle\n\ntheir end\n");
      await a.sync.run();
      await writeFile(join(b.root, "Other.md"), "for everyone\n");
      offline.now = true;
      await expect(editor.run()).rejects.toThrow("fetch failed");
      offline.now = false;
      for (let round = 0; round < 2; round += 1) await editor.run();
      // Their version is here to read, once, and isn't sent back to them.
      expect(await copies(b.root)).toHaveLength(1);
      expect(await serverFiles()).toEqual(["Other.md", "Plan.md"]);
      await answer(true);
      for (let round = 0; round < 2; round += 1) expect(await editor.run()).not.toHaveProperty("heldBack");
      await a.sync.run();
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("my top\n\nmiddle\n\ntheir end\n");
      expect(await serverFiles()).toEqual(["Other.md", "Plan.md"]);
    });

    const page = "top\n\nmiddle\n\nend\n";
    const mine = "my top\n\nmiddle\n\nend\n";
    const keepsMine = () => promoted((root) => writeFile(join(root, "Plan.md"), mine), { "Plan.md": page });

    it("shows one copy with the other person's latest text, and removes it after Upload", async () => {
      const { a, b, editor, answer } = await keepsMine();
      for (const text of ["v1", "v2", "v3"]) {
        await writeFile(join(a.root, "Plan.md"), `${page}${text}\n`);
        await a.sync.run();
        expect((await b.restart({ role: "edit" }).run()).conflictCopies).toHaveLength(1);
        expect((await b.restart({ role: "edit" }).run()).conflictCopies).toEqual([]);
        const [copy, ...more] = await copies(b.root);
        expect(more).toEqual([]);
        expect(await readFile(join(b.root, copy!), "utf8")).toBe(`${page}${text}\n`);
      }
      // One that was changed here is the person's own, and stays.
      const [own] = await copies(b.root);
      await writeFile(join(b.root, own!), "my notes on it\n");
      await writeFile(join(a.root, "Plan.md"), `${page}v4\n`);
      await a.sync.run();
      expect((await editor.run()).heldBack).toContainEqual({ path: own, action: "upload", ask: true });
      expect(await copies(b.root)).toHaveLength(2);
      await answer(true);
      await editor.run();
      expect(await copies(b.root)).toEqual([own]);
      expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("my top\n\nmiddle\n\nend\nv4\n");
    });

    it("doesn't remove a copy that is changed during the round", async () => {
      let during: (() => Promise<void>) | null = null;
      const a = await device("A", { "Plan.md": page });
      const b = await device("B", { "Plan.md": page }, (base) => ({ ...base, getBlob: async (...args) => { const work = during; during = null; await work?.(); return base.getBlob!(...args); } }), { role: "read" });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(b.root, "Plan.md"), mine);
      const editor = b.restart({ role: "edit" });
      await editor.run();
      await writeFile(join(a.root, "Plan.md"), `${page}v1\n`);
      await a.sync.run();
      await editor.run();
      const [copy] = await copies(b.root);
      await writeFile(join(a.root, "Plan.md"), `${page}v2\n`);
      await a.sync.run();
      during = () => writeFile(join(b.root, copy!), "my notes on it\n");
      await editor.run();
      expect(during).toBeNull();
      expect(await readFile(join(b.root, copy!), "utf8")).toBe("my notes on it\n");
      await editor.run();
      expect(await serverFiles()).toEqual(["Plan.md"]);
    });

    it("Upload after both changed the same line gives everyone the other version as a conflict copy", async () => {
      const { a, b, editor, answer } = await keepsMine();
      await writeFile(join(a.root, "Plan.md"), "their top\n\nmiddle\n\nend\n");
      await a.sync.run();
      await editor.run();
      await answer(true);
      for (let round = 0; round < 2; round += 1) { await editor.run(); await a.sync.run(); }
      for (const root of [a.root, b.root]) {
        const [copy, ...more] = await copies(root);
        expect(more).toEqual([]);
        expect(await readFile(join(root, copy!), "utf8")).toBe("their top\n\nmiddle\n\nend\n");
        expect(await readFile(join(root, "Plan.md"), "utf8")).toBe(mine);
      }
    });

    it("keeps the other person's change put off through a demotion and a second promotion", async () => {
      const { a, b, editor, answer } = await keepsMine();
      await answer(false);
      await writeFile(join(a.root, "Plan.md"), `${page}theirs\n`);
      await a.sync.run();
      await editor.run();
      const reader = b.restart({ role: "read" });
      for (let round = 0; round < 2; round += 1) await reader.run();
      await markReader(b.binding);
      const again = b.restart({ role: "edit" });
      expect((await again.run()).heldBack).toEqual([{ path: "Plan.md", action: "upload", ask: false }]);
      expect(await copies(b.root)).toHaveLength(1);
      await a.sync.run();
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe(`${page}theirs\n`);
      await answer(true);
      await again.run();
      await a.sync.run();
      expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe(`${mine}theirs\n`);
      expect(await isHeldBack(b.binding, "Plan.md")).toBe(false);
    });

    for (const what of ["deletes", "moves"]) {
      it(`nothing is sent when the other person ${what} a kept page they had changed`, async () => {
        const { a, b, editor, answer } = await keepsMine();
        await answer(false);
        await writeFile(join(a.root, "Plan.md"), `${page}theirs\n`);
        await a.sync.run();
        await editor.run();
        if (what === "moves") await rename(join(a.root, "Plan.md"), join(a.root, "Moved.md"));
        else await rm(join(a.root, "Plan.md"));
        await a.sync.run();
        const before = await serverFiles();
        for (let round = 0; round < 3; round += 1) await editor.run();
        expect(await serverFiles()).toEqual(before);
        expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(mine);
      });
    }

    it("doesn't ask about .obsidian files, which are never uploaded", async () => {
      const obsidian = async (root: string) => {
        await mkdir(join(root, ".obsidian"));
        for (const name of ["app.json", "appearance.json"]) await writeFile(join(root, ".obsidian", name), "{}");
      };
      const { b, editor, answer } = await promoted(async (root) => { await obsidian(root); await diary(root); });
      expect((await editor.run()).heldBack).toEqual([{ path: "Diary.md", action: "upload", ask: true }]);
      await answer(true);
      expect(await editor.run()).not.toHaveProperty("heldBack");
      expect(await serverFiles()).toEqual(["Diary.md", "Plan.md"]);
      expect(await readdir(join(b.root, ".obsidian"))).toEqual(["app.json", "appearance.json"]);
    });

    it("asks nothing when .obsidian files are all they have, not even to review many changes", async () => {
      const plugins = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`.obsidian/plugins/p${index}/data.json`, `${index}`]));
      const a = await device("A", { "Plan.md": "one\n" });
      const b = await device("B", { "Plan.md": "one\n", ...plugins }, undefined, { role: "read" });
      await a.sync.run();
      await b.sync.run();
      const out = await b.restart({ role: "edit" }).run();
      expect(out).not.toHaveProperty("heldBack");
      expect(out.pending).toBeUndefined();
      expect(await serverFiles()).toEqual(["Plan.md"]);
    });

    for (const what of ["deleted", "filled"]) {
      it(`a shared empty folder they ${what} as a reader stays for everyone`, async () => {
        const a = await device("A", { "Plan.md": "one\n" });
        const b = await device("B", { "Plan.md": "one\n" }, undefined, { role: "read" });
        await mkdir(join(a.root, "Ideas"));
        await a.sync.run();
        await b.sync.run();
        expect(await readdir(b.root)).toContain("Ideas");
        // No round as a reader sees it: the first one is an editor's.
        if (what === "deleted") await rm(join(b.root, "Ideas"), { recursive: true });
        else await writeFile(join(b.root, "Ideas", "Secret.md"), "SECRET\n");
        const commits = server!.commits(vaultId).length;
        const editor = b.restart({ role: "edit" });
        for (let round = 0; round < 3; round += 1) await editor.run();
        expect(server!.commits(vaultId)).toHaveLength(commits);
        await a.sync.run();
        expect(await readdir(a.root)).toContain("Ideas");
        expect(await readdir(b.root)).toContain("Ideas");
      });
    }

    for (const [file, theirs] of [
      ["graph.json", '{"zoom":3}'],
      ["vault.json", '{"v":1,"name":"Theirs","renamedAt":"2026-12-01T00:00:00.000Z"}'],
    ] as const) {
      it(`takes the other person's .gumply/${file} over a held one, and keeps ours in conflicts`, async () => {
        const ours = file === "graph.json" ? '{"zoom":2}' : '{"v":1,"name":"Ours","renamedAt":"2026-12-05T00:00:00.000Z"}';
        const path = join(".gumply", file);
        const { a, b, editor, answer } = await promoted(async (root) => { await writeFile(join(root, path), ours); await diary(root); }, { "Plan.md": "one\n", [path]: '{"v":1,"name":"Old"}' });
        await answer(false);
        await writeFile(join(a.root, path), theirs);
        await a.sync.run();
        const commits = server!.commits(vaultId).length;
        for (let round = 0; round < 2; round += 1) await editor.run();
        expect(server!.commits(vaultId)).toHaveLength(commits);
        expect(await readFile(join(b.root, path), "utf8")).toBe(theirs);
        expect((await readdir(join(b.root, ".gumply"))).filter((name) => name.includes("conflict"))).toEqual(["conflicts"]);
        const kept = await readdir(join(b.root, ".gumply", "conflicts"));
        expect(await Promise.all(kept.map((name) => readFile(join(b.root, ".gumply", "conflicts", name), "utf8")))).toEqual([ours]);
      });
    }

    it("a kept rename renamed again asks again", async () => {
      const { b, editor, answer } = await promoted((root) => rename(join(root, "Plan.md"), join(root, "Mine.md")));
      await answer(false);
      await rename(join(b.root, "Mine.md"), join(b.root, "Mine 2.md"));
      expect((await editor.run()).heldBack).toEqual([{ path: "Mine 2.md", action: "move", ask: true }]);
      expect(await serverFiles()).toEqual(["Plan.md"]);
    });

    it("many kept pages that others changed don't open the review in every round", async () => {
      const files = manyPages(12);
      const { a, b, editor, answer } = await promoted(async (root) => { for (const path of Object.keys(files)) await writeFile(join(root, path), `mine ${path}\n`); }, files);
      await answer(false);
      for (const path of Object.keys(files)) await writeFile(join(a.root, path), `theirs ${path}\n`);
      await a.sync.run();
      await a.sync.continuePending();
      await writeFile(join(a.root, "Other.md"), "other\n");
      await a.sync.run();
      for (let round = 0; round < 3; round += 1) expect((await editor.run()).pending).toBeUndefined();
      expect(await readFile(join(b.root, "Other.md"), "utf8")).toBe("other\n");
      // The brake's usual question after Upload: each page counts once.
      await answer(true);
      expect((await editor.run()).pending).toMatchObject({ items: { length: 12 } });
    });
  });

  it("many held files ask once, not through the many-changes review; after Upload the review applies (#v6nns3e8)", { timeout: 60_000 }, async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const b = await device("B", { "Plan.md": "one\n" }, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    for (const [path, text] of Object.entries(manyPages(30))) await writeFile(join(b.root, path), text);
    // A reader sends nothing, so there is nothing to review.
    const reading = await b.sync.run();
    expect(reading.pending).toBeUndefined();
    expect(reading.notSynced).toHaveLength(30);
    const editor = b.restart({ role: "edit" });
    const first = await editor.run();
    expect(first.pending).toBeUndefined();
    expect(first.heldBack).toHaveLength(30);
    await answerHeldBack(b.binding, { upload: true, files: first.heldBack!.map((file) => file.path) });
    expect((await editor.run()).pending).toBeDefined();
  });

  it("a reader's own empty folder isn't removed by the next round", async () => {
    const b = await device("B", { "Plan.md": "one\n" }, undefined, { role: "read" });
    await mkdir(join(b.root, "Ideas"));
    for (let round = 0; round < 3; round += 1) await b.sync.run();
    expect(await readdir(b.root)).toContain("Ideas");
  });

  it("H2-9 the round outcome carries paths, never key or wrapping bytes", async () => {
    const b = await device("B", { "Plan.md": "one\n" }, undefined, { role: "read" });
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "local\n");
    const out = await b.sync.run();
    const serialised = JSON.stringify(out);
    expect(out.notSynced).toContain("Plan.md");
    expect(serialised).not.toContain(Buffer.from(vaultKey).toString("base64"));
    expect(serialised).not.toMatch(/privateKey|wrapping|pkcs8/i);
  });
});

describe("a rename on one device and a change on the other (#be38en24)", { timeout: 60_000 }, () => {
  const page = "top\n\nmiddle\n\nend\n";
  const theirs = "top\n\nmiddle\n\nend ADA\n";
  const mine = "BOB top\n\nmiddle\n\nend\n";
  const merged = "BOB top\n\nmiddle\n\nend ADA\n";
  const pages = async (root: string) => {
    const names = (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".md") && !name.startsWith("."));
    return Object.fromEntries(await Promise.all(names.sort().map(async (name) => [name, await readFile(join(root, name), "utf8")] as const)));
  };
  type Step = (root: string) => Promise<unknown>;
  const write = (name: string, text: string): Step => async (root) => { await mkdir(join(root, name, ".."), { recursive: true }); await writeFile(join(root, name), text); };
  const move = (from: string, to: string): Step => async (root) => { await mkdir(join(root, to, ".."), { recursive: true }); await rename(join(root, from), join(root, to)); };
  /** Both sides change the same vault between two rounds; A's round is first. Both end up with the same pages. */
  const meet = async (onA: Step[], onB: Step[], files: Record<string, string> = { "Plan.md": page }) => {
    const a = await device("A", files);
    const b = await device("B", files);
    await a.sync.run();
    await b.sync.run();
    for (const step of onA) await step(a.root);
    for (const step of onB) await step(b.root);
    await a.sync.run();
    for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
    const result = await pages(a.root);
    expect(await pages(b.root)).toEqual(result);
    return { a, b, result };
  };

  it("B renames, A edits: one page with both", async () => {
    const { a, b, result } = await meet([write("Plan.md", theirs)], [move("Plan.md", "Mine.md")]);
    expect(result).toEqual({ "Mine.md": theirs });
    // A later edit builds on A's text instead of replacing it.
    await writeFile(join(b.root, "Mine.md"), merged);
    await b.sync.run();
    await a.sync.run();
    expect(await pages(a.root)).toEqual({ "Mine.md": merged });
  });

  it("B moves to another folder, A edits", async () => {
    expect((await meet([write("Plan.md", theirs)], [move("Plan.md", "Work/Plan.md")])).result).toEqual({ "Work/Plan.md": theirs });
  });

  it("A edits and renames at once, which looks like a delete and a new page; B renames", async () => {
    expect((await meet([write("Plan.md", theirs), move("Plan.md", "Theirs.md")], [move("Plan.md", "Mine.md")])).result).toEqual({ "Theirs.md": theirs });
  });

  it("A renames, then edits; B renames", async () => {
    const files = { "Plan.md": page };
    const a = await device("A", files);
    const b = await device("B", files);
    await a.sync.run();
    await b.sync.run();
    await move("Plan.md", "Theirs.md")(a.root);
    await a.sync.run();
    await writeFile(join(a.root, "Theirs.md"), theirs);
    await a.sync.run();
    await move("Plan.md", "Mine.md")(b.root);
    for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await pages(b.root)).toEqual({ "Theirs.md": theirs });
    expect(await pages(a.root)).toEqual({ "Theirs.md": theirs });
  });

  for (const [what, bob, expected] of [
    ["edits another paragraph", mine, { "Moved.md": merged }],
    ["edits nothing", page, { "Moved.md": theirs }],
  ] as const) {
    it(`A edits and later moves, B ${what}`, async () => {
      const a = await device("A", { "Plan.md": page });
      const b = await device("B", { "Plan.md": page });
      await a.sync.run();
      await b.sync.run();
      await writeFile(join(a.root, "Plan.md"), theirs);
      await a.sync.run();
      await move("Plan.md", "Moved.md")(a.root);
      await a.sync.run();
      await writeFile(join(b.root, "Plan.md"), bob);
      for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
      expect(await pages(b.root)).toEqual(expected);
      expect(await pages(a.root)).toEqual(expected);
    });
  }

  it("A moves, B edits", async () => {
    expect((await meet([move("Plan.md", "Moved.md")], [write("Plan.md", mine)])).result).toEqual({ "Moved.md": mine });
  });

  const COPY = "(Gumply sync conflict 2026-12-08 043005 B).md";
  for (const [what, onA, onB, files, expected] of [
    ["A renames a page to the name of B's new page", [move("Plan.md", "Notes.md")], [write("Notes.md", "B's notes\n")], { "Plan.md": page }, { "Notes.md": page, [`Notes ${COPY}`]: "B's notes\n" }],
    ["both rename different pages to one name", [move("X.md", "N.md")], [move("Y.md", "N.md")], { "X.md": "x\n", "Y.md": "y\n" }, { "N.md": "x\n", [`N ${COPY}`]: "y\n" }],
    ["A makes a new page at the name B renamed a page to", [write("N.md", "A new\n")], [move("Y.md", "N.md")], { "Y.md": "y\n" }, { "N.md": "A new\n", [`N ${COPY}`]: "y\n" }],
  ] as Array<[string, Step[], Step[], Record<string, string>, Record<string, string>]>) {
    it(`keeps both pages when ${what}`, async () => {
      expect((await meet(onA, onB, files)).result).toEqual(expected);
    });
  }

  /** A changes step by step with a round after each, B meanwhile; then both sync. `broken` makes B's first round fail. */
  const later = async (onA: Step[], onB: Step[], files: Record<string, string> = { "Plan.md": page }, broken?: (b: Device) => void) => {
    const fail = { blobs: false };
    const a = await device("A", files);
    const b = await device("B", files, (base) => ({ ...base, getBlob: async (...args) => { if (fail.blobs) throw new Error("fetch failed"); return base.getBlob!(...args); } }));
    await a.sync.run();
    await b.sync.run();
    for (const step of onA) { await step(a.root); await a.sync.run(); }
    for (const step of onB) await step(b.root);
    if (broken) {
      broken(b);
      fail.blobs = true;
      await expect(b.sync.run()).rejects.toThrow();
      fail.blobs = false;
    }
    for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
    const result = await pages(a.root);
    expect(await pages(b.root)).toEqual(result);
    return result;
  };

  it("A edits a page and moves it to the name of B's new page: nobody's text is lost", async () => {
    expect(await later([write("Plan.md", theirs), move("Plan.md", "Notes.md")], [write("Notes.md", "B's notes\n")])).toEqual({ "Notes.md": theirs, [`Notes ${COPY}`]: "B's notes\n" });
  });

  it("A moves a page away and makes a new one at its old name, B edits the old one", async () => {
    expect(await later([move("Plan.md", "Old.md"), write("Plan.md", "new\n")], [write("Plan.md", mine)])).toEqual({ "Old.md": mine, "Plan.md": "new\n" });
  });

  it("A deletes a page and makes a new one at its name, B edits the old one", async () => {
    expect(await later([(root) => rm(join(root, "Plan.md")), write("Plan.md", "new\n")], [write("Plan.md", mine)])).toEqual({ "Plan.md": "new\n", [`Plan ${COPY}`]: mine });
  });

  for (const [first, second] of [["X.md", "Y.md"], ["Y.md", "X.md"]] as const) {
    it(`A swaps two names over three rounds, starting with ${first}`, async () => {
      const result = await later([move(first, "T.md"), move(second, first), move("T.md", second)], [], { "X.md": "x\n", "Y.md": "y\n" });
      expect(result).toEqual({ "X.md": "y\n", "Y.md": "x\n" });
    });
  }

  it("a round cut off right after the rename still knows the page", async () => {
    expect(await later([write("Plan.md", theirs), move("Plan.md", "Moved.md")], [write("Plan.md", mine)], undefined, () => undefined)).toEqual({ "Moved.md": merged });
  });

  it("a rename that fails is tried again", async () => {
    expect(await later([write("Plan.md", theirs), move("Plan.md", "Moved.md")], [write("Plan.md", mine)], undefined, (b) => { vi.spyOn(b.store, "syncMove").mockRejectedValueOnce(new Error("EBUSY")); })).toEqual({ "Moved.md": merged });
  });

  it("B renames, its upload fails, then B edits; A edits too", async () => {
    let offline = false;
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page }, (base) => ({ ...base, postCommit: async (...args) => { if (offline) throw new Error("fetch failed"); return base.postCommit(...args); } }));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), theirs);
    await a.sync.run();
    await move("Plan.md", "Mine.md")(b.root);
    offline = true;
    await expect(b.sync.run()).rejects.toThrow("fetch failed");
    offline = false;
    // A's text is in the renamed file already.
    expect(await pages(b.root)).toEqual({ "Mine.md": theirs });
    await writeFile(join(b.root, "Mine.md"), merged);
    for (let round = 0; round < 2; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await pages(a.root)).toEqual({ "Mine.md": merged });
    expect(await pages(b.root)).toEqual({ "Mine.md": merged });
  });

  it("undoing A's change right after the rename was sent is an edit, not old text", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page });
    await a.sync.run();
    await b.sync.run();
    await move("Plan.md", "Mine.md")(b.root);
    await writeFile(join(a.root, "Plan.md"), theirs);
    await a.sync.run();
    await b.sync.run();
    expect(await pages(b.root)).toEqual({ "Mine.md": theirs });
    await writeFile(join(b.root, "Mine.md"), page);
    for (let round = 0; round < 2; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await pages(b.root)).toEqual({ "Mine.md": page });
    expect(await pages(a.root)).toEqual({ "Mine.md": page });
  });

  it("a page that leaves its name to a new one is renamed once, straight to its new name", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page });
    await a.sync.run();
    await b.sync.run();
    for (const step of [move("Plan.md", "Old.md"), write("Plan.md", "new\n")]) { await step(a.root); await a.sync.run(); }
    const moves = vi.spyOn(b.store, "syncMove");
    await b.sync.run();
    expect(moves.mock.calls).toEqual([["Plan.md", "Old.md", "rename"]]);
    expect(await pages(b.root)).toEqual({ "Old.md": page, "Plan.md": "new\n" });
  });

  it("A takes a page out of Trash and edits it: it comes back with its new text", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page });
    await a.sync.run();
    await b.sync.run();
    await move("Plan.md", ".trash/t1/Plan.md")(a.root);
    await a.sync.run();
    await b.sync.run();
    expect(await pages(b.root)).toEqual({});
    for (const step of [move(".trash/t1/Plan.md", "Plan.md"), write("Plan.md", theirs)]) { await step(a.root); await a.sync.run(); }
    for (let round = 0; round < 2; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await pages(b.root)).toEqual({ "Plan.md": theirs });
    expect(await pages(a.root)).toEqual({ "Plan.md": theirs });
  });

  it("a kept edit stays where it is when A moves the page, and isn't asked about again", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page }, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), mine);
    const editor = b.restart({ role: "edit" });
    await editor.run();
    await answerHeldBack(b.binding, { upload: false, files: ["Plan.md"] });
    await move("Plan.md", "Moved.md")(a.root);
    await a.sync.run();
    for (let round = 0; round < 2; round += 1) expect((await editor.run()).heldBack).toEqual([{ path: "Plan.md", action: "upload", ask: false }]);
    expect(await pages(b.root)).toEqual({ "Plan.md": mine });
    await answerHeldBack(b.binding, { upload: true, files: ["Plan.md"] });
    for (let round = 0; round < 2; round += 1) { await editor.run(); await a.sync.run(); }
    expect(await pages(b.root)).toEqual({ "Moved.md": mine });
    expect(await pages(a.root)).toEqual({ "Moved.md": mine });
  });

  for (const live of [false, true]) {
    it(`a file made at the new name after the scan stays, and the page takes a copy name${live ? " (a live page)" : ""}`, async () => {
      const a = await device("A", { "Plan.md": page });
      const b = await device("B", { "Plan.md": page });
      await a.sync.run();
      await b.sync.run();
      await move("Plan.md", "Moved.md")(a.root);
      await a.sync.run();
      await writeFile(join(a.root, "Moved.md"), theirs);
      await a.sync.run();
      await writeFile(join(b.root, "Plan.md"), mine);
      const sessions: string[] = [];
      const round = b.restart({ excludePaths: () => sessions });
      const original = b.store.syncMove.bind(b.store);
      vi.spyOn(b.store, "syncMove").mockImplementationOnce(async (from, to, event) => {
        await writeFile(join(b.root, "Moved.md"), "made here\n");
        if (live) sessions.push("Moved.md");
        return original(from, to, event);
      });
      await round.run();
      expect(await pages(b.root)).toEqual({ "Moved.md": "made here\n", [`Moved ${COPY}`]: merged });
      for (let at = 0; at < 2; at += 1) { await b.restart().run(); await a.sync.run(); }
      // The rename to the copy name goes out, and the file at the name stays B's own.
      expect((await pages(a.root))[`Moved ${COPY}`]).toBe(merged);
      expect((await pages(b.root))["Moved.md"]).toBe("made here\n");
      expect(await pages(b.root)).toEqual(await pages(a.root));
    });
  }

  it("the old folder goes away when its only page was moved by A and edited by B", async () => {
    const a = await device("A", { "Work/Plan.md": page });
    const b = await device("B", { "Work/Plan.md": page });
    await a.sync.run();
    await b.sync.run();
    await move("Work/Plan.md", "Plan.md")(a.root);
    await a.sync.run();
    await writeFile(join(b.root, "Work/Plan.md"), mine);
    await b.sync.run();
    expect(await pages(b.root)).toEqual({ "Plan.md": mine });
    expect(await readdir(b.root)).not.toContain("Work");
  });

  it("the same new page on both sides in another case keeps both, and B's stays whole", async () => {
    const { result } = await meet([write("notes.md", "same\n")], [write("Notes.md", "same\n")], {});
    expect(result).toEqual({ "notes.md": "same\n", [`Notes ${COPY}`]: "same\n" });
  });

  it("A moves a page that B edited as a reader: it follows the name, and the edit is sent later", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page }, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), mine);
    await move("Plan.md", "Moved.md")(a.root);
    await a.sync.run();
    for (let round = 0; round < 2; round += 1) await b.sync.run();
    expect(await pages(b.root)).toEqual({ "Moved.md": mine });
    expect(await pages(a.root)).toEqual({ "Moved.md": page });
    const editor = b.restart({ role: "edit" });
    expect((await editor.run()).heldBack).toEqual([{ path: "Moved.md", action: "upload", ask: true }]);
    await answerHeldBack(b.binding, { upload: true, files: ["Moved.md"] });
    for (let round = 0; round < 2; round += 1) { await editor.run(); await a.sync.run(); }
    expect(await pages(b.root)).toEqual({ "Moved.md": mine });
    expect(await pages(a.root)).toEqual({ "Moved.md": mine });
  });

  it("A's renames of kept pages count as incoming changes once, not in every round", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`P${at}.md`, `page ${at}\n`]));
    const a = await device("A", files);
    const b = await device("B", files, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    const kept = Array.from({ length: 7 }, (_, at) => `P${at}.md`);
    for (const name of kept) await writeFile(join(b.root, name), `mine ${name}\n`);
    const editor = b.restart({ role: "edit" });
    await editor.run();
    await answerHeldBack(b.binding, { upload: false, files: kept });
    for (const name of kept) await move(name, `Moved-${name}`)(a.root);
    await a.sync.run();
    expect((await editor.run()).pending).toBeUndefined();
    for (let at = 10; at < 15; at += 1) await move(`P${at}.md`, `Moved-P${at}.md`)(a.root);
    await a.sync.run();
    expect((await editor.run()).pending).toBeUndefined();
    expect(Object.keys(await pages(b.root))).toContain("Moved-P10.md");
  });

  it("a reader's rename takes the other side's text, and a kept one is still not sent or asked about again", async () => {
    const a = await device("A", { "Plan.md": page });
    const b = await device("B", { "Plan.md": page }, undefined, { role: "read" });
    await a.sync.run();
    await b.sync.run();
    await move("Plan.md", "Mine.md")(b.root);
    await b.sync.run();
    const editor = b.restart({ role: "edit" });
    await editor.run();
    await answerHeldBack(b.binding, { upload: false, files: ["Mine.md"] });
    await writeFile(join(a.root, "Plan.md"), theirs);
    await a.sync.run();
    const commits = server!.commits(vaultId).length;
    for (let round = 0; round < 3; round += 1) {
      expect((await editor.run()).heldBack).toEqual([{ path: "Mine.md", action: "move", ask: false }]);
    }
    expect(server!.commits(vaultId)).toHaveLength(commits);
    expect(await pages(b.root)).toEqual({ "Mine.md": theirs });
    await answerHeldBack(b.binding, { upload: true, files: ["Mine.md"] });
    await editor.run();
    await a.sync.run();
    expect(await pages(a.root)).toEqual({ "Mine.md": theirs });
  });
});

describe("A1: people's names in History", () => {
  it("another person's version shows '<device> (<person>)'; an unknown author keeps the device", { timeout: 60_000 }, async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const b = await device("B", {}, undefined, { author: { account: "account-b", device: "device-b", deviceName: "B" } });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "two\n");
    await b.sync.run();

    const withPerson = a.restart({ personNameFor: (account: string) => account === "account-b" ? "b@example.test" : undefined });
    await withPerson.run();
    const named = await readHistory(historyDir(a.root, "Plan"));
    expect(named.entries.some((entry) => entry.client === "B (b@example.test)")).toBe(true);
    expect(named.entries.some((entry) => entry.client === "B")).toBe(false);

    await writeFile(join(b.root, "Plan.md"), "three\n");
    await b.sync.run();
    await a.restart({ personNameFor: (account: string) => account === "account-x" ? "x@example.test" : undefined }).run();
    const unknown = await readHistory(historyDir(a.root, "Plan"));
    expect(unknown.entries.some((entry) => entry.client === "B")).toBe(true);
  });

  it("keeps your own other device's name bare even when your email is known", { timeout: 60_000 }, async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const other = await device("A2", {});
    await a.sync.run();
    await other.sync.run();
    await writeFile(join(other.root, "Plan.md"), "two\n");
    await other.sync.run();
    await a.restart({ personNameFor: (account: string) => account === accountId ? "a@example.test" : undefined }).run();
    const { entries } = await readHistory(historyDir(a.root, "Plan"));
    expect(entries.some((entry) => entry.client === "A2")).toBe(true);
    expect(entries.some((entry) => entry.client === "A2 (a@example.test)")).toBe(false);
  });

  it("names the person on a came-back note", { timeout: 60_000 }, async () => {
    const a = await device("A", { "Plan.md": "base\n" });
    const b = await device("B", { "Plan.md": "base\n" }, undefined, { author: { account: "account-b", device: "device-b", deviceName: "B" } });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "edited on B\n");
    await rm(join(a.root, "Plan.md"));
    await a.sync.run();
    await b.sync.run();
    const out = await a.restart({ personNameFor: (account: string) => account === "account-b" ? "b@example.test" : undefined }).run();
    const note = out.notes.find((item) => item.kind === "came-back");
    expect(note?.device).toBe("B (b@example.test)");
  });
});

describe("a server file this version doesn't sync is left alone (#ygwdqiwm)", { timeout: 60_000 }, () => {
  const serverFiles = async () => Object.fromEntries([...(await fetchRemoteManifest({ remote: remote(), vaultId, vaultKey, keysByEpoch: new Map([[1, vaultKey]]) } as never)).manifest.files.values()].map((file) => [file.path, file.hash]));
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  /** What a newer version sends: a settings file this one doesn't know. */
  const newer = async (a: Device, change: (blob: { hash: string; size: number; blobId: string }) => Change, text?: string) => {
    const index = JSON.parse(await readFile(join(a.binding, "index.json"), "utf8")) as { head: { seq: number; frameHash: string } };
    const bytes = new TextEncoder().encode(text ?? "");
    await uploadRound({
      remote: a.remote, vaultId, epoch: 1, vaultKey, seq: index.head.seq + 1, prev: index.head.frameHash,
      author: { account: accountId, device: deviceId, deviceName: "Newer" },
      intent: { kind: "edit" }, changes: [change({ hash: sha(bytes), size: bytes.length, blobId: await computeBlobId(vaultKey, vaultId, bytes) })],
      existingPaths: new Map(), outboxFile: join(dir, "newer-outbox.json"), readBlob: async () => bytes,
    });
    await a.sync.run();
  };
  const put = (path: string, base: string | null = null) => (blob: { hash: string; size: number; blobId: string }): Change => ({ op: "put", fileId: "future-1", path, kind: "settings", ...blob, epoch: 1, base });
  const FUTURE = ".gumply/future.json";

  it("isn't deleted or written here, however many rounds run", async () => {
    const a = await device("A", { "Plan.md": "plan\n" });
    const b = await device("B", { "Plan.md": "plan\n" });
    await a.sync.run();
    await b.sync.run();
    await newer(a, put(FUTURE), "{\"v\":1}\n");
    const before = await serverFiles();
    expect(Object.keys(before)).toContain(FUTURE);
    for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await serverFiles()).toEqual(before);
    await expect(readFile(join(b.root, FUTURE))).rejects.toMatchObject({ code: "ENOENT" });
    // Its own edits still go out, and leave that file where it is.
    await writeFile(join(b.root, "Plan.md"), "plan B\n");
    await b.sync.run();
    expect(Object.keys(await serverFiles()).sort()).toEqual([FUTURE, "Plan.md"]);
  });

  it("isn't copied or deleted when the newer version changes it", async () => {
    const a = await device("A", { "Plan.md": "plan\n" });
    const b = await device("B", { "Plan.md": "plan\n" });
    await a.sync.run();
    await b.sync.run();
    await newer(a, put(FUTURE), "{\"v\":1}\n");
    await b.sync.run();
    const first = (await serverFiles())[FUTURE]!;
    await newer(a, put(FUTURE, first), "{\"v\":2}\n");
    for (let round = 0; round < 3; round += 1) { await b.sync.run(); await a.sync.run(); }
    const files = await serverFiles();
    expect(Object.keys(files).sort()).toEqual([FUTURE, "Plan.md"]);
    expect(files[FUTURE]).toBe(sha(new TextEncoder().encode("{\"v\":2}\n")));
    expect((await readdir(b.root, { recursive: true })).filter((name) => !name.startsWith(".gumply/") || name.endsWith(".json")).filter((name) => /conflict|future/.test(name))).toEqual([]);
  });

  for (const text of ["{}\n", ""]) {
    it(`isn't taken for a new page here with the same bytes (${JSON.stringify(text)})`, async () => {
      const a = await device("A", { "Plan.md": "plan\n" });
      const b = await device("B", { "Plan.md": "plan\n" });
      await a.sync.run();
      await b.sync.run();
      await newer(a, put(FUTURE), text);
      await b.sync.run();
      await writeFile(join(b.root, "Copy.md"), text);
      for (let round = 0; round < 2; round += 1) { await b.sync.run(); await a.sync.run(); }
      const files = await serverFiles();
      expect(Object.keys(files).sort()).toEqual([FUTURE, "Copy.md", "Plan.md"]);
      expect(files[FUTURE]).toBe(sha(new TextEncoder().encode(text)));
      expect(await readFile(join(a.root, "Copy.md"), "utf8")).toBe(text);
    });
  }

  it("comes here once it moves to a path this version syncs", async () => {
    const a = await device("A", { "Plan.md": "plan\n" });
    const b = await device("B", { "Plan.md": "plan\n" });
    await a.sync.run();
    await b.sync.run();
    await newer(a, put(FUTURE), "{\"v\":1}\n");
    await b.sync.run();
    await newer(a, () => ({ op: "move", fileId: "future-1", path: ".gumply/graph.json" }));
    for (let round = 0; round < 2; round += 1) { await b.sync.run(); await a.sync.run(); }
    expect(await readFile(join(b.root, ".gumply/graph.json"), "utf8")).toBe("{\"v\":1}\n");
    expect(Object.keys(await serverFiles()).sort()).toEqual([".gumply/graph.json", "Plan.md"]);
  });
});

describe("the round's log (#952e56mm)", { timeout: 60_000 }, () => {
  /** An error as the file system gives it: its message holds the absolute path. */
  const fsError = (path: string) => Object.assign(new Error(`EIO: i/o error, open '${path}'`), { code: "EIO" });
  /** No line may carry a note's name or a path on this machine (docs/engineering.md §1.3). */
  const expectNoPaths = (logs: string[]) =>
    expect(logs.filter((line) => /Plan|Secret|\.md\b/.test(line) || line.replace(/vault:\.gumply\/[a-z-]+\.json/g, "").includes("/"))).toEqual([]);

  it("a download that fails is logged as the file's id and the error's code, never its message", async () => {
    let fail = false;
    const logs: string[] = [];
    const a = await device("A", { "Secret plan.md": "one\n" });
    const b = await device("B", {}, (base) => ({
      ...base,
      getBlob: async (...args: Parameters<NonNullable<Remote["getBlob"]>>) => {
        if (fail) throw fsError(join(dir, "B", "vault", "Secret plan.md"));
        return base.getBlob!(...args);
      },
    }), { log: (line: string) => logs.push(line) });
    await a.sync.run();
    fail = true;
    await expect(b.sync.run()).rejects.toThrow("EIO");
    expect(logs.some((line) => /^download_failed:[A-Za-z0-9_-]+:EIO$/.test(line))).toBe(true);
    expect(logs.filter((line) => line.includes("Secret") || line.includes(dir))).toEqual([]);
    expectNoPaths(logs);
  });

  it("a streamed download (a large file) that fails is logged the same way, never with its message", { timeout: 120_000 }, async () => {
    let fail = false;
    const logs: string[] = [];
    const a = await device("A", {});
    const b = await device("B", {}, (base) => ({
      ...base,
      getBlobStream: async (...args: Parameters<NonNullable<Remote["getBlobStream"]>>) => {
        if (fail) throw fsError(join(dir, "B", "vault", ".gumply", "tmp", "Secret big.bin.tmp"));
        return base.getBlobStream!(...args);
      },
    }), { log: (line: string) => logs.push(line) });
    // Past the size a download is streamed at (8 MB).
    await writeFile(join(a.root, "Secret big.bin"), Buffer.alloc(9 * 1024 * 1024, 7));
    await a.sync.run();
    fail = true;
    await expect(b.sync.run()).rejects.toThrow("EIO");
    expect(logs.some((line) => /^download_failed:[A-Za-z0-9_-]+:EIO$/.test(line))).toBe(true);
    expect(logs.filter((line) => line.includes("Secret") || line.includes(dir))).toEqual([]);
    expectNoPaths(logs);
  });

  it("each merge is counted by kind and outcome, so a conflict copy can be traced", async () => {
    const logs: string[] = [];
    const a = await device("A", { "Plan.md": "one\n\ntwo\n\nthree\n" });
    const b = await device("B", { "Plan.md": "one\n\ntwo\n\nthree\n" }, undefined, { log: (line: string) => logs.push(line) });
    await a.sync.run();
    await b.sync.run();
    // Different lines: merged.
    await writeFile(join(a.root, "Plan.md"), "one A\n\ntwo\n\nthree\n");
    await writeFile(join(b.root, "Plan.md"), "one\n\ntwo\n\nthree B\n");
    await a.sync.run();
    await b.sync.run();
    expect(logs).toContain("merge:page:ok:1");
    expect(logs.filter((line) => line.startsWith("merge:"))).toEqual(["merge:page:ok:1"]);
    await a.sync.run();
    // The same line: a copy.
    logs.length = 0;
    await writeFile(join(a.root, "Plan.md"), "one A again\n\ntwo\n\nthree B\n");
    await writeFile(join(b.root, "Plan.md"), "one B\n\ntwo\n\nthree B\n");
    await a.sync.run();
    const outcome = await b.sync.run();
    expect(outcome.conflictCopies).toHaveLength(1);
    expect(logs.filter((line) => line.startsWith("merge:"))).toEqual(["merge:page:clash:1"]);
    expectNoPaths(logs);
  });

  it("a merge without its base is logged, and so is the base that couldn't be fetched", async () => {
    let fail = false;
    const logs: string[] = [];
    const a = await device("A", { "Plan.md": "one\n\ntwo\n" });
    const b = await device("B", { "Plan.md": "one\n\ntwo\n" }, (base) => ({
      ...base,
      getBlob: async (...args: Parameters<NonNullable<Remote["getBlob"]>>) => {
        const [, blobId] = args;
        if (fail && blobId === baseBlob) throw fsError(join(dir, "B", "appdata", "base"));
        return base.getBlob!(...args);
      },
    }), { log: (line: string) => logs.push(line) });
    await a.sync.run();
    await b.sync.run();
    const rows = JSON.parse(await readFile(join(b.binding, "index.json"), "utf8")) as { rows: Array<{ path: string; blobId: string }> };
    const baseBlob = rows.rows.find((row) => row.path === "Plan.md")!.blobId;
    await rm(join(b.binding, "base"), { recursive: true, force: true });
    await writeFile(join(a.root, "Plan.md"), "one A\n\ntwo\n");
    await writeFile(join(b.root, "Plan.md"), "one\n\ntwo B\n");
    await a.sync.run();
    fail = true;
    await b.sync.run();
    expect(logs).toContain("base_fetch_failed:EIO:1");
    expect(logs).toContain("merge:page:no_base:1");
    expectNoPaths(logs);
  });
});
