import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeAtomicWriter, setAtomicWriter } from "../src/temp-files";
import { VaultStore } from "../src/vault-store";
import { scratchDir } from "../../../test-support/scratch-dir";

/**
 * #dqdr487c (after #gnfwib93): the store's other multi-file passes (a folder move's attachment
 * relinks, board cards and folder links, a heading rename's links, a tag rename) fsync each file
 * before its rename, as every write does, then each folder they wrote into once per pass, not once
 * per file. The operation answers only after those folders are synced; a folder that can't be is
 * reported (its pages named as not rewritten, or the operation fails where it has no such list).
 */
const dirs: string[] = [];
afterEach(async () => {
  setAtomicWriter(null);
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function vault(files: Record<string, string>) {
  const dir = await scratchDir("gumply-link-pass-folder-sync-");
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const store = new VaultStore(dir);
  await store.init();
  return { dir, store };
}

/** Node's steps, with the vault writes and folder syncs recorded in order (`.gumply/` aside) once `start` is called. */
function recordSteps(dir: string, failFolder?: string, failWrite?: number) {
  const events: string[] = [];
  let on = false;
  let writes = 0;
  const inVault = (path: string) => on && !path.slice(dir.length).startsWith("/.gumply");
  setAtomicWriter({
    async write(file, data, options) {
      // The `failWrite`th vault write fails (1-based).
      if (inVault(file) && ++writes === failWrite) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      await nodeAtomicWriter.write(file, data, options);
      if (inVault(file)) events.push(`write ${dirname(file).slice(dir.length) || "/"}`);
    },
    async syncFolder(folder) {
      const recorded = inVault(folder);
      await nodeAtomicWriter.syncFolder(folder);
      // A later turn: a sync not waited for shows up after what follows it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (folder === failFolder) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      if (recorded) events.push(`sync ${folder.slice(dir.length) || "/"}`);
    },
  });
  return {
    events,
    start: () => {
      on = true;
    },
  };
}

/** Each folder written was synced exactly once, after its last write, and all before the answer. */
function expectOneSyncPerFolder(events: string[], folders: string[]) {
  expect(events.at(-1)).toBe("answered");
  const written = [...new Set(events.filter((event) => event.startsWith("write ")).map((event) => event.slice(6)))];
  expect(written.toSorted()).toEqual(folders.toSorted());
  for (const folder of written) {
    expect(events.filter((event) => event === `sync ${folder}`), folder).toHaveLength(1);
    expect(events.indexOf(`sync ${folder}`)).toBeGreaterThan(events.lastIndexOf(`write ${folder}`));
  }
}

const board = (file: string) =>
  JSON.stringify({ nodes: [{ id: "n1", type: "file", file, x: 0, y: 0, width: 200, height: 60 }], edges: [] });

/** F's notes link an attachment relatively (relinked when F moves), B's boards hold a card of one, the root's and C's pages link into F. */
const movable = {
  "img.png": "png",
  "A/Keep.md": "Stays.\n",
  ...Object.fromEntries([0, 1, 2].map((i) => [`F/Note ${i}.md`, `![](../img.png) ${i}\n`])),
  ...Object.fromEntries([0, 1, 2].map((i) => [`B/Board ${i}.canvas`, board("F/Note 0.md")])),
  ...Object.fromEntries([0, 1, 2].map((i) => [`Root ${i}.md`, `See [[F/Note 0]] (${i}).\n`])),
  ...Object.fromEntries([0, 1, 2].map((i) => [`C/C ${i}.md`, `See [[F/Note 0]] (${i}).\n`])),
};

describe("the store's multi-file link passes sync each folder once (#dqdr487c)", { timeout: 60_000 }, () => {
  it("a folder move: its relinks, board cards and folder links sync each folder they wrote once", async () => {
    const { dir, store } = await vault(movable);
    const { events, start } = recordSteps(dir);
    start();
    const moved = await store.move("F", "A");
    events.push("answered");

    expect(moved.linksNotRewritten).toBeUndefined();
    expect(await readFile(join(dir, "A", "F", "Note 2.md"), "utf8")).toContain("](../../img.png)");
    expect(await readFile(join(dir, "B", "Board 2.canvas"), "utf8")).toContain("A/F/Note 0.md");
    expect(await readFile(join(dir, "C", "C 2.md"), "utf8")).toContain("[[A/F/Note 0]]");
    expectOneSyncPerFolder(events, ["/A/F", "/B", "/", "/C"]);
  });

  it("a folder move: a folder that can't be synced names its pages as not rewritten", async () => {
    const { dir, store } = await vault(movable);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { start } = recordSteps(dir, join(dir, "C"));
    start();
    const moved = await store.move("F", "A");

    expect(moved.linksNotRewritten).toEqual(["C/C 0", "C/C 1", "C/C 2"]);
    expect(warn.mock.calls.flat().join("\n")).toContain("fs_folder_sync:EIO:3");
  });

  it("a heading rename: the links to it sync each folder once", async () => {
    const { dir, store } = await vault({
      "H/Hub.md": "# Old\n\nText.\n",
      ...Object.fromEntries(["", "A/", "B/"].flatMap((folder) => [0, 1, 2].map((i) => [`${folder}Page ${i}.md`, `See [[Hub#Old]] (${i}).\n`]))),
    });
    const { events, start } = recordSteps(dir);
    start();
    const saved = await store.update("H/Hub", { content: "# New\n\nText.\n" });
    events.push("answered");

    expect(saved.rewrittenPages).toHaveLength(9);
    expect(await readFile(join(dir, "B", "Page 2.md"), "utf8")).toContain("[[Hub#New]]");
    // The save itself writes and syncs its own folder, as any save does.
    expectOneSyncPerFolder(events, ["/H", "/", "/A", "/B"]);
  });

  it("a heading rename: a folder that can't be synced names its pages as not rewritten", async () => {
    const { dir, store } = await vault({
      "H/Hub.md": "# Old\n\nText.\n",
      ...Object.fromEntries(["", "A/"].flatMap((folder) => [0, 1].map((i) => [`${folder}Page ${i}.md`, `See [[Hub#Old]] (${i}).\n`]))),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { start } = recordSteps(dir, join(dir, "A"));
    start();
    const saved = await store.update("H/Hub", { content: "# New\n\nText.\n" });

    expect(saved.linksNotRewritten).toEqual(["A/Page 0", "A/Page 1"]);
    expect(saved.rewrittenPages.toSorted()).toEqual(["Page 0", "Page 1"]);
    expect(warn.mock.calls.flat().join("\n")).toContain("fs_folder_sync:EIO:2");
  });

  const tagged = (folders: string[], count: number) => ({
    ...Object.fromEntries(folders.flatMap((folder) => Array.from({ length: count }, (_, i) => [`${folder}Page ${i}.md`, `Tagged #old (${i}).\n`]))),
    // A board's tag is its own kind of write.
    "B/Map.canvas": JSON.stringify({ nodes: [{ id: "n1", type: "text", text: "Tagged #old.", x: 0, y: 0, width: 200, height: 60 }], edges: [] }),
  });

  it("a tag rename syncs each folder it wrote once", async () => {
    const { dir, store } = await vault(tagged(["", "A/", "B/"], 3));
    const { events, start } = recordSteps(dir);
    start();
    const renamed = await store.renameTag("old", "new");
    events.push("answered");

    expect(renamed.renamed).toBe(10);
    expect(await readFile(join(dir, "B", "Page 2.md"), "utf8")).toContain("#new");
    expect(await readFile(join(dir, "B", "Map.canvas"), "utf8")).toContain("#new");
    expectOneSyncPerFolder(events, ["/", "/A", "/B"]);
  });

  it("a tag rename fails when a folder it wrote can't be synced (it has no list of pages not done); the gallery still moves", async () => {
    const { dir, store } = await vault(tagged(["", "A/"], 2));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { start } = recordSteps(dir, join(dir, "A"));
    const gallery = store.galleryVersion;
    start();

    await expect(store.renameTag("old", "new")).rejects.toThrow(/fs_folder_sync/);
    expect(warn.mock.calls.flat().join("\n")).toContain("fs_folder_sync:EIO:2");
    // The pages were rewritten (only their folder's sync failed): what the gallery shows changed.
    expect(store.galleryVersion).not.toBe(gallery);
  });

  it("a pass that stops on a failed write still syncs the folders it wrote before answering with that error", async () => {
    const { dir, store } = await vault(tagged(["", "A/"], 2));
    // Its 5th file of 5 fails; the 4 before it are written.
    const { events, start } = recordSteps(dir, undefined, 5);
    start();

    await expect(store.renameTag("old", "new")).rejects.toThrow("EIO: i/o error, write");
    events.push("answered");
    expect(events.filter((event) => event.startsWith("write "))).toHaveLength(4);
    const written = [...new Set(events.filter((event) => event.startsWith("write ")).map((event) => event.slice(6)))];
    expectOneSyncPerFolder(events, written);
  });
});
