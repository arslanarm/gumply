/**
 * #rhvuk939: live editing in the browser's Engine Worker. The shared wiring is the desktop's
 * (its own tests cover the sessions); these cover what the Worker adds: which pages may go
 * live, one tab per page (Web Locks), rounds leaving every tab's live pages alone, the page's
 * answers, and that no key ever leaves the Worker.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { encodeLivePayload, encryptLiveFrame, frameKeyFor, generateVaultKeyBytes, importVaultKeyBase, LIVE_KIND_Y_UPDATE } from "@gumply/sync-crypto";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { saveIndex } from "@gumply/sync-engine/local-index";
import type { DeviceSocket } from "@gumply/sync-engine/live/device-socket";
import { decodeLiveMessage, encodeLiveMessage, LIVE_END, LIVE_JOIN, LIVE_JOINED, LIVE_UPDATE } from "@gumply/sync-engine/live/live-wire";
import type { LiveVaultStore } from "@gumply/sync-engine/live/vault-live";
import { BrowserLive, livePageLockName, type LiveLocks } from "../src/engine/sync/live.js";

const VAULT = "vault-1";
const PAGE = "Notes/Plan.md";

/** The room: answers a join with `seed` and records every message type sent. */
class FakeSocket implements DeviceSocket {
  readonly sent: number[] = [];
  seed = true;
  private readonly binary = new Set<(data: Uint8Array) => void>();
  sendBinary(data: Uint8Array): boolean {
    const message = decodeLiveMessage(data);
    this.sent.push(message.type);
    if (message.type === LIVE_JOIN) {
      const fileId = (message.header as { fileId?: string }).fileId ?? "";
      const joined = encodeLiveMessage(LIVE_JOINED, { vault: VAULT, fileId, sessionId: "s1", seed: this.seed, baseIndex: 0, updates: [], snapshot: null });
      queueMicrotask(() => { for (const listener of this.binary) listener(joined); });
    }
    return true;
  }
  onBinary(listener: (data: Uint8Array) => void): () => void {
    this.binary.add(listener);
    return () => this.binary.delete(listener);
  }
  onOpen(): () => void { return () => undefined; }
  onDown(): () => void { return () => undefined; }
  onStop(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  isOpen(): boolean { return true; }
  drop(): void {}
  stop(): void {}
}

/** Web Locks shared by the "tabs" of one browser. */
class FakeLocks implements LiveLocks {
  readonly held = new Set<string>();
  async request(name: string, _options: { ifAvailable: true }, callback: (lock: unknown) => Promise<void>): Promise<unknown> {
    if (this.held.has(name)) return callback(null);
    this.held.add(name);
    try {
      return await callback({ name });
    } finally {
      this.held.delete(name);
    }
  }
  async query(): Promise<{ held: Array<{ name: string }> }> {
    return { held: [...this.held].map((name) => ({ name })) };
  }
}

const store: LiveVaultStore = {
  readWithOwnHash: async () => null,
  versionOfBytes: async () => null,
  contentHash: () => "h",
  saveLiveVersion: async () => false,
  syncWrite: async () => undefined,
  syncWriteConflictCopy: async () => undefined,
};

const flush = async () => {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

let dir: string;
let bindingDir: string;
let rawKey: Uint8Array;
let vaultKey: CryptoKey;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "browser-live-"));
  bindingDir = join(dir, "binding");
  await mkdir(bindingDir, { recursive: true });
  await saveIndex(join(bindingDir, "index.json"), {
    v: 1,
    head: { seq: 7, frameHash: "h" } as never,
    rows: [
      { fileId: "f-plan", path: PAGE, localPath: PAGE, kind: "page", base: "b", blobId: "x", epoch: 1 },
      { fileId: "f-board", path: "Board.board", localPath: "Board.board", kind: "board", base: "b", blobId: "y", epoch: 1 },
    ],
  });
  rawKey = generateVaultKeyBytes();
  vaultKey = await importVaultKeyBase(rawKey);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function tab(options: { socket?: FakeSocket; locks?: LiveLocks | null; readOnly?: () => boolean; posted?: unknown[]; answer?: boolean; runRound?: () => Promise<void>; store?: LiveVaultStore; answerWith?: (ask: { kind?: string; request?: { mode?: string } }) => unknown } = {}) {
  const socket = options.socket ?? new FakeSocket();
  const posted = options.posted ?? [];
  let rounds = 0;
  const live = new BrowserLive({
    socket,
    identity: { account: "acc", device: "dev", deviceName: "Browser" },
    vaultId: VAULT,
    bindingDir,
    root: join(dir, "vault"),
    liveDir: join(dir, "live"),
    vaultKeys: new Map([[1, vaultKey]]),
    epoch: 1,
    readOnly: options.readOnly ?? (() => false),
    store: options.store ?? store,
    runRound: async () => { rounds += 1; await options.runRound?.(); },
    post: (message) => posted.push(message),
    locks: options.locks === undefined ? new FakeLocks() : options.locks,
  });
  // The page answers every ask at once (its autosave has nothing pending, nothing to map).
  const answering = setInterval(() => {
    if (options.answer === false) return;
    for (const message of posted) {
      const ask = message as { type?: string; id?: number; answered?: boolean };
      if (ask.type === "live-ask" && !ask.answered) {
        ask.answered = true;
        live.answer(ask.id!, options.answerWith ? options.answerWith(ask as never) : undefined);
      }
    }
  }, 1);
  return { live, socket, posted, get rounds() { return rounds; }, done: async () => { clearInterval(answering); await live.close(); } };
}

