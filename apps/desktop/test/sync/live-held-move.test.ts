/**
 * #kzkvfbg7: a page held by a live session follows a rename while live. The device that renamed
 * sends the move (with the page's new properties, never its text); the other device moves its
 * file at once and takes only the properties, while the room keeps the text.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIndex } from "../../src/sync/engine/local-index.js";
import { VaultSync, type LoopParams } from "../../src/sync/engine/loop.js";
import { createRuleHarness, text, type Device, type RuleHarness } from "./rules-harness.js";

const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();
const rows = async (device: Device) => (await loadIndex(join(device.binding, "index.json"))).rows;
const ids = async (device: Device) => Object.fromEntries((await rows(device)).filter((row) => !row.path.startsWith(".trash/")).map((row) => [row.localPath, row.fileId]));
const paramsOf = (device: Device) => (device.sync as unknown as { params: LoopParams }).params;

const page = (title: string, body = "Second line.", tags = "[]") => `---\ntitle: ${title}\ntags: ${tags}\n---\n\nFirst line.\n\n${body}\n`;
/** The frontmatter, as the store wrote it (it may add keys of its own), and the text after it. */
const props = (file: string | null) => file?.slice(0, file.indexOf("\n---\n") + 5);
const textOf = (file: string | null) => file?.slice(file.indexOf("\n---\n") + 5);

let h: RuleHarness;
beforeEach(async () => { h = await createRuleHarness(); });
afterEach(async () => { await h.close(); });

interface Live { paths: Set<string>; moves: string[]; logs: string[]; mapped: boolean[]; hook: NonNullable<LoopParams["liveMove"]> }
/** What vault-live does: the session (here its held path) takes the new name before the file moves, and back if that fails. */
function live(): Live {
  const state: Live = {
    paths: new Set(),
    moves: [],
    logs: [],
    mapped: [],
    hook: async (move, apply) => {
      state.paths.delete(move.from);
      state.paths.add(move.to);
      try {
        // Whether the editor would take the new properties (only those the file has).
        state.mapped.push((await apply()) !== null);
        state.moves.push(`${move.from} -> ${move.to}`);
      } catch (error) {
        state.paths.delete(move.to);
        state.paths.add(move.from);
        throw error;
      }
    },
  };
  return state;
}

async function twoDevices(files: Record<string, string>, a: Live, b: Live): Promise<{ a: Device; b: Device }> {
  const deviceA = await h.device("A", files, { excludePaths: () => a.paths, liveMove: a.hook, log: (code) => a.logs.push(code) });
  const deviceB = await h.device("B", {}, { excludePaths: () => b.paths, liveMove: b.hook, log: (code) => b.logs.push(code) });
  await deviceA.sync.run();
  await deviceB.sync.run();
  return { a: deviceA, b: deviceB };
}
async function round(device: Device): Promise<void> {
  if ((await device.sync.run()).pending) await device.sync.continuePending();
}
/** What the server has at `path`: a fresh device's copy. */
let fresh = 0;
async function serverText(path: string): Promise<string | null> {
  const c = await h.device(`C${fresh++}`);
  await c.sync.run();
  return text(join(c.root, path));
}

