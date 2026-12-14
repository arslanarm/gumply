/** L-E3b: only another program's settled bytes are an outside write, on a real vault. */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultStore } from "../../../server/src/vault-store.js";
import { snapshotDifferingJoiner } from "@gumply/sync-engine/live/live-bind-snapshot";
import { createLiveOutside, type LiveOutside } from "@gumply/sync-engine/live/live-outside";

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

/** Waits for something that must happen, however slow the machine is. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
/** Time for something that must not happen. */
const idle = () => new Promise((resolve) => setTimeout(resolve, 250));
const onDisk = () => readFile(file, "utf8");

describe("L-E3b: what counts as an outside write of a live page", { timeout: 30_000 }, () => {
  it("Gumply's own autosave doesn't, and becomes the base", async () => {
    await store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    const saved = await onDisk();
    await until(() => expect(text(outside.base("Note.md"))).toBe(saved));
    await idle();
    expect(delivered).toEqual([]);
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
    let base: string | null = null;
    const seen: string[] = [];
    outside = createLiveOutside({
      read: (path) => store.readWithOwnHash(path),
      deliver: async (path, bytes) => { base = text(outside.base(path)); seen.push(text(bytes)!); },
      settleMs: 40,
    });
    outside.open("Note.md");
    await until(() => expect(text(outside.base("Note.md"))).toBe(saved));
    await writeFile(file, `${saved}Outside.\n`);
    outside.changed("Note.md");
    await until(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual([`${saved}Outside.\n`]);
    expect(base).toBe(saved);
  });

  it("our own bytes with one character changed do", async () => {
    await store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    const saved = await onDisk();
    await until(() => expect(text(outside.base("Note.md"))).toBe(saved));
    const changed = saved.replace("typed", "typeD");
    await writeFile(file, changed);
    outside.changed("Note.md");
    await until(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([changed]);
  });

  it("#kzkvfbg7: renamed with its file, a page's base goes with it, and writes are watched at the new name only", async () => {
    await store.update(id, { content: "First line. typed\n" });
    outside.changed("Note.md");
    const saved = await onDisk();
    await until(() => expect(text(outside.base("Note.md"))).toBe(saved));
    await store.update(id, { title: "Renamed" });
    outside.moved("Note.md", "Renamed.md");
    expect(outside.base("Note.md")).toBeNull();
    // The rename wrote the new title: Gumply's own bytes, so they are the base now, not the old ones.
    const renamed = await readFile(join(root, "Renamed.md"), "utf8");
    expect(renamed).not.toBe(saved);
    await until(() => expect(text(outside.base("Renamed.md"))).toBe(renamed));
    outside.changed("Note.md");
    await writeFile(join(root, "Renamed.md"), `${renamed}Outside.\n`);
    outside.changed("Renamed.md");
    await until(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([`${renamed}Outside.\n`]);
  });

  it("#kzkvfbg7: another program's bytes at the new name are never taken as the base", async () => {
    await store.update(id, { title: "Renamed" });
    const renamed = await readFile(join(root, "Renamed.md"), "utf8");
    await writeFile(join(root, "Renamed.md"), `${renamed}Outside.\n`);
    outside.moved("Note.md", "Renamed.md");
    outside.changed("Renamed.md");
    await until(() => expect(delivered).toEqual([`${renamed}Outside.\n`]));
  });

  it("a file caught half-written is delivered once, whole", async () => {
    const whole = `${await onDisk()}Outside.\n`;
    const parts: string[] = [];
    outside = createLiveOutside({
      // The other program gets one step further before every look at the file.
      read: async (path) => {
        const part = parts.shift();
        if (part !== undefined) await writeFile(file, part);
        return store.readWithOwnHash(path);
      },
      deliver: async (_path, bytes) => { delivered.push(text(bytes)!); },
      settleMs: 10,
      maxWaitMs: 20_000,
    });
    outside.open("Note.md");
    parts.push("", whole.slice(0, 20), whole.slice(0, 40), whole.slice(0, 60), whole);
    outside.changed("Note.md");
    await until(() => expect(delivered).not.toEqual([]));
    await idle();
    expect(delivered).toEqual([whole]);
  });

  it("two different outside writes are both delivered, and putting our old bytes back is one too", async () => {
    const ours = await onDisk();
    for (const next of [`${ours}One.\n`, `${ours}One.\nTwo.\n`, ours]) {
      await writeFile(file, next);
      outside.changed("Note.md");
      outside.changed("Note.md");
      await until(() => expect(delivered.at(-1)).toBe(next));
      // The second report of the same write must not deliver it again.
      await idle();
    }
    expect(delivered).toEqual([`${ours}One.\n`, `${ours}One.\nTwo.\n`, ours]);
  });

  it("a write that lands before the last one's version is looked up is delivered next, compared with that one", async () => {
    const ours = await onDisk();
    const before = store.get(id).updated;
    const [first, second] = [`${ours}One.\n`, `${ours}One.\nTwo.\n`];
    const seen: Array<{ text: string; base: string | null; version: boolean }> = [];
    outside = createLiveOutside({
      read: (path) => store.readWithOwnHash(path),
      deliver: async (path, bytes) => {
        if (seen.length === 0) {
          await writeFile(file, second);
          outside.changed(path);
        }
        const version = await store.versionOfBytes(path, store.contentHash(bytes));
        seen.push({ text: text(bytes)!, base: text(outside.base(path)), version: version !== null });
      },
      settleMs: 40,
    });
    outside.open("Note.md");
    await until(() => expect(text(outside.base("Note.md"))).toBe(ours));
    await writeFile(file, first);
    outside.changed("Note.md");
    await until(() => expect(seen).toHaveLength(2));
    // The first has no version, so the page isn't told of it, and a save from before is refused.
    expect(seen).toEqual([
      { text: first, base: ours, version: false },
      { text: second, base: first, version: true },
    ]);
    await expect(store.update(id, { content: "typed\n", expectedUpdated: before })).rejects.toThrow("changed on disk");
    expect(await onDisk()).toBe(second);
  });

  it("the store's watcher reports its own writes and outside ones alike", async () => {
    const seen: string[] = [];
    // A file of its own for the outside write: a late report of ours can't pass for it.
    const other = join(root, "Other.md");
    store.startWatching();
    const off = store.onFileActivity((path) => seen.push(path));
    try {
      await store.update(id, { content: "Ours.\n" });
      await until(() => expect(seen).toContain(file));
      expect(seen).not.toContain(other);
      await writeFile(other, "Outside.\n");
      await until(() => expect(seen).toContain(other));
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

describe("#uhmjfuj8: a failure is logged as a code, never the error's message", { timeout: 30_000 }, () => {
  it("live_outside_failed: an outside write that can be neither mapped nor copied", async () => {
    const logs: string[] = [];
    outside = createLiveOutside({
      read: (path) => store.readWithOwnHash(path),
      deliver: async () => { throw Object.assign(new Error("EIO: i/o error, open '/home/someone/Notes/Secret plan.md'"), { code: "EIO" }); },
      log: (code) => logs.push(code),
      settleMs: 40,
    });
    outside.open("Note.md");
    await idle();
    await writeFile(file, "First line.\nFrom another app.\n");
    outside.changed("Note.md");
    await until(() => expect(logs).toContain("live_outside_failed:EIO"));
    expect(logs.filter((line) => /Secret|someone|\/|\s/.test(line))).toEqual([]);
  });
});
