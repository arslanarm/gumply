import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultStore } from "../src/vault-store";
import { scratchDir } from "../../../test-support/scratch-dir";

/**
 * #twbqsbhp: a sync write of a new page walked the whole vault to index it, so linking a vault of
 * N files walked it N times (O(N²); 1,048 walks for a 1,000-note vault). A new page in a folder
 * the last walk listed is now added on its own. Counted: the store's whole-vault walks
 * (`scanRecords`). And whatever the path, the index must be the one a fresh walk builds.
 */

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
});

/** Notes/ (a plain folder), Area.md with Area/ (a folder page), Plain/Inner/ (nested plain folders), a board. */
async function vault(): Promise<{ dir: string; store: VaultStore; walks: () => number }> {
  const dir = await scratchDir("gumply-sync-walks-");
  dirs.push(dir);
  await mkdir(join(dir, "Notes"));
  // A link to a page the vault doesn't have yet: a download brings it.
  await writeFile(join(dir, "Notes", "One.md"), "One. See [[Root 1]].\n");
  await writeFile(join(dir, "Area.md"), "The area.\n");
  await mkdir(join(dir, "Area"));
  await writeFile(join(dir, "Area", "Sub.md"), "Sub.\n");
  await mkdir(join(dir, "Plain", "Inner"), { recursive: true });
  await writeFile(join(dir, "Plain", "Inner", "Deep.md"), "Deep.\n");
  await writeFile(join(dir, "Map.canvas"), '{"nodes":[],"edges":[]}');
  const store = new VaultStore(dir);
  await store.init();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const internals = store as unknown as { scanRecords: (...args: unknown[]) => Promise<unknown> };
  const walk = internals.scanRecords.bind(store);
  let count = 0;
  internals.scanRecords = (...args) => {
    count += 1;
    return walk(...args);
  };
  return { dir, store, walks: () => count };
}

const write = (store: VaultStore, path: string, text = `${path}\n`) =>
  store.syncWrite({ path, bytes: new TextEncoder().encode(text), kind: path.endsWith(".md") ? "page" : "file", history: "none", client: "Laptop" });

/** Pages (id, parent, kind, title) and folders (id, parent, other files), in id order. */
function index(store: VaultStore) {
  const internals = store as unknown as {
    pages: Map<string, { id: string; parentId: string | null; kind: string; title: string }>;
    folders: Map<string, { id: string; parentId: string | null; otherFiles: number }>;
  };
  return {
    pages: [...internals.pages.values()].map((page) => [page.id, page.parentId, page.kind, page.title]).sort(),
    folders: [...internals.folders.values()].map((folder) => [folder.id, folder.parentId, folder.otherFiles]).sort(),
  };
}

/** The store's index is the one a fresh walk of the same folder builds. */
async function sameAsAWalk(store: VaultStore, dir: string): Promise<void> {
  const fresh = new VaultStore(dir);
  await fresh.init();
  expect(index(store)).toEqual(index(fresh));
}

describe("a sync write of a new page doesn't walk the vault (#twbqsbhp)", () => {
  it("40 new pages in folders the last walk listed: no walk, and the index a walk would build", async () => {
    const { dir, store, walks } = await vault();
    // And no work per page of the vault on each write: a page's signature is compared only when its record changed.
    const internals = store as unknown as { recordSignature: (record: unknown) => string };
    const sign = internals.recordSignature.bind(store);
    let signatures = 0;
    internals.recordSignature = (record) => {
      signatures += 1;
      return sign(record);
    };
    for (let i = 0; i < 10; i += 1) {
      await write(store, `Notes/Note ${i}.md`);
      await write(store, `Area/Child ${i}.md`);
      await write(store, `Plain/Inner/Leaf ${i}.md`);
      await write(store, `Root ${i}.md`);
    }
    expect(walks()).toBe(0);
    // 4 pages before, 44 after: two per page on each write would be about 1,900.
    expect(signatures).toBeLessThanOrEqual(4 * 40);
    expect(store.get("Area/Child 3").content).toContain("Area/Child 3.md");
    await sameAsAWalk(store, dir);
  });

  it("a page in a folder no walk has listed walks once; the next ones in it don't", async () => {
    const { dir, store, walks } = await vault();
    for (let i = 0; i < 10; i += 1) await write(store, `Fresh/Deeper/Page ${i}.md`);
    expect(walks()).toBe(1);
    await sameAsAWalk(store, dir);
  });

  it("after a folder page moves, a page written where its folder was walks (the folder is new again)", async () => {
    const { dir, store, walks } = await vault();
    await store.move("Area", "Notes");
    const before = walks();
    await write(store, "Area/Back.md");
    expect(walks()).toBe(before + 1);
    await sameAsAWalk(store, dir);
  });
});