describe("a rename of a page held live on both devices", () => {
  it("follows on the other device at once: one id, the new title, that device's text, no copy", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    const id = (await ids(a))["Ren 0.md"];
    la.paths.add("Ren 0.md");
    lb.paths.add("Ren 0.md");
    // Both rooms' text is in each file, with what each typed since.
    await writeFile(join(b.root, "Ren 0.md"), page("Ren 0", "Second line. typed on B"));
    await a.store.update("Ren 0", { title: "Renamed" });
    // A's session takes the new name with the store's rename (vault-live, not the round).
    la.paths.add("Renamed.md");
    const head = h.head();
    await round(a);
    expect(h.head()).toBe(head + 1);
    await round(b);
    expect(lb.moves).toEqual(["Ren 0.md -> Renamed.md"]);
    expect(lb.mapped).toEqual([true]);
    expect([...lb.paths]).toEqual(["Renamed.md"]);
    expect(await visible(b.root)).toEqual(["Renamed.md"]);
    const onB = await text(join(b.root, "Renamed.md"));
    expect(props(onB)).toBe(props(await text(join(a.root, "Renamed.md"))));
    expect(props(onB)).toContain("title: Renamed");
    expect(textOf(onB)).toBe(textOf(page("Ren 0", "Second line. typed on B")));
    expect(await ids(b)).toEqual({ "Renamed.md": id });
    // The text is still the room's: it goes out when the session ends, as before.
    la.paths.clear();
    lb.paths.clear();
    await round(b);
    await round(a);
    await round(b);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      expect(await ids(device)).toEqual({ "Renamed.md": id });
      expect(await text(join(device.root, "Renamed.md"))).toContain("title: Renamed");
      expect(await text(join(device.root, "Renamed.md"))).toContain("Second line. typed on B");
    }
  }, 30000);

  it("the device that renamed sends the move and the new properties, never the room's text", async () => {
    const la = live();
    const lb = live();
    const { a } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    la.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    la.paths.add("Renamed.md");
    const renamed = (await text(join(a.root, "Renamed.md")))!;
    // The room's text, saved by A's editor after the rename.
    await writeFile(join(a.root, "Renamed.md"), renamed.replace("Second line.", "Second line. typed on A"));
    await round(a);
    // The session here took the new name with the move.
    expect(la.moves).toEqual(["Ren 0.md -> Renamed.md"]);
    const sent = await serverText("Renamed.md");
    expect(props(sent)).toBe(props(renamed));
    expect(textOf(sent)).toBe(textOf(page("Ren 0")));
    // The file keeps the room's text, which isn't sent until the session ends.
    expect(await text(join(a.root, "Renamed.md"))).toContain("typed on A");
    la.paths.clear();
    await round(a);
    expect(await serverText("Renamed.md")).toContain("typed on A");
  }, 30000);

  it("a rename back to the old name is a move like any other", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    la.paths.add("Ren 0.md");
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    la.paths.add("Renamed.md");
    await round(a);
    await round(b);
    await a.store.update("Renamed", { title: "Ren 0" });
    await round(a);
    await round(b);
    expect(lb.moves).toEqual(["Ren 0.md -> Renamed.md", "Renamed.md -> Ren 0.md"]);
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    expect(props(await text(join(b.root, "Ren 0.md")))).toContain("title: Ren 0");
  }, 30000);
});

describe("what else a move while live", () => {
  it("a new name that differs only in case", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "REN 0" });
    await round(a);
    await round(b);
    expect(lb.moves).toEqual(["Ren 0.md -> REN 0.md"]);
    expect(await visible(b.root)).toEqual(["REN 0.md"]);
  }, 30000);

  it("counts for the brake in the round that applies it", async () => {
    const la = live();
    const lb = live();
    const names = Array.from({ length: 12 }, (_, index) => `Ren ${index}`);
    const { a, b } = await twoDevices(Object.fromEntries(names.map((name) => [`${name}.md`, page(name)])), la, lb);
    for (const name of names) lb.paths.add(`${name}.md`);
    for (const name of names) await a.store.update(name, { title: `${name} new` });
    await round(a);
    expect((await b.sync.run()).pending).toBeDefined();
    expect(lb.moves).toEqual([]);
    await b.sync.continuePending();
    expect(lb.moves).toHaveLength(12);
  }, 60000);

  it("a host with no live hook puts the move off, as before, and says nothing of a failure", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    const plain: Device = { ...b, sync: new VaultSync({ ...paramsOf(b), liveMove: undefined }) };
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(plain);
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    expect(lb.logs.filter((code) => code.startsWith("live_move"))).toEqual([]);
  }, 30000);
});

