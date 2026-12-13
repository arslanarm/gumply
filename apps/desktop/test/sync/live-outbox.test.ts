import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  deriveFrameKey,
  encodeLivePayload,
  encryptLiveFrame,
  generateVaultKeyBytes,
  LIVE_KIND_Y_UPDATE,
  type LiveSender,
} from "@gumply/sync-crypto";
import { createLiveOutbox, pruneByCounter, type LiveOutboxDeps } from "@gumply/sync-engine/live/live-outbox";
import { pruneByStateVector, serverStateUpdate } from "@gumply/sync-engine/live/live-outbox-prune";

let dir: string;
let frameKey: CryptoKey;
const SENDER: LiveSender = { account: "acct", device: "dev-a" };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-outbox-"));
  frameKey = await deriveFrameKey(generateVaultKeyBytes(), "vault-1");
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function deps(overrides: Partial<LiveOutboxDeps> = {}): LiveOutboxDeps {
  return {
    dir,
    vaultId: "vault-1",
    fileId: "page-1",
    keyForEpoch: async (epoch) => (epoch === 1 ? frameKey : null),
    ...overrides,
  };
}

async function frame(options: { counter: number; body?: Uint8Array; sessionId?: string; device?: string }): Promise<Uint8Array> {
  return encryptLiveFrame({
    frameKey,
    epoch: 1,
    sender: { account: SENDER.account, device: options.device ?? SENDER.device },
    counter: options.counter,
    vaultId: "vault-1",
    fileId: "page-1",
    sessionId: options.sessionId ?? "sess-1",
    kind: LIVE_KIND_Y_UPDATE,
    payload: encodeLivePayload("Laptop", options.body ?? new Uint8Array([options.counter])),
  });
}

describe("persisted encrypted live outbox (L-W1)", () => {
  it("stores the exact frame before send and reloads it across a restart", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "restart.outbox") }));
    const f = await frame({ counter: 3, body: new TextEncoder().encode("local y update") });
    const entry = await outbox.append(f, "sess-1");
    expect(entry.counter).toBe(3);
    expect(entry.sessionId).toBe("sess-1");

    const reopened = createLiveOutbox(deps({ path: join(dir, "restart.outbox") }));
    const { entries, undecryptable } = await reopened.load();
    expect(undecryptable).toBe(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.counter).toBe(3);
    expect(Array.from(entries[0]!.frame)).toEqual(Array.from(f));
    expect(new TextDecoder().decode(entries[0]!.update)).toBe("local y update");
    await reopened.clear();
  });

  it("keeps page text out of the file in the clear", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "secret.outbox") }));
    const secret = "SECRET-PAGE-TEXT-123";
    await outbox.append(await frame({ counter: 0, body: new TextEncoder().encode(secret) }), "sess-1");
    const raw = await readFile(outbox.path(), "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(Buffer.from(secret).toString("base64"));
    await outbox.clear();
  });

  it("drops acknowledged ids and clears on end", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "ack.outbox") }));
    const a = await outbox.append(await frame({ counter: 0 }), "sess-1");
    const b = await outbox.append(await frame({ counter: 1 }), "sess-1");
    await outbox.remove([a.id]);
    const { entries } = await createLiveOutbox(deps({ path: join(dir, "ack.outbox") })).load();
    expect(entries.map((entry) => entry.id)).toEqual([b.id]);
    await outbox.clear();
    await expect(stat(outbox.path())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps an entry it cannot decrypt and reports it (never a silent drop)", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "corrupt.outbox") }));
    await outbox.append(await frame({ counter: 0 }), "sess-1");
    const before = await readFile(outbox.path(), "utf8");
    const wrongKey = await deriveFrameKey(generateVaultKeyBytes(), "vault-1");
    const reader = createLiveOutbox(deps({ path: join(dir, "corrupt.outbox"), keyForEpoch: async () => wrongKey }));
    const { entries, undecryptable } = await reader.load();
    expect(entries).toHaveLength(0);
    expect(undecryptable).toBe(1);
    expect(await readFile(reader.path(), "utf8")).toBe(before);
    await outbox.clear();
  });

  it("reports a missing epoch key as undecryptable", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "missing-key.outbox") }));
    await outbox.append(await frame({ counter: 0 }), "sess-1");
    const reader = createLiveOutbox(deps({ path: join(dir, "missing-key.outbox"), keyForEpoch: async () => null }));
    const { entries, undecryptable } = await reader.load();
    expect(entries).toHaveLength(0);
    expect(undecryptable).toBe(1);
    await outbox.clear();
  });
});

