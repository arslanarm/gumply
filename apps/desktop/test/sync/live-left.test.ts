/** #fedvuk46: what a page's file held when this device left its live room, on a real vault. */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultStore } from "../../../server/src/vault-store.js";
import { createLiveLeft } from "@gumply/sync-engine/live/live-left";

const text = (bytes: Uint8Array | undefined) => (bytes ? Buffer.from(bytes).toString("utf8") : null);
const page = { path: "Note.md", fileId: "f" };

let root: string;
let dir: string;
let store: VaultStore;
let file: string;
let id: string;
let accounted: Uint8Array | null;
/** A new one each time, as after a restart. */
const left = () => createLiveLeft({ dir, read: (path) => store.readWithOwnHash(path), accounted: () => accounted });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gumply-live-left-"));
  dir = await mkdtemp(join(tmpdir(), "gumply-live-left-data-"));
  store = new VaultStore(root);
  await store.init();
  id = (await store.create({ title: "Note" })).id;
  await store.update(id, { content: "In the room.\n" });
  file = join(root, "Note.md");
  accounted = null;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
});

describe("#fedvuk46: the file as it was when this device left the room", { timeout: 30_000 }, () => {
  it("an untouched file has no changes of its own; one changed since has, from that version", async () => {
    const saved = await readFile(file, "utf8");
    await left().save({ ...page, sessionId: "s1" });
    expect(await left().compare({ ...page, sessionId: "s1" })).toMatchObject({ changed: false });

    await writeFile(file, `${saved}Outside.\n`);
    const since = await left().compare({ ...page, sessionId: "s1" });
    expect(since?.changed).toBe(true);
    expect(text(since?.base)).toBe(saved);
  });

  it("a write by another program after our last save isn't noted as the room's", async () => {
    const saved = await readFile(file);
    accounted = new Uint8Array(saved);
    await writeFile(file, `${saved.toString("utf8")}Outside.\n`);
    await left().save({ ...page, sessionId: "s1" });
    const since = await left().compare({ ...page, sessionId: "s1" });
    expect(since?.changed).toBe(true);
    expect(text(since?.base)).toBe(saved.toString("utf8"));
  });

  it("with nothing known to be in the room, nothing is noted", async () => {
    await writeFile(file, "Outside.\n");
    await left().save({ ...page, sessionId: "s1" });
    expect(await left().compare({ ...page, sessionId: "s1" })).toBeNull();
  });

  it("another room has no such version, and the old note goes", async () => {
    await left().save({ ...page, sessionId: "s1" });
    expect(await readdir(dir)).toHaveLength(1);
    expect(await left().compare({ ...page, sessionId: "s2" })).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("a missing file counts as changed", async () => {
    await left().save({ ...page, sessionId: "s1" });
    await rm(file);
    expect(await left().compare({ ...page, sessionId: "s1" })).toMatchObject({ changed: true });
  });
});
