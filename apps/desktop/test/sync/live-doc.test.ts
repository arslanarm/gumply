import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LiveDocStore, LIVE_DOC_MAX_AGE_MS } from "@gumply/sync-engine/live/live-doc";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-livedoc-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const STATE = new Uint8Array([1, 2, 3, 4]);

describe("L-W2 crash-safe .ydoc", () => {
  it("writes atomically with the session id and loads it back", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-1" });
    await store.write(STATE, "session-a");
    const loaded = await store.load();
    expect(loaded?.sessionId).toBe("session-a");
    expect(Array.from(loaded?.state ?? [])).toEqual(Array.from(STATE));
    expect(await readdir(dir)).toEqual(["page-1.ydoc"]); // no temp file left behind
  });

  it("keeps the previous state loadable when a write fails before the rename (L-W2-2)", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-2" });
    await store.write(STATE, "s1");
    const crashing = new LiveDocStore({
      dir,
      pageKey: "page-2",
      beforeRename: async () => {
        throw new Error("killed between write and rename");
      },
    });
    await expect(crashing.write(new Uint8Array([9, 9, 9]), "s2")).rejects.toThrow(/killed/);
    const loaded = await store.load();
    expect(loaded?.sessionId).toBe("s1");
    expect(Array.from(loaded?.state ?? [])).toEqual(Array.from(STATE));
    expect((await readdir(dir)).filter((name) => name.startsWith("page-2.ydoc."))).toEqual([]);
  });

  it("discards a .ydoc older than 24 h (L-W2-3)", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-3" });
    await store.write(STATE, "s1");
    const old = new Date(Date.now() - LIVE_DOC_MAX_AGE_MS - 60_000);
    await utimes(store.path, old, old);
    expect(await store.load()).toBeNull();
    expect((await readdir(dir)).includes("page-3.ydoc")).toBe(false);
  });

  it("deletes on session end and a write in flight cannot recreate the file (Should 3)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const startedWrite = new Promise<void>((resolve) => { entered = resolve; });
    const store = new LiveDocStore({
      dir,
      pageKey: "page-4",
      beforeRename: async () => { entered(); await gate; },
    });
    const write = store.write(STATE, "s1");
    await startedWrite;
    const deletion = store.delete();
    release();
    await Promise.all([write, deletion]);
    expect(await store.load()).toBeNull();
    await store.write(STATE, "s2");
    expect(await store.load()).toBeNull();
  });
});