describe("rejoin pruning (L-W1, §15.7 item 10)", () => {
  it("prunes own entries with counter ≤ the highest own replayed counter", async () => {
    const entries = [
      { id: "a", sessionId: "s1", counter: 0 },
      { id: "b", sessionId: "s1", counter: 1 },
      { id: "c", sessionId: "s1", counter: 2 },
      { id: "d", sessionId: "s2", counter: 0 },
    ];
    const replayed = [await frame({ counter: 0 }), await frame({ counter: 1 })];
    expect(pruneByCounter(entries, "s1", SENDER.device, replayed)).toEqual(["a", "b"]);
  });

  it("ignores other devices and other sessions when pruning by counter", async () => {
    const entries = [
      { id: "a", sessionId: "s1", counter: 0 },
      { id: "d", sessionId: "s2", counter: 0 },
    ];
    const replayed = [await frame({ counter: 5, device: "dev-b" })];
    expect(pruneByCounter(entries, "s1", SENDER.device, replayed)).toEqual([]);
  });

  it("prunes entries already contained in the server state (compaction/snapshot case)", () => {
    const base = new Y.Doc();
    base.getText("t").insert(0, "A");
    const serverState = Y.encodeStateAsUpdate(base);

    const contained = new Y.Doc();
    Y.applyUpdate(contained, serverState);
    const containedUpdate = Y.encodeStateAsUpdate(contained);
    contained.destroy();

    const edit = new Y.Doc();
    Y.applyUpdate(edit, serverState);
    edit.getText("t").insert(1, "B");
    const freshUpdate = Y.encodeStateAsUpdate(edit);
    edit.destroy();
    base.destroy();

    expect(
      pruneByStateVector(
        [
          { id: "stored", update: containedUpdate },
          { id: "fresh", update: freshUpdate },
        ],
        serverState,
      ),
    ).toEqual(["stored"]);
  });

  // #k45ep9f4: what a device types while cut off is a chain of deltas, each needing the one before.
  // Probed alone against the server state, each after the first can't be applied (Yjs keeps it
  // pending) and changes nothing, so it read as "stored" and all but the first key were lost.
  it("keeps every key typed while cut off: a chain of updates the server has none of", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "A");
    const serverState = Y.encodeStateAsUpdate(doc);
    const deltas: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => deltas.push(update));
    for (const key of "typed offline") doc.getText("t").insert(doc.getText("t").length, key);
    doc.destroy();
    const entries = deltas.map((update, i) => ({ id: `k${i}`, update }));
    expect(entries.length).toBe(13);
    expect(pruneByStateVector(entries, serverState)).toEqual([]);

    // Once the server has the first keys, only those are stored.
    const withFirst = serverStateUpdate(serverState, deltas.slice(0, 5));
    expect(pruneByStateVector(entries, withFirst)).toEqual(["k0", "k1", "k2", "k3", "k4"]);

    // A gap (an entry lost): what follows it can't be applied yet, and is kept, never "stored".
    const gapped = entries.filter((entry) => entry.id !== "k2");
    expect(pruneByStateVector(gapped, serverState)).toEqual([]);
  });

  // A delete changes no state vector (it is in the delete set, not the clock): a Backspace typed while
  // cut off must not read as stored (review Must).
  it("keeps a delete typed while cut off", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "abc");
    const serverState = Y.encodeStateAsUpdate(doc);
    const deltas: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => deltas.push(update));
    doc.getText("t").delete(2, 1);
    doc.getText("t").insert(2, "X");
    doc.destroy();
    const entries = deltas.map((update, i) => ({ id: `e${i}`, update }));
    expect(pruneByStateVector(entries, serverState)).toEqual([]);

    // Once the server has the delete, it is stored.
    expect(pruneByStateVector(entries, serverStateUpdate(serverState, deltas.slice(0, 1)))).toEqual(["e0"]);

    // A delete of a key whose entry is lost can't be applied yet: kept, never "stored".
    const typo = new Y.Doc();
    Y.applyUpdate(typo, serverState);
    const steps: Uint8Array[] = [];
    typo.on("update", (update: Uint8Array) => steps.push(update));
    typo.getText("t").insert(3, "Y");
    typo.getText("t").delete(3, 1);
    typo.destroy();
    expect(pruneByStateVector([{ id: "deleteOfLost", update: steps[1]! }], serverState)).toEqual([]);
  });

  it("builds the server state from a snapshot plus replayed updates", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "A");
    const snapshot = Y.encodeStateAsUpdate(doc);
    doc.getText("t").insert(1, "B");
    const later = Y.encodeStateAsUpdate(doc);
    doc.destroy();

    const state = serverStateUpdate(snapshot, [later]);
    const probe = new Y.Doc();
    Y.applyUpdate(probe, state);
    expect(probe.getText("t").toString()).toBe("AB");
    probe.destroy();
  });
});

