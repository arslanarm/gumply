/**
 * #rf6fcmj9: a rename or move made through the store reaches the round as a move of the same file id,
 * also while a live session holds the page. A hint the round can't trust gives today's result: Trash
 * and a new id, never a loss, never two ids on one file.
 */
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultStore } from "../../../server/src/vault-store.js";
import { loadIndex } from "../../src/sync/engine/local-index.js";
import { VaultSync } from "../../src/sync/engine/loop.js";
import { createRuleHarness, text, type Device, type RuleHarness } from "./rules-harness.js";

const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();
const rows = async (device: Device) => (await loadIndex(join(device.binding, "index.json"))).rows;
const idAt = async (device: Device, path: string) => (await rows(device)).find((row) => row.localPath === path)?.fileId;
/** Every synced row's file id, by path: one id per file, one file per id. */
const ids = async (device: Device) => Object.fromEntries((await rows(device)).filter((row) => !row.path.startsWith(".trash/")).map((row) => [row.localPath, row.fileId]));
const trashed = async (device: Device) => (await rows(device)).filter((row) => row.path.startsWith(".trash/")).map((row) => row.path);
const paramsOf = (device: Device) => (device.sync as unknown as { params: ConstructorParameters<typeof VaultSync>[0] }).params;

let h: RuleHarness;
beforeEach(async () => { h = await createRuleHarness(); });
afterEach(async () => { await h.close(); });

/** As Gumply writes a page: its title in the frontmatter, so a rename changes the bytes too. */
const page = (title: string) => `---\ntitle: ${title}\n---\n\nFirst line.\n\nSecond line.\n`;
const PAGE = page("Ren 0");

async function twoDevices(files: Record<string, string>, live?: { a: Set<string>; b: Set<string> }): Promise<{ a: Device; b: Device }> {
  const a = await h.device("A", files, live ? { excludePaths: () => live.a } : {});
  const b = await h.device("B", {}, live ? { excludePaths: () => live.b } : {});
  await a.sync.run();
  await b.sync.run();
  return { a, b };
}
async function round(device: Device): Promise<void> {
  if ((await device.sync.run()).pending) await device.sync.continuePending();
}

describe("a rename through the store", () => {
  it("syncs as a move of the same file id, and History on the other device follows it", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE });
    const id = await idAt(a, "Ren 0.md");
    expect(id).toBeDefined();
    const before = (await b.store.listHistory("Ren 0")).items.length;
    expect(before).toBeGreaterThan(0);
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      expect(await ids(device)).toEqual({ "Renamed.md": id });
      expect(await trashed(device)).toEqual([]);
    }
    expect((await b.store.listHistory("Renamed")).items.length).toBeGreaterThanOrEqual(before);
    expect(a.store.syncStoreMoves().size).toBe(0);
  }, 30000);

  it("a move into another page's folder, with its sub-page, keeps both ids", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE, "Ren 0/Child.md": page("Child"), "Home.md": page("Home") });
    const id = await idAt(a, "Ren 0.md");
    const child = await idAt(a, "Ren 0/Child.md");
    await a.store.move("Ren 0", "Home");
    await a.store.update("Home/Ren 0", { title: "Moved" });
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      const now = await ids(device);
      expect(now["Home/Moved.md"]).toBe(id);
      expect(now["Home/Moved/Child.md"]).toBe(child);
      expect(Object.keys(now).sort()).toEqual(["Home.md", "Home/Moved.md", "Home/Moved/Child.md"]);
      expect(await trashed(device)).toEqual([]);
    }
  }, 30000);

  it("a folder renamed: its pages keep their ids, also one whose link into the folder was rewritten", async () => {
    const { a, b } = await twoDevices({ "Work/A.md": `${page("A")}\n[[Work/B]]\n`, "Work/B.md": page("B") });
    const [first, second] = [await idAt(a, "Work/A.md"), await idAt(a, "Work/B.md")];
    await a.store.update("Work", { title: "Job" });
    expect(await text(join(a.root, "Job/A.md"))).toContain("[[Job/B]]");
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await ids(device)).toEqual({ "Job/A.md": first, "Job/B.md": second });
      expect(await trashed(device)).toEqual([]);
    }
  }, 30000);

  it("renamed twice before a round is one move", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE });
    const id = await idAt(a, "Ren 0.md");
    await a.store.update("Ren 0", { title: "Once" });
    await a.store.update("Once", { title: "Twice" });
    await round(a);
    await round(b);
    for (const device of [a, b]) expect(await ids(device)).toEqual({ "Twice.md": id });
  }, 30000);

  it("renamed again while a round runs: the next round moves it on, same id", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE });
    const id = await idAt(a, "Ren 0.md");
    await a.store.update("Ren 0", { title: "Once" });
    let renamed = false;
    const racing = new VaultSync({
      ...paramsOf(a),
      // The scan reads the renamed file; the person renames it again right then.
      readFile: async (path) => {
        const bytes = new Uint8Array(await readFile(path));
        if (!renamed) {
          renamed = true;
          await a.store.update("Once", { title: "Twice" });
        }
        return bytes;
      },
    });
    await racing.run();
    expect(renamed).toBe(true);
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Twice.md"]);
      expect(await ids(device)).toEqual({ "Twice.md": id });
    }
  }, 30000);
});

