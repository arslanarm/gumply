/** #aa4fgpva: a server change to a page a live session holds is put off, never forgotten. */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSnapshot } from "@gumply/sync-crypto";
import { loadIndex, parseIndex } from "../../src/sync/engine/local-index.js";
import { decodeSnapshot } from "../../src/sync/engine/manifest.js";
import { VaultSync } from "../../src/sync/engine/loop.js";
import { createRuleHarness, text, vaultKey, type Device, type RuleHarness } from "./rules-harness.js";

const page = (tags: string, two = "Two.") => `---\ntags: ${tags}\n---\n\nOne.\n\n${two}\n`;
const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();

let h: RuleHarness;
let live: Set<string>;
beforeEach(async () => {
  h = await createRuleHarness();
  live = new Set();
});
afterEach(async () => { await h.close(); });

/** A and B share `files`; B then holds `hold` in a live session. */
async function twoDevices(files: Record<string, string>, hold: string[]): Promise<{ a: Device; b: Device }> {
  const a = await h.device("A", files);
  const b = await h.device("B", {}, { excludePaths: () => live });
  await a.sync.run();
  await b.sync.run();
  for (const path of hold) live.add(path);
  return { a, b };
}
const paramsOf = (device: Device) => (device.sync as unknown as { params: ConstructorParameters<typeof VaultSync>[0] }).params;
const deferredOf = async (device: Device) => (await loadIndex(join(device.binding, "index.json"))).deferred ?? [];