describe("#ew4nn2je: a bounded outbox", () => {
  it("drops one session's entries and keeps the others; with none left, the file goes", async () => {
    const path = join(dir, "sessions.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    await outbox.append(await frame({ counter: 0, sessionId: "sess-old" }), "sess-old");
    await outbox.append(await frame({ counter: 1, sessionId: "sess-new" }), "sess-new");
    await outbox.append(await frame({ counter: 2, sessionId: "sess-old" }), "sess-old");
    await outbox.removeSession("sess-old");
    expect((await outbox.load()).entries.map((entry) => entry.sessionId)).toEqual(["sess-new"]);
    expect(await outbox.size()).toBe(1);
    await outbox.removeSession("sess-new");
    await expect(stat(path)).rejects.toThrow();
    expect(await outbox.size()).toBe(0);
  });

  it("puts one frame in place of several, keeping the rest", async () => {
    const outbox = createLiveOutbox(deps({ path: join(dir, "replace.outbox") }));
    const a = await outbox.append(await frame({ counter: 0 }), "sess-1");
    const b = await outbox.append(await frame({ counter: 1 }), "sess-1");
    const other = await outbox.append(await frame({ counter: 0, sessionId: "sess-2" }), "sess-2");
    const merged = await outbox.replace([a.id, b.id], await frame({ counter: 1, body: new Uint8Array([9, 9]) }), "sess-1");
    expect(merged.counter).toBe(1);
    const { entries } = await outbox.load();
    expect(entries.map((entry) => entry.id).sort()).toEqual([merged.id, other.id].sort());
    expect(Array.from(entries.find((entry) => entry.id === merged.id)!.update)).toEqual([9, 9]);
    await outbox.clear();
  });

  it("saves several sent frames in one write, after what is there, in order; nothing to save writes nothing", async () => {
    const path = join(dir, "many.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    expect(await outbox.appendAll([])).toEqual([]);
    await expect(stat(path)).rejects.toThrow();
    const first = await outbox.append(await frame({ counter: 0 }), "sess-1");
    const added = await outbox.appendAll([
      { frame: await frame({ counter: 1, body: new Uint8Array([1]) }), sessionId: "sess-1" },
      { frame: await frame({ counter: 2, body: new Uint8Array([2]) }), sessionId: "sess-1" },
    ]);
    expect(added.map((entry) => entry.counter)).toEqual([1, 2]);
    const { entries } = await outbox.load();
    expect(entries.map((entry) => entry.id)).toEqual([first.id, ...added.map((entry) => entry.id)]);
    expect(entries.slice(1).map((entry) => Array.from(entry.update))).toEqual([[1], [2]]);
    // A whole-state frame keeps its mark; the others have none.
    const [mark] = await outbox.appendAll([{ frame: await frame({ counter: 3 }), sessionId: "sess-1", full: true }]);
    expect(mark!.full).toBe(true);
    expect((await outbox.load()).entries.map((entry) => entry.full === true)).toEqual([false, false, false, true]);
    await outbox.clear();
  });
});


describe("#5tuxvscu: entries proven to be in the page file (`saved`)", () => {
  it("marks only the ids given, still there, once; the flag survives a reload", async () => {
    const path = join(dir, "saved.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    const a = await outbox.append(await frame({ counter: 1 }), "sess-1");
    const b = await outbox.append(await frame({ counter: 2 }), "sess-1");
    const other = await outbox.append(await frame({ counter: 3, sessionId: "sess-2" }), "sess-2");
    expect(await outbox.ids("sess-1")).toEqual([a.id, b.id]);
    expect(await outbox.markSaved([a.id, "gone"])).toBe(1);
    expect(await outbox.markSaved([a.id])).toBe(0);
    const loaded = (await createLiveOutbox(deps({ path })).load()).entries;
    expect(loaded.map((entry) => [entry.id, entry.saved ?? false])).toEqual([[a.id, true], [b.id, false], [other.id, false]]);
  });

  it("writes nothing when there is nothing to mark", async () => {
    const path = join(dir, "saved-none.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    await outbox.append(await frame({ counter: 1 }), "sess-1");
    const before = (await stat(path)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await outbox.markSaved(["gone"])).toBe(0);
    expect((await stat(path)).mtimeMs).toBe(before);
  });

  it("is an optional field an older reader can skip: the file keeps version 1", async () => {
    const path = join(dir, "saved-format.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    const a = await outbox.append(await frame({ counter: 1 }), "sess-1");
    await outbox.markSaved([a.id]);
    const stored = JSON.parse(await readFile(path, "utf8")) as { version: number; entries: Array<Record<string, unknown>> };
    expect(stored.version).toBe(1);
    expect(stored.entries[0]).toEqual({ id: a.id, sessionId: "sess-1", frame: expect.any(String), saved: true });
  });

  it("a compacted entry is a new one, never marked: what it merges may not all be in the file", async () => {
    const path = join(dir, "saved-compact.outbox");
    const outbox = createLiveOutbox(deps({ path }));
    const a = await outbox.append(await frame({ counter: 1 }), "sess-1");
    const b = await outbox.append(await frame({ counter: 2 }), "sess-1");
    await outbox.markSaved([a.id]);
    await outbox.replace([a.id, b.id], await frame({ counter: 2 }), "sess-1");
    expect((await outbox.load()).entries.map((entry) => entry.saved ?? false)).toEqual([false]);
  });
});