const liveEvents = (posted: unknown[]) =>
  posted.flatMap((message) => {
    const state = (message as { type?: string; state?: { kind?: string; event?: string } }).state;
    return (message as { type?: string }).type === "sync-state" && state?.kind === "live" ? [state.event] : [];
  });

describe("live editing in the browser Worker (#rhvuk939)", () => {
  it("joins a synced page's room on the Worker's socket and tells the page", async () => {
    const one = tab();
    const result = await one.live.command("sync.live.open", { path: PAGE });
    expect(result).toEqual({ sessionId: "s1", role: "seed" });
    expect(one.socket.sent).toContain(LIVE_JOIN);
    // The round before the join: the page is synced first, as on the desktop.
    expect(one.rounds).toBeGreaterThanOrEqual(1);
    expect(liveEvents(one.posted)).toContain("joined");
    await one.done();
  });

  it("refuses a file sync doesn't know as a page, before any join", async () => {
    const one = tab();
    await expect(one.live.command("sync.live.open", { path: "Unknown.md" })).rejects.toMatchObject({ code: "not_live" });
    await expect(one.live.command("sync.live.open", { path: "Board.board" })).rejects.toMatchObject({ code: "not_live" });
    await expect(one.live.command("sync.live.open", { path: "" })).rejects.toMatchObject({ code: "not_live" });
    expect(one.socket.sent).toEqual([]);
    await one.done();
  });

  it("refuses a page held back from a reader's time, for an editor", async () => {
    await writeFile(join(bindingDir, "state.json"), JSON.stringify({ v: 1, status: "running", heldBack: [{ path: PAGE, action: "upload" }] }));
    const one = tab();
    await expect(one.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "not_live" });
    expect(one.socket.sent).toEqual([]);
    await one.done();
  });

  it("treats an unknown role as read-only: a reader never seeds", async () => {
    const one = tab({ readOnly: () => { throw new Error("no role"); } });
    // The room asks this device to seed; a reader may not, so there is no session.
    await expect(one.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "no_session" });
    await one.done();
  });

  it("has a page live in one tab at a time; the other keeps a normal page", async () => {
    const locks = new FakeLocks();
    const first = tab({ locks });
    const second = tab({ locks });
    await first.live.command("sync.live.open", { path: PAGE });
    expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(true);
    await expect(second.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "live_elsewhere" });
    expect(second.socket.sent).toEqual([]);
    // Closed and let go in the first tab: the second may have it live now.
    await first.live.command("sync.live.close", { path: PAGE });
    await vi.waitFor(() => expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(false), { timeout: 4_000 });
    await expect(second.live.command("sync.live.open", { path: PAGE })).resolves.toMatchObject({ sessionId: "s1" });
    await first.done();
    await second.done();
  });

  it("lets go of the page when the open fails", async () => {
    const locks = new FakeLocks();
    const one = tab({ locks, readOnly: () => true });
    await expect(one.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "no_session" });
    expect(locks.held.size).toBe(0);
    await one.done();
  });

  it("#2cfkvgw7: keeps the room a closed page reported, for this tab's rounds", async () => {
    const one = tab();
    await one.live.command("sync.live.open", { path: PAGE });
    const hash = "c".repeat(64);
    await one.live.command("sync.live.close", { path: PAGE, left: { v: 1, sv: "AA==", hash } });
    expect(one.live.liveRooms.get(PAGE)).toMatchObject({ sv: new Uint8Array([0]), hash });
    expect(one.live.liveRooms.get("Other.md")).toBeUndefined();
    // One commit of the page takes it.
    expect(one.live.liveRooms.take(PAGE)?.hash).toBe(hash);
    expect(one.live.liveRooms.get(PAGE)).toBeUndefined();
    await one.live.command("sync.live.open", { path: PAGE });
    await one.live.command("sync.live.close", { path: PAGE, left: { v: 1, sv: "AA==", hash } });
    // A close with a report that isn't well formed leaves none.
    await one.live.command("sync.live.open", { path: PAGE });
    await one.live.command("sync.live.close", { path: PAGE, left: { v: 1, sv: "AA==", hash: "x" } });
    expect(one.live.liveRooms.get(PAGE)).toBeUndefined();
    await one.done();
  });

  it("keeps the page through a reopen in the same tab", async () => {
    const locks = new FakeLocks();
    const one = tab({ locks });
    await one.live.command("sync.live.open", { path: PAGE });
    await one.live.command("sync.live.open", { path: PAGE });
    expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(true);
    await one.done();
    expect(locks.held.size).toBe(0);
  });

  it("has rounds leave alone the pages live in any tab of this vault", async () => {
    const locks = new FakeLocks();
    const one = tab({ locks });
    const other = tab({ locks });
    await other.live.command("sync.live.open", { path: PAGE });
    // Another vault's live page is not this vault's business.
    void locks.request(livePageLockName("vault-2", "Other.md"), { ifAvailable: true }, () => new Promise(() => undefined));
    expect([...(await one.live.excludedPaths())]).toEqual([PAGE]);
    expect([...one.live.heldPaths()]).toEqual([]);
    expect([...other.live.heldPaths()]).toEqual([PAGE]);
    await one.done();
    await other.done();
  });

  it("lets go of the page when a reopen fails", async () => {
    const locks = new FakeLocks();
    let reader = false;
    const one = tab({ locks, readOnly: () => reader });
    await one.live.command("sync.live.open", { path: PAGE });
    // Now only a reader: the room asks this device to seed, so the reopen is refused, and the
    // session it replaced is gone too.
    reader = true;
    await expect(one.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "no_session" });
    await vi.waitFor(() => expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(false), { timeout: 4_000 });
    expect([...one.live.heldPaths()]).toEqual([]);
    await one.done();
  });

  it("works without Web Locks (one tab)", async () => {
    const one = tab({ locks: null });
    await expect(one.live.command("sync.live.open", { path: PAGE })).resolves.toMatchObject({ sessionId: "s1" });
    expect([...(await one.live.excludedPaths())]).toEqual([PAGE]);
    await one.done();
  });

  it("asks the page and waits for its answer", async () => {
    const posted: unknown[] = [];
    const one = tab({ posted });
    await one.live.command("sync.live.open", { path: PAGE });
    // Closing as the last editor flushes the autosave first: an ask the page answers.
    await one.live.command("sync.live.close", { path: PAGE });
    await vi.waitFor(() => expect(posted.some((message) => (message as { type?: string }).type === "live-ask")).toBe(true), { timeout: 4_000 });
    const asks = posted.filter((message) => (message as { type?: string }).type === "live-ask");
    expect(asks.every((ask) => ["flush", "map"].includes((ask as { kind?: string }).kind ?? ""))).toBe(true);
    await one.done();
  });

  it("keeps the page from other tabs until its last save has landed", async () => {
    const locks = new FakeLocks();
    const posted: unknown[] = [];
    const one = tab({ locks, posted, answer: false });
    await one.live.command("sync.live.open", { path: PAGE });
    await one.live.command("sync.live.close", { path: PAGE });
    // Wait for the close's autosave flush ask, not a fixed number of turns: under load the
    // session's turn can come later. The page hasn't answered yet, so it is still this tab's.
    let flushAsk: { type?: string; id?: number; kind?: string } | undefined;
    await vi.waitFor(() => {
      flushAsk = posted.find((message) => {
        const ask = message as { type?: string; kind?: string };
        return ask.type === "live-ask" && ask.kind === "flush";
      }) as { type?: string; id?: number; kind?: string } | undefined;
      expect(flushAsk).toBeDefined();
    }, { timeout: 4_000 });
    expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(true);
    expect([...one.live.heldPaths()]).toEqual([PAGE]);
    one.live.answer(flushAsk!.id!, undefined);
    await vi.waitFor(() => expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(false), { timeout: 4_000 });
    expect([...one.live.heldPaths()]).toEqual([]);
    await one.done();
  });

  it("keeps the page from other tabs until the last editor's end commit is done", async () => {
    const locks = new FakeLocks();
    let unblock: () => void = () => undefined;
    let blocked = false;
    const first = tab({
      locks,
      // The first round (before the join) runs; the end commit's round waits.
      runRound: async () => {
        if (!blocked) return;
        await new Promise<void>((resolve) => { unblock = resolve; });
      },
    });
    const second = tab({ locks });
    await first.live.command("sync.live.open", { path: PAGE });
    // An edit here makes this tab the last editor: closing ends the room with a commit.
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "typed");
    await first.live.command("sync.live.update", { path: PAGE, bytes: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") });
    // The update is sent (and this tab the last editor) before the close below.
    await vi.waitFor(() => expect(first.socket.sent).toContain(LIVE_UPDATE), { timeout: 4_000 });
    blocked = true;
    await first.live.command("sync.live.close", { path: PAGE });
    // Let go of the rounds, so the end commit takes the page, but still in the room.
    await vi.waitFor(() => expect([...first.live.heldPaths()]).toEqual([]), { timeout: 4_000 });
    expect([...(await first.live.excludedPaths())]).toEqual([]);
    await expect(second.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "live_elsewhere" });
    expect(second.socket.sent).toEqual([]);
    // To the other tab, the page is still live here: its rounds leave it alone.
    expect([...(await second.live.excludedPaths())]).toEqual([PAGE]);
    unblock();
    // #ycdhw2ag: the end waits for pending saves (a queued outbox write), which can take longer
    // than a fixed number of turns under load: wait for the end itself.
    await vi.waitFor(() => expect(first.socket.sent).toContain(LIVE_END), { timeout: 4_000 });
    // Out of the room after its end: then the page is the other tab's.
    await vi.waitFor(() => expect(locks.held.has(livePageLockName(VAULT, PAGE))).toBe(false), { timeout: 4_000 });
    await expect(second.live.command("sync.live.open", { path: PAGE })).resolves.toMatchObject({ sessionId: "s1" });
    await first.done();
    await second.done();
  }, 10_000);

  it("settles a pending ask when the Worker's sync stops", async () => {
    const one = tab({ answer: false });
    const pending = (one.live as unknown as { ask: (kind: string, request?: unknown) => Promise<unknown> }).ask("map", { mode: "join", pageId: PAGE });
    await one.done();
    await expect(pending).resolves.toBeUndefined();
  });

  it("never posts a key to the page", async () => {
    const posted: unknown[] = [];
    const one = tab({ posted });
    await one.live.command("sync.live.open", { path: PAGE });
    await one.live.command("sync.live.update", { path: PAGE, bytes: "AAA=" });
    await one.live.command("sync.live.close", { path: PAGE });
    await flush();
    const raw = Buffer.from(rawKey).toString("base64");
    const seen = new Set<unknown>();
    const walk = (value: unknown): void => {
      if (value === null || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      expect(value).not.toBeInstanceOf(CryptoKey);
      if (value instanceof Uint8Array) expect(Buffer.from(value).toString("base64")).not.toBe(raw);
      for (const inner of Object.values(value)) walk(inner);
    };
    expect(posted.length).toBeGreaterThan(0);
    for (const message of posted) walk(message);
    expect(JSON.stringify(posted)).not.toContain(raw);
    await one.done();
  });

  it("#n44wbb6y: takes the page's live code without an error (the page's console has it already)", async () => {
    const one = tab();
    await expect(one.live.command("sync.live.log", { code: "live_wait_gave_up:open=done:joined=1" })).resolves.toEqual({ ok: true });
    await one.done();
  });

  describe("#5tuxvscu: what was typed in an earlier room the room never stored is kept as a copy on the next join", () => {
    const earlierEntry = async () => {
      const frameKey = await frameKeyFor(vaultKey, VAULT);
      const payload = (() => { const doc = new Y.Doc(); doc.getXmlFragment("prosemirror").insert(0, [new Y.XmlText("typed offline")]); return Y.encodeStateAsUpdate(doc); })();
      const frame = await encryptLiveFrame({ frameKey, epoch: 1, sender: { account: "acc", device: "dev" }, counter: 0, vaultId: VAULT, fileId: "f-plan", sessionId: "an-earlier-room", kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("Browser", payload) });
      const outbox = createLiveOutbox({ dir: join(dir, "live"), vaultId: VAULT, fileId: "f-plan", keyForEpoch: async () => frameKey });
      await outbox.append(frame, "an-earlier-room");
      return outbox;
    };
    const copying = () => {
      const copies: Array<{ path: string; text: string }> = [];
      const recording: LiveVaultStore = { ...store, syncWriteConflictCopy: async (path, bytes) => { copies.push({ path, text: new TextDecoder().decode(bytes) }); } };
      return { copies, recording };
    };

    it("the page says the room's text; main writes it beside the page and the entry goes", async () => {
      const outbox = await earlierEntry();
      const { copies, recording } = copying();
      const asked: string[] = [];
      const one = tab({
        store: recording,
        answerWith: (ask) => {
          if (ask.kind === "map" && ask.request?.mode) asked.push(ask.request.mode);
          return ask.request?.mode === "kept" ? { mapped: true, text: "typed offline\n" } : undefined;
        },
      });
      await one.live.command("sync.live.open", { path: PAGE });
      expect(asked).toContain("kept");
      expect(copies).toHaveLength(1);
      expect(copies[0]!.path.startsWith("Notes/Plan (Gumply sync conflict ")).toBe(true);
      expect(copies[0]!.text).toBe("typed offline\n");
      expect(liveEvents(one.posted)).toContain("diverged");
      // #wwhkyrpt: the prune write no longer holds the join; wait for the outbox file, not the event.
      await expect.poll(async () => (await outbox.load()).entries.map((entry) => entry.sessionId)).not.toContain("an-earlier-room");
      await one.done();
    });

    it("no page to say the text: nothing is written and the entry stays for the next join", async () => {
      const outbox = await earlierEntry();
      const { copies, recording } = copying();
      const one = tab({ store: recording });
      await one.live.command("sync.live.open", { path: PAGE });
      expect(copies).toEqual([]);
      expect((await outbox.load()).entries.map((entry) => entry.sessionId)).toContain("an-earlier-room");
      await one.done();
    });
  });

  it("#kzkvfbg7: a live page another device moved follows at once: held by its new name in every tab, the page takes the properties", async () => {
    const locks = new FakeLocks();
    const posted: unknown[] = [];
    const one = tab({ locks, posted, answerWith: (ask) => (ask.request?.mode === "outside" ? { mapped: true } : undefined) });
    const other = tab({ locks });
    await one.live.command("sync.live.open", { path: PAGE });
    const before = new TextEncoder().encode("---\ntitle: Plan\n---\n\nText.\n");
    const after = new TextEncoder().encode("---\ntitle: Renamed\n---\n\nText.\n");
    await one.live.liveMove({ from: PAGE, to: "Notes/Renamed.md" }, async () => ({ before, after }));
    expect([...one.live.heldPaths()]).toEqual(["Notes/Renamed.md"]);
    await vi.waitFor(async () => expect([...(await other.live.excludedPaths())]).toContain("Notes/Renamed.md"));
    // The page is asked under the path its editor opened, with only the properties changed.
    const map = posted.map((message) => (message as { kind?: string; request?: { mode?: string; pageId?: string; base?: string; text?: string } }))
      .find((ask) => ask.kind === "map" && ask.request?.mode === "outside")?.request;
    expect(map).toMatchObject({ pageId: PAGE, base: "---\ntitle: Plan\n---\n\nText.\n", text: "---\ntitle: Renamed\n---\n\nText.\n", frontmatter: "---\ntitle: Plan\n---\n" });
    // A move that fails puts the session back under the old name.
    await expect(one.live.liveMove({ from: "Notes/Renamed.md", to: "Notes/Again.md" }, async () => { throw Object.assign(new Error("x"), { code: "EEXIST" }); }))
      .rejects.toMatchObject({ code: "EEXIST" });
    expect([...one.live.heldPaths()]).toEqual(["Notes/Renamed.md"]);
    // A page no session has here isn't moved by the session.
    let applied = false;
    await expect(other.live.liveMove({ from: PAGE, to: "Notes/Elsewhere.md" }, async () => { applied = true; return null; })).rejects.toMatchObject({ code: "no_session" });
    expect(applied).toBe(false);
    await one.done();
    await other.done();
  });

  it("refuses commands once closed", async () => {
    const one = tab();
    await one.done();
    await expect(one.live.command("sync.live.open", { path: PAGE })).rejects.toMatchObject({ code: "not_ready" });
  });
});