describe("a change uploaded while another device's session holds the page", () => {
  it("isn't overwritten by that device's older page", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Live.md"), page("[]", "Two, typed."));
    live.clear();
    await b.sync.run();
    await a.sync.run();
    for (const device of [a, b]) {
      expect(await text(join(device.root, "Live.md"))).toBe(page("[new]", "Two, typed."));
      expect(await visible(device.root)).toEqual(["Live.md"]);
    }
    expect(await deferredOf(b)).toEqual([]);
  }, 30000);

  it("reaches that device once the page is released", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await b.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[]"));
    live.clear();
    await b.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[new]"));
  }, 30000);

  it("survives several held rounds and a restart of the app", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    for (const tags of ["[one]", "[one, two]", "[one, two, three]"]) {
      await writeFile(join(a.root, "Live.md"), page(tags));
      await a.sync.run();
      await b.sync.run();
    }
    await b.sync.run(); // a round with nothing new keeps it as well
    expect(await deferredOf(b)).toMatchObject([{ entry: { path: "Live.md" }, device: "A" }]);
    await writeFile(join(b.root, "Live.md"), page("[]", "Two, typed."));
    // Everything in memory is gone; only the binding folder stays.
    live.clear();
    const again = await h.device("B", {}, { excludePaths: () => live });
    await again.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[one, two, three]", "Two, typed."));
    expect(await visible(b.root)).toEqual(["Live.md"]);
  }, 30000);

  it("needs no merge when the change was taken back meanwhile", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Live.md"), page("[]"));
    await a.sync.run();
    await b.sync.run();
    expect(await deferredOf(b)).toEqual([]);
  }, 30000);

  it("a rename arrives after the session, with the text typed in it", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await rename(join(a.root, "Live.md"), join(a.root, "Renamed.md"));
    await a.sync.run();
    await b.sync.run();
    expect(await visible(b.root)).toEqual(["Live.md"]);
    live.clear();
    await b.sync.run();
    expect(await visible(b.root)).toEqual(["Renamed.md"]);
  }, 30000);

  it("a delete arrives after the session; typed text beats it", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]"), "Typed.md": page("[]") }, ["Live.md", "Typed.md"]);
    await rm(join(a.root, "Live.md"));
    await rm(join(a.root, "Typed.md"));
    await a.sync.run();
    await b.sync.run();
    expect(await visible(b.root)).toEqual(["Live.md", "Typed.md"]);
    await writeFile(join(b.root, "Typed.md"), page("[]", "Two, typed."));
    live.clear();
    await b.sync.run();
    await a.sync.run();
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Typed.md"]);
      expect(await text(join(device.root, "Typed.md"))).toBe(page("[]", "Two, typed."));
    }
  }, 30000);

  it("a page removed for good on the server keeps its local text under a new id", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await rm(join(a.root, "Live.md"));
    await a.sync.run();
    await rm(join(a.root, ".trash"), { recursive: true, force: true });
    await a.sync.run();
    await b.sync.run();
    expect(await deferredOf(b)).toMatchObject([{ entry: null }]);
    live.clear();
    await b.sync.run();
    await a.sync.run();
    expect(await visible(b.root)).toEqual(["Live.md"]);
    expect(await visible(a.root)).toEqual(["Live.md"]);
  }, 30000);

  it("a new page at the held page's old path doesn't replace it", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await rename(join(a.root, "Live.md"), join(a.root, "Renamed.md"));
    await a.sync.run();
    await writeFile(join(a.root, "Live.md"), "Another page.\n");
    await a.sync.run();
    await b.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[]"));
    live.clear();
    await b.sync.run();
    expect(await visible(b.root)).toEqual(["Live.md", "Renamed.md"]);
    expect(await text(join(b.root, "Live.md"))).toBe("Another page.\n");
    expect(await text(join(b.root, "Renamed.md"))).toBe(page("[]"));
  }, 30000);

  it("a page released while a round scans waits for the next round", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await writeFile(join(b.root, "Fresh.md"), "read by the scan\n");
    const params = paramsOf(b);
    let scanned = false;
    const racing = new VaultSync({
      ...params,
      readFile: async (path) => {
        scanned = true;
        live.clear();
        return new Uint8Array(await readFile(path));
      },
    });
    await racing.run();
    expect(scanned).toBe(true);
    expect(await text(join(b.root, "Live.md"))).toBe(page("[]"));
    await racing.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[new]"));
  }, 30000);

  it("a device that linked the vault merges too: the base comes from the server", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    // Linking records each file's base hash, not its bytes.
    await rm(join(b.binding, "base"), { recursive: true, force: true });
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Live.md"), page("[]", "Two, typed."));
    live.clear();
    await b.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[new]", "Two, typed."));
    expect(await visible(b.root)).toEqual(["Live.md"]);
  }, 30000);

  it("a page whose session starts after the brake check is left alone", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, []);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await mkdir(join(a.root, "Folder"));
    await a.sync.run();
    // New folders are made after the brake and before any file is written.
    const opening = new VaultSync({ ...paramsOf(b), excludePaths: () => new Set(existsSync(join(b.root, "Folder")) ? ["Live.md"] : []) });
    await opening.run();
    expect(existsSync(join(b.root, "Folder"))).toBe(true);
    expect(await text(join(b.root, "Live.md"))).toBe(page("[]"));
    expect(await deferredOf(b)).toMatchObject([{ entry: { path: "Live.md" } }]);
    await b.sync.run();
    expect(await text(join(b.root, "Live.md"))).toBe(page("[new]"));
  }, 30000);

  it("a page whose session starts while the round writes another page is left alone", async () => {
    const { a, b } = await twoDevices({ "P.md": page("[]"), "Q.md": page("[]") }, []);
    for (const name of ["P.md", "Q.md"]) await writeFile(join(a.root, name), page("[new]"));
    await a.sync.run();
    const isNew = (name: string) => readFileSync(join(b.root, name), "utf8").includes("new");
    // Whichever is written first, the other one goes live at that moment.
    const opening = new VaultSync({ ...paramsOf(b), excludePaths: () => new Set(isNew("P.md") ? ["Q.md"] : isNew("Q.md") ? ["P.md"] : []) });
    await opening.run();
    expect([isNew("P.md"), isNew("Q.md")].sort()).toEqual([false, true]);
    await b.sync.run();
    expect([isNew("P.md"), isNew("Q.md")]).toEqual([true, true]);
  }, 30000);

  it("a held page that was deleted or renamed here isn't counted or sent, and a clash moves nothing", async () => {
    const gone = Array.from({ length: 12 }, (_, index) => `Gone${index}.md`);
    const { a, b } = await twoDevices(Object.fromEntries([...gone, "Moved.md"].map((name) => [name, `${name}\n`])), [...gone, "Moved.md", "Clash.md"]);
    for (const name of gone) await rm(join(b.root, name));
    await rename(join(b.root, "Moved.md"), join(b.root, "Elsewhere.md"));
    await writeFile(join(b.root, "Clash.md"), "B's\n");
    await writeFile(join(a.root, "Clash.md"), "A's\n");
    await a.sync.run();
    const head = h.head();
    const during = await b.sync.run();
    expect(during.pending).toBeUndefined();
    expect(h.head()).toBe(head);
    expect(await visible(b.root)).toEqual(["Clash.md", "Elsewhere.md"]);
    expect(await text(join(b.root, "Clash.md"))).toBe("B's\n");
    // Released: 12 deletes are asked about, then go out; the clash keeps both texts.
    live.clear();
    expect((await b.sync.run()).pending).toBeDefined();
    await b.sync.continuePending();
    const after = await visible(b.root);
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining(["Clash.md", "Elsewhere.md"]));
    expect((await Promise.all(after.map((name) => text(join(b.root, name))))).sort()).toEqual(["A's\n", "B's\n", "Moved.md\n"]);
  }, 30000);

  it("a long-absent device still makes a copy after the session, never a merge", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]") }, ["Live.md"]);
    for (const tags of ["[one]", "[two]", "[new]"]) {
      await writeFile(join(a.root, "Live.md"), page(tags));
      await new VaultSync({ ...paramsOf(a), snapshotEveryCommits: 1 }).run();
    }
    h.pruneCommitsBeforeSnapshot();
    expect((await b.sync.run()).longAbsent).toBe(true);
    expect((await b.sync.run()).longAbsent).toBe(false); // held through an ordinary round too
    await writeFile(join(b.root, "Live.md"), page("[]", "Two, typed."));
    live.clear();
    const outcome = await b.sync.run();
    expect(outcome.longAbsent).toBe(false);
    expect(outcome.conflictCopies).toHaveLength(1);
    expect(await text(join(b.root, "Live.md"))).toBe(page("[]", "Two, typed."));
    expect(await text(join(b.root, outcome.conflictCopies[0]!))).toBe(page("[new]"));
  }, 30000);

  it("a linked device merges again after an upload that failed", async () => {
    const { a, b } = await twoDevices({ "Page.md": "One.\n\nTwo.\n\nThree.\n" }, []);
    await rm(join(b.binding, "base"), { recursive: true, force: true });
    await writeFile(join(a.root, "Page.md"), "One, A.\n\nTwo.\n\nThree.\n");
    await a.sync.run();
    await writeFile(join(b.root, "Page.md"), "One.\n\nTwo.\n\nThree, B.\n");
    const params = paramsOf(b);
    const offline = new VaultSync({ ...params, remote: { ...params.remote, postCommit: async () => { throw new Error("offline"); } } });
    await expect(offline.run()).rejects.toThrow("offline");
    expect(await text(join(b.root, "Page.md"))).toBe("One, A.\n\nTwo.\n\nThree, B.\n");
    await writeFile(join(a.root, "Page.md"), "One, A.\n\nTwo, A.\n\nThree.\n");
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    for (const device of [a, b]) {
      expect(await text(join(device.root, "Page.md"))).toBe("One, A.\n\nTwo, A.\n\nThree, B.\n");
      expect(await visible(device.root)).toEqual(["Page.md"]);
    }
  }, 30000);

  it("never merges over a base with other bytes than the index names", async () => {
    const { a, b } = await twoDevices({ "Page.md": "One.\n\nTwo.\n" }, []);
    const [cached] = await readdir(join(b.binding, "base"));
    await writeFile(join(b.binding, "base", cached!), "One.\n\nTwo, B.\n"); // damaged on disk
    await writeFile(join(a.root, "Page.md"), "One, A.\n\nTwo.\n");
    await a.sync.run();
    await writeFile(join(b.root, "Page.md"), "One.\n\nTwo, B.\n");
    const outcome = await b.sync.run();
    expect(outcome.conflictCopies).toHaveLength(1);
    expect(await text(join(b.root, "Page.md"))).toBe("One.\n\nTwo, B.\n");
  }, 30000);

  it("put-off renames are listed as moves", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `M${index}.md`);
    const { a, b } = await twoDevices(Object.fromEntries(names.map((name) => [name, `${name}\n`])), names);
    for (const name of names) await rename(join(a.root, name), join(a.root, `New ${name}`));
    if ((await a.sync.run()).pending) await a.sync.continuePending();
    await b.sync.run();
    live.clear();
    const asked = (await b.sync.run()).pending as { items: Array<{ action: string }> } | undefined;
    expect(asked?.items.map((item) => item.action)).toEqual(names.map(() => "move"));
  }, 30000);

  it("a snapshot written during the session holds the server's version", async () => {
    const { a, b } = await twoDevices({ "Live.md": page("[]"), "Other.md": "other\n" }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), page("[new]"));
    await a.sync.run();
    await b.sync.run(); // reads past A's commit
    const params = paramsOf(b);
    await writeFile(join(b.root, "Other.md"), "other, edited\n");
    await new VaultSync({ ...params, snapshotEveryCommits: 1 }).run();
    const stored = (await h.remote().latestSnapshot(h.vaultId))!;
    expect(stored.seq).toBe(h.head());
    const snapshot = decodeSnapshot(await decryptSnapshot({ vaultKey, vaultId: h.vaultId, epoch: stored.epoch, seq: stored.seq, container: new Uint8Array(Buffer.from(stored.container, "base64")) }));
    const onA = (await loadIndex(join(a.binding, "index.json"))).rows.find((row) => row.path === "Live.md")!;
    expect(snapshot.files.find((entry) => entry.path === "Live.md")).toMatchObject({ fileId: onA.fileId, hash: onA.base, blobId: onA.blobId });
  }, 30000);

  it("10 put-off pages still ask, in the round that would apply them", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `P${index}.md`);
    const { a, b } = await twoDevices(Object.fromEntries(names.map((name) => [name, page("[]")])), names);
    for (const name of names) await writeFile(join(a.root, name), page("[new]"));
    const sent = await a.sync.run();
    if (sent.pending) await a.sync.continuePending();
    expect((await b.sync.run()).pending).toBeUndefined();
    live.clear();
    const asked = await b.sync.run();
    const items = (asked.pending as { items: unknown[] } | undefined)?.items ?? [];
    expect(items).toHaveLength(10);
    expect(items[0]).toMatchObject({ action: "replace", device: "A" });
    expect(await text(join(b.root, "P0.md"))).toBe(page("[]"));
    await b.sync.continuePending();
    for (const name of names) expect(await text(join(b.root, name))).toBe(page("[new]"));
  }, 30000);

  it("the same text with a different `updated:` line makes no copy and settles", async () => {
    const stamped = (time: string, body: string) => `---\ntags: []\nupdated: ${time}\n---\n\n${body}\n`;
    const { a, b } = await twoDevices({ "Live.md": stamped("2026-12-11T10:00:00.000Z", "One.") }, ["Live.md"]);
    await writeFile(join(a.root, "Live.md"), stamped("2026-12-11T10:05:00.000Z", "One, typed."));
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Live.md"), stamped("2026-12-11T10:04:59.000Z", "One, typed."));
    live.clear();
    const head = h.head();
    await b.sync.run();
    await b.sync.run();
    expect(h.head()).toBe(head); // A's bytes won: nothing to send back
    for (const device of [a, b]) {
      expect(await text(join(device.root, "Live.md"))).toBe(stamped("2026-12-11T10:05:00.000Z", "One, typed."));
      expect(await visible(device.root)).toEqual(["Live.md"]);
    }
  }, 30000);
});

