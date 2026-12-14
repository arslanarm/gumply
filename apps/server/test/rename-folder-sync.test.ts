import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeAtomicWriter, setAtomicWriter } from "../src/temp-files";
import { VaultStore } from "../src/vault-store";
import { scratchDir } from "../../../test-support/scratch-dir";

/**
 * #gnfwib93: a rename's link rewrite fsyncs each file before its rename, as every write does, then
 * each folder it wrote into once per batch, not once per file. A batch counts as done (the next
 * batch, the rename's answer) only after its folders are synced, and a folder that can't be is
 * reported: its pages are named as not rewritten.
 */
const dirs: string[] = [];
afterEach(async () => {
  setAtomicWriter(null);
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Hub, plus `perFolder` pages linking to it in each of the root, `A/` and `B/`, and a board in `A/`. */
async function vault(perFolder: number) {
  const dir = await scratchDir("gumply-rename-folder-sync-");
  dirs.push(dir);
  await writeFile(join(dir, "Hub.md"), "The hub.\n");
  for (const folder of ["", "A", "B"]) {
    if (folder) await mkdir(join(dir, folder));
    for (let i = 0; i < perFolder; i++) await writeFile(join(dir, folder, `${folder || "Root"} ${i}.md`), `See [[Hub]] (${i}).\n`);
  }
  // A board links to it too (a board's rewrite is its own kind of write).
  const board = { nodes: [{ id: "n1", type: "text", text: "See [[Hub]].", x: 0, y: 0, width: 200, height: 60 }], edges: [] };
  await writeFile(join(dir, "A", "Map.canvas"), JSON.stringify(board));
  const store = new VaultStore(dir);
  await store.init();
  return { dir, store };
}

/** Node's steps, with the rename rewrite's vault writes and folder syncs recorded in order (`.gumply/` aside). */
function recordSteps(dir: string, store: VaultStore, failFolder?: string) {
  const events: string[] = [];
  // Only the rewrite's batches (the rename's own first step writes and syncs one file as any save).
  const inRewrite = () => (store as unknown as { inRenameRewrite: number }).inRenameRewrite > 0;
  const inVault = (path: string) => inRewrite() && !path.slice(dir.length).startsWith("/.gumply");
  setAtomicWriter({
    async write(file, data, options) {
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
  return events;
}

/** The events split at each "batch done". */
function batches(events: string[]): string[][] {
  const out: string[][] = [[]];
  for (const event of events) {
    if (event === "batch done") out.push([]);
    else out.at(-1)!.push(event);
  }
  return out;
}

describe("a rename's rewrite syncs each folder once per batch (#gnfwib93)", { timeout: 60_000 }, () => {
  it("each folder written in a batch is synced once, after its writes and before the batch is done", async () => {
    const { dir, store } = await vault(12);
    const events = recordSteps(dir, store);
    let made = false;
    store.afterRenameBatch = async () => {
      events.push("batch done");
      // Pages made mid-rename: the rename's last pass (its late pages) rewrites them, in a batch of its own.
      if (made) return;
      made = true;
      await store.create({ title: "Late", parentId: "B", content: "See [[Hub]].\n" });
      await store.create({ title: "Later", parentId: "B", content: "See [[Hub]].\n" });
    };
    const renamed = await store.update("Hub", { title: "Hub renamed" });
    events.push("rename answered");

    expect(renamed.rewrittenPages).toHaveLength(39);
    expect(await readFile(join(dir, "B", "Late.md"), "utf8")).toContain("[[Hub renamed]]");
    expect(batches(events).at(-1)).toEqual(["write /B", "write /B", "sync /B", "rename answered"]);
    expect(renamed.linksNotRewritten).toBeUndefined();
    expect(await readFile(join(dir, "B", "B 11.md"), "utf8")).toContain("[[Hub renamed]]");
    const rewrites = batches(events.slice(0, -1));
    let synced = 0;
    for (const batch of rewrites) {
      const written = new Set(batch.filter((event) => event.startsWith("write ")).map((event) => event.slice(6)));
      const syncs = batch.filter((event) => event.startsWith("sync ")).map((event) => event.slice(5));
      // Once per folder written, each after that folder's last write.
      expect(syncs.toSorted()).toEqual([...written].toSorted());
      for (const folder of written) expect(batch.lastIndexOf(`sync ${folder}`)).toBeGreaterThan(batch.lastIndexOf(`write ${folder}`));
      synced += syncs.length;
    }
    expect(synced).toBeGreaterThan(0);
    expect(events.at(-1)).toBe("rename answered");
  });

  it("a folder that can't be synced is reported: its pages are named as not rewritten", async () => {
    const { dir, store } = await vault(3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    recordSteps(dir, store, join(dir, "A"));
    const renamed = await store.update("Hub", { title: "Hub renamed" });

    expect(renamed.linksNotRewritten).toEqual(["A/A 0", "A/A 1", "A/A 2", "A/Map.canvas"]);
    expect(renamed.rewrittenPages.filter((id) => id.startsWith("A/"))).toEqual([]);
    expect(renamed.rewrittenPages).toEqual(expect.arrayContaining(["B/B 0", "Root 0"]));
    expect(warn.mock.calls.flat().join("\n")).toContain("fs_folder_sync:EIO");
  });
});