describe("the properties: three-way, per key (base, this file, the server's)", () => {
  /** A isn't live: its rename goes out with its other changes, text and properties. */
  async function renamedOnA(bFile: string, aFile: string) {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await writeFile(join(b.root, "Ren 0.md"), bFile);
    await a.store.update("Ren 0", { title: "Renamed" });
    await writeFile(join(a.root, "Renamed.md"), aFile);
    // A's store saw its own rename; the file it then holds is another app's write, as any.
    await round(a);
    await round(b);
    return { b, lb };
  }

  it("a key changed only on the server is taken; the text stays this device's", async () => {
    const { b, lb } = await renamedOnA(page("Ren 0", "typed on B"), page("Renamed", "typed on A", "[a]"));
    expect(await text(join(b.root, "Renamed.md"))).toBe(page("Renamed", "typed on B", "[a]"));
    expect(lb.logs.filter((code) => code.startsWith("live_props"))).toEqual([]);
  }, 30000);

  it("a key changed only here is kept", async () => {
    const { b } = await renamedOnA(page("Ren 0", "typed on B", "[b]"), page("Renamed"));
    expect(await text(join(b.root, "Renamed.md"))).toBe(page("Renamed", "typed on B", "[b]"));
  }, 30000);

  it("a key changed on both sides keeps this device's value, with a count, and no copy", async () => {
    const { b, lb } = await renamedOnA(page("Ren 0", "Second line.", "[b]"), page("Renamed", "Second line.", "[a]"));
    expect(await text(join(b.root, "Renamed.md"))).toBe(page("Renamed", "Second line.", "[b]"));
    expect(lb.logs).toContain("live_props_conflict:1");
    expect(await visible(b.root)).toEqual(["Renamed.md"]);
  }, 30000);

  it("frontmatter it can't read: only the move, the properties wait for the session's end", async () => {
    const odd = "---\ntitle: Ren 0\ntitle: Again\n---\n\nFirst line.\n";
    const { b, lb } = await renamedOnA(odd, page("Renamed"));
    expect(lb.moves).toEqual(["Ren 0.md -> Renamed.md"]);
    expect(await text(join(b.root, "Renamed.md"))).toBe(odd);
    expect(lb.logs).toContain("live_props_put_off:unparsed:1");
  }, 30000);

  it("properties that can't be written after the move: the move stands, the properties wait, one page", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    const id = (await ids(a))["Ren 0.md"];
    lb.paths.add("Ren 0.md");
    await writeFile(join(b.root, "Ren 0.md"), page("Ren 0", "typed on B"));
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    const store = paramsOf(b).store;
    const rewrite = store.syncRewrite;
    // The new properties are made, but the write fails: the file keeps the ones it had.
    store.syncRewrite = async (path, _kind, next) => {
      store.syncRewrite = rewrite;
      next(new TextEncoder().encode((await text(join(b.root, path)))!));
      throw Object.assign(new Error("disk"), { code: "EIO" });
    };
    const head = h.head();
    await round(b);
    expect(lb.moves).toEqual(["Ren 0.md -> Renamed.md"]);
    expect(lb.mapped).toEqual([false]);
    expect([...lb.paths]).toEqual(["Renamed.md"]);
    expect(await visible(b.root)).toEqual(["Renamed.md"]);
    expect(await text(join(b.root, "Renamed.md"))).toBe(page("Ren 0", "typed on B"));
    expect(await ids(b)).toEqual({ "Renamed.md": id });
    expect(lb.logs).toContain("live_props_write_failed:EIO");
    expect(lb.logs).toContain("live_props_put_off:write:1");
    expect(lb.logs).toContain("live_moved:0:1");
    expect(lb.logs.filter((code) => code.startsWith("live_move_failed"))).toEqual([]);
    // Still live: nothing goes up, and no other id or copy appears.
    await round(b);
    expect(h.head()).toBe(head);
    expect(await visible(b.root)).toEqual(["Renamed.md"]);
    // The session's end: one page, one id, the new title and B's text.
    lb.paths.clear();
    await round(b);
    await round(a);
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Renamed.md"]);
      expect(await ids(device)).toEqual({ "Renamed.md": id });
    }
    const onB = await text(join(b.root, "Renamed.md"));
    expect(props(onB)).toContain("title: Renamed");
    expect(onB).toContain("typed on B");
  }, 30000);
});