describe("a rename of a page a live session holds on both devices", () => {
  // #kzkvfbg7: the move goes out while held (B here has no live hook, so it waits for its session's end).
  it("sends the move while held, then one page with one id, with what B typed", async () => {
    const live = { a: new Set<string>(), b: new Set<string>() };
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE }, live);
    const id = await idAt(a, "Ren 0.md");
    live.a.add("Ren 0.md");
    live.b.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    const head = h.head();
    await round(a);
    expect(h.head()).toBe(head + 1);
    await round(b);
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    // The room's text reaches both files: A's autosave writes it at the new name, B's at the old one.
    const renamedOnA = (await text(join(a.root, "Renamed.md")))!;
    await writeFile(join(a.root, "Renamed.md"), renamedOnA.replace("Second line.", "Second line. typed on B"));
    const oldOnB = (await text(join(b.root, "Ren 0.md")))!;
    await writeFile(join(b.root, "Ren 0.md"), oldOnB.replace("Second line.", "Second line. typed on B"));
    live.a.clear();
    live.b.clear();
    await round(a);
    await round(b);
    await round(a);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      expect(await ids(device)).toEqual({ "Renamed.md": id });
      expect(await text(join(device.root, "Renamed.md"))).toContain("Second line. typed on B");
    }
    expect(a.store.syncStoreMoves().size).toBe(0);
  }, 30000);

  it("keeps the hint while held when the move can't go out yet, for the round after the release", async () => {
    const live = { a: new Set<string>(), b: new Set<string>() };
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE }, live);
    live.a.add("Ren 0.md");
    // #kzkvfbg7: the server's version changed too, so the move waits for the session's end.
    await writeFile(join(b.root, "Ren 0.md"), PAGE.replace("Second line.", "Second line, B."));
    await round(b);
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(a);
    expect([...a.store.syncStoreMoves()]).toEqual([["Ren 0.md", "Renamed.md"]]);
  }, 30000);
});

describe("a hint the round can't trust gives today's result", () => {
  it("lost (the app restarted before the round): Trash and a new id, nothing lost", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE });
    const id = await idAt(a, "Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    const restarted = new VaultStore(a.root);
    await restarted.init();
    const again: Device = { ...a, store: restarted, sync: new VaultSync({ ...paramsOf(a), store: restarted }) };
    await round(again);
    await round(b);
    for (const device of [again, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      const now = await ids(device);
      expect(Object.keys(now)).toEqual(["Renamed.md"]);
      expect(now["Renamed.md"]).not.toBe(id);
      expect(await text(join(device.root, "Renamed.md"))).toContain("Second line.");
    }
  }, 30000);

  it("the old name taken again: the file there keeps the old id, the renamed one gets a new id", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE });
    const id = await idAt(a, "Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    await writeFile(join(a.root, "Ren 0.md"), "Another page.\n");
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Ren 0.md", "Renamed.md"]);
      const now = await ids(device);
      expect(now["Ren 0.md"]).toBe(id);
      expect(now["Renamed.md"]).toBeDefined();
      expect(now["Renamed.md"]).not.toBe(id);
      expect(await text(join(device.root, "Ren 0.md"))).toBe("Another page.\n");
      expect(await text(join(device.root, "Renamed.md"))).toContain("Second line.");
    }
    expect(a.store.syncStoreMoves().size).toBe(0);
  }, 30000);

  it("the new name was a synced file deleted outside: that file keeps its id, the renamed page is new", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE, "Renamed.md": page("Renamed") });
    const id = await idAt(a, "Ren 0.md");
    const other = await idAt(a, "Renamed.md");
    await rm(join(a.root, "Renamed.md"));
    await a.store.rescan();
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      const now = await ids(device);
      expect(now).toEqual({ "Renamed.md": other });
      expect(Object.values(now)).not.toContain(id);
      expect(await text(join(device.root, "Renamed.md"))).toContain("Second line.");
    }
  }, 30000);

  it("the new name gone again: the page's delete goes out, as today", async () => {
    const { a, b } = await twoDevices({ "Ren 0.md": PAGE, "Other.md": "Other.\n" });
    await a.store.update("Ren 0", { title: "Renamed" });
    await rm(join(a.root, "Renamed.md"));
    await round(a);
    await round(b);
    for (const device of [a, b]) expect(await visible(device.root)).toEqual(["Other.md"]);
    expect(a.store.syncStoreMoves().size).toBe(0);
  }, 30000);
});
