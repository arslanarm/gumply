/** L-E3b: only another program's settled bytes are an outside write, on a real vault. */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultStore } from "../../../server/src/vault-store.js";
import { snapshotDifferingJoiner } from "../../src/sync/live-bind-snapshot.js";
import { createLiveOutside, type LiveOutside } from "../../src/sync/live-outside.js";

const text = (bytes: Uint8Array | null) => (bytes ? Buffer.from(bytes).toString("utf8") : null);

let root: string;
let store: VaultStore;
let file: string;
let id: string;
let delivered: string[];
let outside: LiveOutside;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gumply-live-outside-"));
  store = new VaultStore(root);
  await store.init();
  id = (await store.create({ title: "Note" })).id;
  await store.update(id, { content: "First line.\n" });
  file = join(root, "Note.md");
  delivered = [];
  outside = createLiveOutside({
    read: (path) => store.readWithOwnHash(path),
    deliver: async (_path, bytes) => { delivered.push(text(bytes)!); },
    settleMs: 40,
  });
  outside.open("Note.md");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const idle = () => new Promise((resolve) => setTimeout(resolve, 250));
const onDisk = () => readFile(file, "utf8");

describe("L-E3b: what counts as an outside write of a live page", () => {
  it("Gumply's own autosave doesn't, and becomes the base", async () => {
    await store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    await idle();
    expect(delivered).toEqual([]);
    expect(text(outside.base("Note.md"))).toBe(await onDisk());
  });

  it("an event in the middle of Gumply's own write doesn't either", async () => {
    const saving = store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    await saving;
    outside.changed("Note.md");
    await idle();
    expect(delivered).toEqual([]);
  });

  it("an outside write right after an autosave does, with the autosaved bytes as its base", async () => {
    await store.update(id, { content: "First line. typed\n" });
    const saved = await onDisk();
    outside.changed("Note.md");
    await idle();
    let base: string | null = null;
    const seen: string[] = [];
    outside = createLiveOutside({
      read: (path) => store.readWithOwnHash(path),
      deliver: async (path, bytes) => { base = text(outside.base(path)); seen.push(text(bytes)!); },
      settleMs: 40,
    });
    outside.open("Note.md");
    await idle();
    await writeFile(file, `${saved}Outside.\n`);
    outside.changed("Note.md");
    await idle();
    expect(seen).toEqual([`${saved}Outside.\n`]);
    expect(base).toBe(saved);
  });

  it("our own bytes with one character changed do", async () => {
    await store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    await idle();
    const changed = (await onDisk()).replace("typed", "typeD");
    await writeFile(file, changed);
    outside.changed("Note.md");
    await idle();
    expect(delivered).toEqual([changed]);
  });

  it("a file caught half-written is delivered once, whole", async () => {
    const whole = `${await onDisk()}Outside.\n`;
    // Written in steps that together take longer than one settle wait.
    for (const part of ["", whole.slice(0, 20), whole.slice(0, 40), whole.slice(0, 60), whole]) {
      await writeFile(file, part);
      outside.changed("Note.md");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await idle();
    expect(delivered).toEqual([whole]);
  });

  it("two different outside writes are both delivered, and putting our old bytes back is one too", async () => {
    const ours = await onDisk();
    for (const next of [`${ours}One.\n`, `${ours}One.\nTwo.\n`, ours]) {
      await writeFile(file, next);
      outside.changed("Note.md");
      outside.changed("Note.md");
      await idle();
    }
    expect(delivered).toEqual([`${ours}One.\n`, `${ours}One.\nTwo.\n`, ours]);
  });

  it("the store's watcher reports its own writes and outside ones alike", async () => {
    const seen: string[] = [];
    store.startWatching();
    const off = store.onFileActivity((path) => seen.push(path));
    try {
      await idle();
      await store.update(id, { content: "Ours.\n" });
      await idle();
      expect(seen).toContain(file);
      seen.length = 0;
      await writeFile(file, `${await onDisk()}Outside.\n`);
      await idle();
      expect(seen).toContain(file);
    } finally {
      off();
      store.stopWatching();
    }
  });

  it("a save from the version of the outside bytes goes through; from before them, or once they've changed, it doesn't", async () => {
    const before = store.get(id).updated;
    const mapped = `${await onDisk()}Outside.\n`;
    await writeFile(file, mapped);
    const version = await store.versionOfBytes("Note.md", store.contentHash(Buffer.from(mapped)));
    expect(version).not.toBeNull();
    await expect(store.update(id, { content: "typed\n", expectedUpdated: before })).rejects.toThrow("changed on disk");

    await writeFile(file, `${mapped}Later.\n`);
    expect(await store.versionOfBytes("Note.md", store.contentHash(Buffer.from(mapped)))).toBeNull();
    await expect(store.update(id, { content: "typed\n", expectedUpdated: version! })).rejects.toThrow("changed on disk");

    const latest = await store.readWithOwnHash("Note.md");
    const now = await store.versionOfBytes("Note.md", latest!.hash);
    await expect(store.update(id, { content: "First line.\n\nOutside, typed.\n", expectedUpdated: now! })).resolves.toBeTruthy();
  });

  it("after a copy, a save from the copied bytes' version goes through, unless the file changed again", async () => {
    const copy = async (bytes: string) => {
      await writeFile(file, bytes);
      const copied: string[] = [];
      await snapshotDifferingJoiner({
        bindingDir: root, root, path: "Note.md", fileId: "f", deviceName: "Laptop",
        loadIndexFile: async () => null,
        readBytes: async (path) => new Uint8Array(await readFile(path)),
        listTaken: (folder) => readdir(join(root, folder)),
        writeHistory: (data) => store.syncWrite({ path: "Note.md", bytes: data, kind: "page", history: "sync-before", client: "Laptop" }),
        writeCopy: async (path, data) => { await store.syncWriteConflictCopy(path, data); copied.push(store.contentHash(data)); },
      });
      return copied[0]!;
    };
    const ours = await onDisk();

    const first = await copy(`${ours}Outside.\n`);
    const version = await store.versionOfBytes("Note.md", first);
    expect(version).not.toBeNull();
    await writeFile(file, `${ours}Later.\n`);
    expect(await store.versionOfBytes("Note.md", first)).toBeNull();
    await expect(store.update(id, { content: "typed\n", expectedUpdated: version! })).rejects.toThrow("changed on disk");
    expect(await onDisk()).toBe(`${ours}Later.\n`);

    const second = await copy(`${ours}Later.\n`);
    await store.update(id, { content: "typed\n", expectedUpdated: (await store.versionOfBytes("Note.md", second))! });
    expect(await onDisk()).toContain("typed");
    const copies = (await readdir(root)).filter((name) => name.includes("sync conflict"));
    const kept = await Promise.all(copies.map((name) => readFile(join(root, name), "utf8")));
    expect(kept.sort()).toEqual([`${ours}Later.\n`, `${ours}Outside.\n`]);
  });
});