describe("edits on two devices, both stamped by a save", () => {
  const stamped = (time: string, one: string, three: string) => `---\ntags: []\nupdated: ${time}\n---\n\n${one}\n\nTwo.\n\n${three}\n`;
  for (const session of [true, false]) {
    it(`of different paragraphs merge with no copy ${session ? "after a session" : "without one"}`, async () => {
      const { a, b } = await twoDevices({ "Page.md": stamped("2026-12-11T10:00:00.000Z", "One.", "Three.") }, session ? ["Page.md"] : []);
      await writeFile(join(a.root, "Page.md"), stamped("2026-12-11T10:05:00.000Z", "One, A.", "Three."));
      await a.sync.run();
      if (session) await b.sync.run();
      await writeFile(join(b.root, "Page.md"), stamped("2026-12-11T10:06:00.000Z", "One.", "Three, B."));
      live.clear();
      await b.sync.run();
      await a.sync.run();
      await b.sync.run();
      for (const device of [a, b]) {
        expect(await text(join(device.root, "Page.md"))).toBe(stamped("2026-12-11T10:06:00.000Z", "One, A.", "Three, B."));
        expect(await visible(device.root)).toEqual(["Page.md"]);
      }
    }, 30000);
  }
});

describe("the index's deferred changes", () => {
  const entry = { fileId: "f", path: "P.md", kind: "page" as const, hash: "h", size: 1, blobId: "b", epoch: 1 };
  it("reads an index without them, and refuses a malformed one", () => {
    const bare = { v: 1, head: null, rows: [], folders: [] };
    expect(parseIndex(bare)).toEqual(bare);
    expect(parseIndex({ ...bare, deferred: [{ fileId: "f", entry, longAbsent: true }, { fileId: "g", entry: null }] }).deferred)
      .toEqual([{ fileId: "f", entry, longAbsent: true }, { fileId: "g", entry: null }]);
    for (const deferred of [{}, [null], [{ fileId: "f" }], [{ fileId: "g", entry }], [{ fileId: "f", entry: { ...entry, hash: 1 } }], ...(["path", "kind", "blobId", "size", "epoch"] as const).map((field) => [{ fileId: "f", entry: { ...entry, [field]: null } }])]) {
      expect(() => parseIndex({ ...bare, deferred })).toThrow("bad_index");
    }
  });
});