describe("what only a walk can settle still walks (#twbqsbhp)", () => {
  const cases: Array<[string, string]> = [
    ["a file that isn't a page", "Notes/pic.png"],
    ["a name that is no valid id", "Notes/What?.md"],
    ["a page named like a plain folder", "Notes.md"],
    // A case-insensitive disk has one file for both: only a walk sees which.
    ["a page named like a page, in another letter case", "area.md"],
    ["a page named like a plain folder, in another letter case", "notes.md"],
  ];
  for (const [what, path] of cases) {
    it(`${what}: ${path}`, async () => {
      const { dir, store, walks } = await vault();
      await write(store, path);
      expect(walks()).toBe(1);
      await sameAsAWalk(store, dir);
    });
  }

  it("a symlink or a folder with a page's name, reported by the watcher: walked, and not a page", async () => {
    const { dir, store, walks } = await vault();
    await symlink(join(dir, "Area.md"), join(dir, "Notes", "Link.md"));
    await mkdir(join(dir, "Notes", "Box.md"));
    const internals = store as unknown as { refreshFromDisk: (scope: { kind: "paths"; paths: Set<string> }) => Promise<boolean> };
    for (const name of ["Link.md", "Box.md"]) await internals.refreshFromDisk({ kind: "paths", paths: new Set([join(dir, "Notes", name)]) });
    expect(walks()).toBe(2);
    expect(index(store).pages.map(([id]) => id)).not.toContain("Notes/Link");
    await sameAsAWalk(store, dir);
  });
});

/** Every link edge, in a stable order. */
const edges = (store: VaultStore) =>
  (store as unknown as { allEdges: () => Array<{ source: string; target: string | null; targetTitle: string }> })
    .allEdges()
    .map((edge) => JSON.stringify([edge.source, edge.target, edge.targetTitle]))
    .sort();

describe("the links follow a sync download, rebuilt once (#twbqsbhp)", () => {
  it("40 new pages: no rebuild per page; the first read rebuilds once, as a fresh full rebuild", async () => {
    const { dir, store } = await vault();
    const internals = store as unknown as { reindexAll: () => void };
    const rebuild = internals.reindexAll.bind(store);
    let rebuilds = 0;
    internals.reindexAll = () => {
      rebuilds += 1;
      rebuild();
    };
    for (let i = 0; i < 10; i += 1) {
      await write(store, `Notes/Note ${i}.md`, `Note ${i}, see [[Root ${i}]].\n`);
      await write(store, `Root ${i}.md`, `Root ${i}.\n`);
    }
    expect(rebuilds).toBe(0);
    // Notes/One linked [[Root 1]] before Root 1 existed: it resolves now.
    expect(store.backlinks("Root 1").map((link) => link.page.id).sort()).toEqual(["Notes/Note 1", "Notes/One"]);
    expect(rebuilds).toBe(1);
    const fresh = new VaultStore(dir);
    await fresh.init();
    expect(edges(store)).toEqual(edges(fresh));
    expect(rebuilds).toBe(1);
  });

  // #n2vgtn6t: every reader of the links goes through the rebuild, a base's `file.links` too.
  it("a base's index lists a link to a page that just arrived, with nothing read in between", async () => {
    const { store } = await vault();
    await write(store, "Root 1.md", "Root 1.\n");
    const one = store.baseIndex().find((entry) => entry.meta.id === "Notes/One");
    expect(one?.links).toEqual(["Root 1.md"]);
  });
});