describe("not followed while live: put off as today", () => {
  it("renamed here too", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await b.store.update("Ren 0", { title: "Mine" });
    lb.paths.add("Mine.md");
    await round(b);
    expect(lb.moves).toEqual([]);
    expect(await visible(b.root)).toEqual(["Mine.md"]);
    expect(lb.logs).toContain("live_move_put_off:renamed_here:1");
  }, 30000);

  it("the new name taken here by another file", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await writeFile(join(b.root, "Renamed.md"), "Another page.\n");
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(b);
    expect(lb.moves).toEqual([]);
    // The other file is never replaced: it keeps its bytes (under a copy name once it's sent, §6.3).
    const others = await Promise.all((await visible(b.root)).map((name) => text(join(b.root, name))));
    expect(others).toContain("Another page.\n");
    expect(await text(join(b.root, "Ren 0.md"))).toBe(page("Ren 0"));
    expect(lb.logs).toContain("live_move_put_off:path_taken:1");
  }, 30000);

  it("a move into Trash", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await a.store.remove("Ren 0");
    await round(a);
    await round(b);
    expect(lb.moves).toEqual([]);
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    expect(lb.logs).toContain("live_move_put_off:trash:1");
  }, 30000);

  it("a read-only member's page", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    const reader: Device = { ...b, sync: new VaultSync({ ...paramsOf(b), role: "read" }) };
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(reader);
    expect(lb.moves).toEqual([]);
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    expect(lb.logs).toContain("live_move_put_off:reader:1");
  }, 30000);

  it("a move the session couldn't take stays put off, and the session keeps its name", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    const failing: Device = { ...b, sync: new VaultSync({ ...paramsOf(b), liveMove: async () => { throw Object.assign(new Error("x"), { code: "busy" }); } }) };
    await expect(round(failing)).resolves.toBeUndefined();
    expect(await visible(b.root)).toEqual(["Ren 0.md"]);
    expect(lb.logs).toContain("live_move_failed:busy");
    // Only a move that took is counted.
    expect(lb.logs.filter((code) => code.startsWith("live_moved"))).toEqual([]);
    // The next round, the page still live, follows then, with the new title.
    await round(b);
    expect(lb.moves).toEqual(["Ren 0.md -> Renamed.md"]);
    expect(props(await text(join(b.root, "Renamed.md")))).toContain("title: Renamed");
  }, 30000);

  it("a folder at the new name", async () => {
    const la = live();
    const lb = live();
    const { a, b } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    lb.paths.add("Ren 0.md");
    await mkdir(join(b.root, "Renamed.md"));
    await a.store.update("Ren 0", { title: "Renamed" });
    await round(a);
    await round(b);
    expect(lb.moves).toEqual([]);
    expect(await text(join(b.root, "Ren 0.md"))).toBe(page("Ren 0"));
    expect(lb.logs).toContain("live_move_put_off:path_taken:1");
  }, 30000);

  it("a reader's own rename isn't sent", async () => {
    const la = live();
    const lb = live();
    const { a } = await twoDevices({ "Ren 0.md": page("Ren 0") }, la, lb);
    const reader: Device = { ...a, sync: new VaultSync({ ...paramsOf(a), role: "read" }) };
    la.paths.add("Ren 0.md");
    await a.store.update("Ren 0", { title: "Renamed" });
    la.paths.add("Renamed.md");
    const head = h.head();
    await round(reader);
    expect(h.head()).toBe(head);
    expect(la.moves).toEqual([]);
  }, 30000);
});
