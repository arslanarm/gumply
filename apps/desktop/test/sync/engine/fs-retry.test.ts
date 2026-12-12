import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@gumply/sync-engine";
import { platform } from "@gumply/sync-engine/platform";
import { FS_RETRY_WAITS_MS, renameWithRetry, setFsRetryLog, setFsRetryWait, syncDirectory, withFsRetry } from "@gumply/sync-engine/fs-retry";
import { emptyIndex, loadIndex, saveIndex } from "@gumply/sync-engine/local-index";
import { loadBindings, saveBindings } from "@gumply/sync-engine/onboarding";
import { loadState, saveState, type SyncState } from "@gumply/sync-engine/loop";
import { loadOutbox, saveOutbox, type OutboxEntry } from "@gumply/sync-engine/outbox";
import { stat } from "node:fs/promises";

const locked = (code: string, syscall = "rename") => Object.assign(new Error(`${code}: operation not permitted, ${syscall}`), { code, syscall });

describe("a step on a file Windows holds for a moment is tried again (#4agaezh5)", () => {
  const logs: string[] = [];
  const waits: number[] = [];
  beforeEach(() => {
    logs.length = 0;
    waits.length = 0;
    setFsRetryLog((line) => logs.push(line));
    setFsRetryWait(async (ms) => { waits.push(ms); });
  });
  afterEach(() => {
    setFsRetryLog(null);
    setFsRetryWait(null);
    vi.restoreAllMocks();
  });

  it("EPERM twice, then it works: done, with one log line per retry", async () => {
    let calls = 0;
    const result = await withFsRetry("rename", async () => {
      calls += 1;
      if (calls <= 2) throw locked("EPERM");
      return "done";
    });
    expect(result).toBe("done");
    expect(calls).toBe(3);
    expect(logs).toEqual(["fs_retry:rename:EPERM:1", "fs_retry:rename:EPERM:2"]);
    expect(waits).toEqual([100, 200]);
  });

  it("EPERM on all 5 tries: the original error, after waits of 100–500 ms", async () => {
    const errors = Array.from({ length: 5 }, () => locked("EPERM"));
    let calls = 0;
    const failing = withFsRetry("unlink", async () => {
      throw errors[calls++];
    });
    await expect(failing).rejects.toBe(errors[4]);
    expect(calls).toBe(5);
    expect(waits).toEqual([...FS_RETRY_WAITS_MS]);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(100);
    expect(Math.max(...waits)).toBeLessThanOrEqual(500);
    expect(logs).toEqual(["fs_retry:unlink:EPERM:1", "fs_retry:unlink:EPERM:2", "fs_retry:unlink:EPERM:3", "fs_retry:unlink:EPERM:4"]);
  });

  it("EBUSY and EACCES are retried; anything else fails at once", async () => {
    for (const code of ["EBUSY", "EACCES"]) {
      let calls = 0;
      await withFsRetry("rename", async () => { if (calls++ === 0) throw locked(code); });
      expect(calls).toBe(2);
    }
    let calls = 0;
    const gone = locked("ENOENT");
    await expect(withFsRetry("rename", async () => { calls += 1; throw gone; })).rejects.toBe(gone);
    expect(calls).toBe(1);
    expect(logs).toEqual(["fs_retry:rename:EBUSY:1", "fs_retry:rename:EACCES:1"]);
  });

  it("renameWithRetry goes through the engine's file system", async () => {
    const real = platform().fs.rename;
    let calls = 0;
    const spy = vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      calls += 1;
      if (calls === 1) throw locked("EBUSY");
      return real(from, to);
    });
    const dir = await mkdtemp(join(tmpdir(), "gumply-fs-retry-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(join(dir, "a"), "x");
      await renameWithRetry(join(dir, "a"), join(dir, "b"));
      expect(await readFile(join(dir, "b"), "utf8")).toBe("x");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the sync index is saved although Windows held the file for a moment, and no temp file is left", async () => {
    const real = platform().fs.rename;
    let calls = 0;
    vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      calls += 1;
      if (calls <= 2) throw locked("EPERM");
      return real(from, to);
    });
    const dir = await mkdtemp(join(tmpdir(), "gumply-fs-retry-"));
    try {
      const file = join(dir, "index.json");
      await saveIndex(file, emptyIndex());
      expect(await loadIndex(file)).toEqual(emptyIndex());
      expect(await readdir(dir)).toEqual(["index.json"]);
      expect(logs).toEqual(["fs_retry:rename:EPERM:1", "fs_retry:rename:EPERM:2"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a folder's fsync where the system can't (Windows) (#4agaezh5)", () => {
  afterEach(() => {
    setFsRetryWait(null);
    vi.restoreAllMocks();
  });

  /** Opening a folder works, its fsync fails with `code`: what Windows does (EPERM). */
  const folderSyncFails = (code: string) => {
    const real = platform().fs.open;
    const synced: string[] = [];
    vi.spyOn(platform().fs, "open").mockImplementation((async (path: string, flags?: string, mode?: number) => {
      const handle = await real(path, flags as never, mode);
      if ((await stat(path)).isDirectory()) {
        synced.push(path);
        handle.sync = async () => { throw Object.assign(new Error(`${code}: operation not permitted, fsync`), { code, syscall: "fsync" }); };
      }
      return handle;
    }) as never);
    return synced;
  };

  it("vaults.json is written, and nothing is thrown, though the folder's fsync fails with EPERM", async () => {
    const synced = folderSyncFails("EPERM");
    const dir = await mkdtemp(join(tmpdir(), "gumply-dir-sync-"));
    try {
      const binding = { localFolder: join(dir, "vault"), vaultId: "v1", accountId: "a1", bindingId: "b1" };
      await saveBindings(dir, [binding]);
      expect((await loadBindings(dir)).bindings).toEqual([binding]);
      // The folder's fsync was tried (and refused), so this tests the Windows path.
      expect(synced).toEqual([dir]);
      expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("another fsync failure still throws; a rename that keeps failing still throws", async () => {
    folderSyncFails("EIO");
    const dir = await mkdtemp(join(tmpdir(), "gumply-dir-sync-"));
    try {
      await expect(syncDirectory(dir)).rejects.toMatchObject({ code: "EIO" });
      vi.restoreAllMocks();
      setFsRetryWait(async () => undefined);
      const refused = Object.assign(new Error("EPERM: rename"), { code: "EPERM", syscall: "rename" });
      vi.spyOn(platform().fs, "rename").mockRejectedValue(refused);
      await expect(saveBindings(dir, [])).rejects.toBe(refused);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a folder that can't be opened for its fsync (EISDIR) is no failure either", async () => {
    vi.spyOn(platform().fs, "open").mockRejectedValue(Object.assign(new Error("EISDIR"), { code: "EISDIR" }));
    await expect(syncDirectory(tmpdir())).resolves.toBeUndefined();
  });

  it("a folder that can't be opened for another reason (ENOENT, EIO) throws (#giyx72gk)", async () => {
    for (const code of ["ENOENT", "EIO"]) {
      vi.restoreAllMocks();
      const refused = Object.assign(new Error(`${code}: open`), { code, syscall: "open" });
      vi.spyOn(platform().fs, "open").mockRejectedValue(refused);
      await expect(syncDirectory(tmpdir())).rejects.toBe(refused);
    }
  });

  const state: SyncState = { v: 1, status: "running", commitsSinceSnapshot: 3, commitBytesSinceSnapshot: 42 };
  const entry: OutboxEntry = { seq: 7, epoch: 1, clientCommitId: "c".repeat(22), plaintext: "cA==", frame: "Zg==", blobIds: [] };

  it("each round's state.json goes through the retried rename and the forgiving folder fsync (#giyx72gk)", async () => {
    setFsRetryWait(async () => undefined);
    const real = platform().fs.rename;
    const renamed: string[] = [];
    vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      renamed.push(String(to));
      if (renamed.length === 1) throw locked("EPERM");
      return real(from, to);
    });
    const synced = folderSyncFails("EPERM");
    const dir = await mkdtemp(join(tmpdir(), "gumply-state-"));
    try {
      await saveState(dir, state);
      expect(await loadState(dir)).toEqual(state);
      expect(renamed).toEqual([join(dir, "state.json"), join(dir, "state.json")]);
      expect(synced).toEqual([dir]);
      expect(await readdir(dir)).toEqual(["state.json"]);
      vi.restoreAllMocks();
      folderSyncFails("EIO");
      await expect(saveState(dir, state)).rejects.toMatchObject({ code: "EIO" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the outbox goes through the retried rename and the folder fsync, which throws on anything unlisted (#giyx72gk)", async () => {
    setFsRetryWait(async () => undefined);
    const real = platform().fs.rename;
    let renames = 0;
    vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      renames += 1;
      if (renames === 1) throw locked("EBUSY");
      return real(from, to);
    });
    const synced = folderSyncFails("EPERM");
    const dir = await mkdtemp(join(tmpdir(), "gumply-outbox-"));
    try {
      const file = join(dir, "outbox", "pending.json");
      await saveOutbox(file, entry);
      expect(await loadOutbox(file)).toEqual(entry);
      expect(renames).toBe(2);
      expect(synced).toEqual([join(dir, "outbox")]);
      expect(await readdir(join(dir, "outbox"))).toEqual(["pending.json"]);
      vi.restoreAllMocks();
      folderSyncFails("EIO");
      await expect(saveOutbox(file, entry)).rejects.toMatchObject({ code: "EIO" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
