import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LiveDocStore, LIVE_DOC_MAX_AGE_MS } from "../../src/sync/live-doc.js";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-livedoc-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const STATE = new Uint8Array([1, 2, 3, 4]);

describe("L-W2 crash-safe .ydoc", () => {
  it("writes atomically and loads the state back", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-1" });
    await store.write(STATE);
    expect(Array.from((await store.load()) ?? [])).toEqual(Array.from(STATE));
    const files = await readdir(dir);
    expect(files).toEqual(["page-1.ydoc"]); // no temp file left behind
  });

  it("keeps the previous state loadable when a write fails before the rename (L-W2-2)", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-2" });
    await store.write(STATE);
    const crashing = new LiveDocStore({
      dir,
      pageKey: "page-2",
      beforeRename: async () => {
        throw new Error("killed between write and rename");
      },
    });
    await expect(crashing.write(new Uint8Array([9, 9, 9]))).rejects.toThrow(/killed/);
    expect(Array.from((await store.load()) ?? [])).toEqual(Array.from(STATE));
    // The interrupted temp file is removed.
    expect((await readdir(dir)).filter((name) => name.startsWith("page-2.ydoc."))).toEqual([]);
  });

  it("discards a .ydoc older than 24 h (L-W2-3)", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-3" });
    await store.write(STATE);
    const old = new Date(Date.now() - LIVE_DOC_MAX_AGE_MS - 60_000);
    await utimes(store.path, old, old);
    expect(await store.load()).toBeNull();
    expect((await readdir(dir)).includes("page-3.ydoc")).toBe(false);
    await writeFile(join(dir, "unused"), "");
  });

  it("deletes on session end", async () => {
    const store = new LiveDocStore({ dir, pageKey: "page-4" });
    await store.write(STATE);
    await store.delete();
    expect(await store.load()).toBeNull();
  });
});
