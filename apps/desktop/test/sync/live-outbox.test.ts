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
