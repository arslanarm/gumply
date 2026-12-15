import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { deriveFrameKey, encodeLivePayload, encryptLiveFrame, generateVaultKeyBytes, LIVE_KIND_Y_UPDATE } from "@gumply/sync-crypto";
import type { DeviceSocket } from "../../src/sync/device-socket.js";
import { createLiveOutbox, type LiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { createLiveBridge, type LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";
import { decodeLiveMessage, encodeLiveMessage, LIVE_AWARENESS, LIVE_END, LIVE_ENDED, LIVE_ERROR, LIVE_JOIN, LIVE_JOINED, LIVE_LEAVE, LIVE_SNAPSHOT, LIVE_UPDATE, LIVE_UPDATE_OUT } from "@gumply/sync-engine/live/live-wire";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
/**
 * #7iad9fh7: wait for what must happen, never for a fixed time (frames are encrypted and written to
 * the outbox first, which is slow under load). A fixed sleep stays only where something must not happen.
 * #5tp3jgi6: a state wait is driven by the test's own callbacks, with no time limit of its own:
 * the test's timeout is the only bound, so a slow machine fails only if the state never comes.
 * Call `changed()` whenever a value the wait reads is updated.
 */
const tracker = () => {
  const listeners = new Set<() => void>();
  const when = <T>(read: () => T | Promise<T>, ok: (value: T) => boolean): Promise<T> =>
    new Promise<T>((resolve) => {
      let settled = false;
      const check = (): void => {
        if (settled) return;
        void Promise.resolve(read()).then((value) => {
          if (settled || !ok(value)) return;
          settled = true;
          listeners.delete(check);
          resolve(value);
        });
      };
      listeners.add(check);
      check();
    });
  const changed = (): void => { for (const listener of [...listeners]) listener(); };
  return { when, changed };
};
/** Let pending microtasks (and promises resolved from them) run without waiting for a fixed time. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** A peer's text reached the page: as `reset` when it was the room's first, else as `update`. */
const applied = (events: LiveBridgeEvent[]) => events.filter((event) => event.event === "update" || event.event === "reset");
// #8f59xcxa: when this device is done with a session, main learns which other devices took
// part, by the names their decrypted frames carried, and saves a "Live with" History version.
const peerUpdate = async (frameKey: CryptoKey, counter: number, name: string, sender = { account: "acct-b", device: "dev-b" }) => {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, `from ${name}`);
  const frame = await encryptLiveFrame({
    frameKey,
    epoch: 1,
    sender,
    counter,
    vaultId: "v",
    fileId: "f",
    sessionId: "s1",
    kind: LIVE_KIND_Y_UPDATE,
    payload: encodeLivePayload(name, Y.encodeStateAsUpdate(doc)),
  });
  return encodeLiveMessage(LIVE_UPDATE_OUT, { vault: "v", sessionId: "s1", index: counter }, frame);
};

class FakeSocket implements DeviceSocket {
  readonly sent: number[] = [];
  readonly headers: Array<Record<string, unknown>> = [];
  rejectJoin = false;
  seedRole = true;
  updates: string[] = [];
  /** #4qkzg8zp: the connection is up; a send while it's down goes nowhere. */
  up = true;
  /** The server never answers a join (a lost reply, or a server that hangs). */
  silent = false;
  /** #k45ep9f4: the answer to a rejoin (a join naming its session), as the server's `live.error`. */
  rejoinError: { error: string; status: number } | null = null;
  private binary = new Set<(data: Uint8Array) => void>();
  private sentWaiters: Array<{ type: number; count: number; resolve: () => void }> = [];
  /** #agr5un7e: resolves once `count` messages of this type are sent, however long that takes. */
  whenSent(type: number, count = 1): Promise<void> {
    if (this.sent.filter((sent) => sent === type).length >= count) return Promise.resolve();
    return new Promise((resolve) => this.sentWaiters.push({ type, count, resolve }));
  }
  sendBinary(data: Uint8Array): boolean {
    if (!this.up) return false;
    const message = decodeLiveMessage(data);
    this.sent.push(message.type);
    const count = this.sent.filter((sent) => sent === message.type).length;
    this.sentWaiters = this.sentWaiters.filter((waiter) => {
      if (waiter.type !== message.type || waiter.count > count) return true;
      waiter.resolve();
      return false;
    });
    this.headers.push(message.header);
    if (message.type === LIVE_JOIN) {
      const { id, fileId, sessionId } = message.header as { id?: string; fileId?: string; sessionId?: string };
      queueMicrotask(() => {
        if (this.silent) return;
        if (sessionId && this.rejoinError) {
          const error = encodeLiveMessage(LIVE_ERROR, { ...this.rejoinError, type: LIVE_JOIN, sessionId, id });
          for (const listener of this.binary) listener(error);
          return;
        }
        if (this.rejectJoin) {
          const error = encodeLiveMessage(LIVE_ERROR, { status: 403, error: "bad_live_frame", type: LIVE_JOIN, id });
          for (const listener of this.binary) listener(error);
          return;
        }
        const joined = encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId, sessionId: "s1", seed: this.seedRole, baseIndex: 0, updates: this.updates, snapshot: null });
        for (const listener of this.binary) listener(joined);
      });
    }
    return true;
  }
  onBinary(l: (d: Uint8Array) => void): () => void { this.binary.add(l); return () => this.binary.delete(l); }
  /** Deliver a server → client message (a peer's relayed frame, `ended`, …). */
  deliver(data: Uint8Array): void { for (const listener of this.binary) listener(data); }
  private downs = new Set<() => void>();
  private opens = new Set<(reconnected: boolean) => void>();
  onOpen(l: (reconnected: boolean) => void): () => void { this.opens.add(l); return () => this.opens.delete(l); }
  onDown(l: () => void): () => void { this.downs.add(l); return () => this.downs.delete(l); }
  emitDown(): void { for (const l of this.downs) l(); }
  emitOpen(reconnected: boolean): void { for (const l of this.opens) l(reconnected); }
  onStop(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  isOpen(): boolean { return this.up; }
  drop(): void {}
  stop(): void {}
}

let dir: string;
let key: CryptoKey;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-live-bridge-"));
  key = await deriveFrameKey(generateVaultKeyBytes(), "v");
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("#5tuxvscu: the bridge says when live editing can open", () => {
  const make = (socket: FakeSocket, events: LiveBridgeEvent[]) =>
    createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => events.push(event),
    });
  const readies = (events: LiveBridgeEvent[]) => events.filter((event) => event.event === "ready");

  it("at once when it starts with its socket open, and on every open after", () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    make(socket, events);
    expect(readies(events)).toEqual([{ kind: "live", event: "ready" }]);
    socket.emitOpen(true);
    expect(readies(events)).toHaveLength(2);
  });

  it("started with its socket down: not before the socket opens, then on its first open too", () => {
    const socket = new FakeSocket();
    socket.up = false;
    const events: LiveBridgeEvent[] = [];
    make(socket, events);
    expect(readies(events)).toEqual([]);
    socket.up = true;
    socket.emitOpen(false);
    expect(readies(events)).toEqual([{ kind: "live", event: "ready" }]);
  });
});

describe("main-side live bridge transport (L-W1 §15.3.2)", () => {
  it("open returns role seed, local update/awareness become frames, close emits closed", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
    });

    const opened = await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    expect(opened).toEqual({ sessionId: "s1", role: "seed" });
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "joined", role: "seed" });

    // The renderer's first update is the seed (allowed before/at joined); then awareness.
    bridge.update("Note.md", b64(new Uint8Array([1, 2, 3])));
    bridge.awareness("Note.md", b64(new Uint8Array([9])));
    await Promise.all([socket.whenSent(LIVE_UPDATE), socket.whenSent(LIVE_AWARENESS)]);

    // L-U2: the shared socket dropping/returning is surfaced per open session.
    socket.emitDown();
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "offline" });
    socket.emitOpen(true);
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "online" });

    bridge.close("Note.md");
    // This device made the last edit, so the last-close path ends the session (L-W2).
    await Promise.all([
      socket.whenSent(LIVE_END),
      state.when(() => events, (list) => list.some((event) => event.event === "closed" && event.path === "Note.md")),
    ]);
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "closed" });
  }, 10000);

  it("a read member never gets seed: a seed-role open is refused without sending a seed", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => events.push(event),
    });
    await expect(bridge.open({ path: "Note.md", fileId: "f2", readOnly: true })).rejects.toMatchObject({ code: "no_session" });
    expect(socket.sent).not.toContain(LIVE_UPDATE);
    expect(events).not.toContainEqual(expect.objectContaining({ event: "joined", role: "seed" }));
  }, 10000);

  it("a refused read-member open marks no live page", async () => {
    const socket = new FakeSocket();
    const opened: string[] = [];
    const closed: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageOpen: (path) => opened.push(path),
      onPageClose: (path) => closed.push(path),
    });
    await expect(bridge.open({ path: "Note.md", fileId: "f", readOnly: true })).rejects.toMatchObject({ code: "no_session" });
    expect(opened).toEqual([]);
  }, 10000);

  it("a rejecting start marks no live page (no stale exclusion)", async () => {
    const socket = new FakeSocket();
    socket.rejectJoin = true;
    const opened: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageOpen: (path) => opened.push(path),
    });
    await expect(bridge.open({ path: "Note.md", fileId: "f", readOnly: false })).rejects.toMatchObject({ code: "bad_live_frame", refused: true });
    expect(opened).toEqual([]);
  }, 10000);

  it("a read session is receive-only on the device (no update/awareness sent)", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false; // a bind join into an existing room
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
    });
    const opened = await bridge.open({ path: "Note.md", fileId: "f-read", readOnly: true });
    expect(opened.role).toBe("bind");
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.awareness("Note.md", b64(new Uint8Array([2])));
    await nextTurn();
    expect(socket.sent).not.toContain(LIVE_UPDATE);
    expect(socket.sent).not.toContain(LIVE_AWARENESS);
    bridge.close("Note.md");
  }, 10000);

  it("ends after idle and the end commit runs with the page released first (Must 2)", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const state = tracker();
    const record = (step: string) => { order.push(step); state.changed(); };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      endIdleMs: 40,
      onPageOpen: (path) => record(`open:${path}`),
      onPageClose: (path) => record(`close:${path}`),
      flush: async () => { record("flush"); },
      commit: async () => {
        record("commit");
        return { seq: 7 };
      },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1, 2, 3])));
    await Promise.all([
      state.when(() => order, (steps) => steps.includes("close:Note.md") && steps.includes("flush") && steps.includes("commit")),
      socket.whenSent(LIVE_END),
    ]);
    // The page is released before the commit round, so the round can include it.
    expect(order.indexOf("close:Note.md")).toBeLessThan(order.indexOf("commit"));
    expect(socket.sent).toContain(LIVE_END);
  }, 10000);


  it("no command or event carries a key-like field (L-W1-4)", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.awareness("Note.md", b64(new Uint8Array([2])));
    bridge.close("Note.md");
    await state.when(() => events, (list) => list.some((event) => event.event === "closed"));
    const keyLike = /key|token|secret|private|passphrase/i;
    for (const event of events) for (const field of Object.keys(event)) expect(field).not.toMatch(keyLike);
    for (const header of socket.headers) for (const field of Object.keys(header)) expect(field).not.toMatch(keyLike);
  });

  it("the last editor's close ends at once; a read member does not (L-W2 last close)", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageClose: (path) => order.push(`close:${path}`),
      flush: async () => { order.push("flush"); },
      commit: async () => { order.push("commit"); return { seq: 5 }; },
    });
    await bridge.open({ path: "Note.md", fileId: "f-close", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.close("Note.md");
    await socket.whenSent(LIVE_END);
    expect(order.indexOf("close:Note.md")).toBeLessThan(order.indexOf("commit"));

    // A read member's close never ends the room.
    const readSocket = new FakeSocket();
    readSocket.seedRole = false;
    const readBridge = createLiveBridge({
      socket: readSocket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      commit: async () => ({ seq: 5 }),
    });
    await readBridge.open({ path: "Note.md", fileId: "f-read-close", readOnly: true });
    readBridge.close("Note.md");
    // The read member's session stopped (sent its leave); it never ends the room.
    await readSocket.whenSent(LIVE_LEAVE);
    expect(readSocket.sent).not.toContain(LIVE_END);
  });

  it("a failed last-close end falls back to a normal close (Must 2)", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const record = (step: string) => { order.push(step); state.changed(); };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      onPageOpen: () => record("open"),
      onPageClose: () => record("close"),
      log: (code) => record(`log:${code}`),
      commit: async () => { throw new Error("offline"); },
    });
    await bridge.open({ path: "Note.md", fileId: "f-fail", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.close("Note.md");
    await state.when(() => order, (steps) => steps.includes("log:live_close_end_failed") && steps.at(-1) === "close");
    expect(order.filter((step) => step === "open")).toHaveLength(order.filter((step) => step === "close").length);
    expect(order[order.length - 1]).toBe("close");
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "closed" });
  });

  // #aa4fgpva: rounds put off the changes to a held page, so leaving it starts one.
  for (const how of ["the room ends", "the page closes"] as const) {
    it(`when ${how}, the page is saved, released, then synced`, async () => {
      const socket = new FakeSocket();
      const order: string[] = [];
      const state = tracker();
      const record = (step: string) => { order.push(step); state.changed(); };
      let flushed = (): void => undefined;
      const bridge = createLiveBridge({
        socket,
        identity: { account: "a", device: "d", deviceName: "A" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
        // The window closes its live page when it hears the room ended (#78f6j9t9).
        emit: (event) => { if (event.event === "ended") queueMicrotask(() => bridge.close("Note.md")); },
        onPageClose: (path) => record(`release:${path}`),
        flush: () => { record("flush"); return new Promise((resolve) => { flushed = resolve; }); },
        commit: async () => { record("commit"); return { seq: 5 }; },
        onReleased: () => { record("round"); },
      });
      await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
      if (how === "the room ends") socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", fileId: "f", sessionId: "s1", seq: 5 }));
      else bridge.close("Note.md"); // nothing typed here, so this device makes no end commit
      await state.when(() => order, (steps) => steps.length === 1);
      expect(order).toEqual(["flush"]);
      flushed();
      await state.when(() => order, (steps) => steps.length === 3);
      expect(order).toEqual(["flush", "release:Note.md", "round"]);
    }, 10000);
  }

  // #fedvuk46: what the file held on leaving is noted after the last save, and before the page is
  // released: a round may then bring in changes the room doesn't have.
  for (const how of ["leaves", "ends", "quits", "room ended"] as const) {
    it(`notes what the file holds when a page is left (${how})`, async () => {
      const socket = new FakeSocket();
      const order: string[] = [];
      // #agr5un7e: awaited, not polled with a time limit: a loaded machine took more than
      // vi.waitFor's 1 s to save, note, release and start the round.
      let roundStarted!: () => void;
      const round = new Promise<void>((resolve) => { roundStarted = resolve; });
      const bridge = createLiveBridge({
        socket,
        identity: { account: "a", device: "d", deviceName: "A" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: () => createLiveOutbox({ dir, vaultId: "v", fileId: `left-${how}`, keyForEpoch: async () => key }),
        emit: () => undefined,
        onPageClose: () => order.push("release"),
        onLeft: async ({ path, fileId, sessionId }) => {
          order.push(`note:${path}:${fileId}:${sessionId}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push("noted");
        },
        flush: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push("flush");
        },
        commit: async () => { order.push("commit"); return { seq: 5 }; },
        onReleased: () => { order.push("round"); roundStarted(); },
      });
      await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
      const note = ["note:Note.md:f:s1", "noted"];
      if (how === "leaves") {
        bridge.close("Note.md");
        await round;
        expect(order).toEqual(["flush", ...note, "release", "round"]);
      } else if (how === "ends") {
        bridge.update("Note.md", b64(Y.encodeStateAsUpdate(new Y.Doc())));
        bridge.close("Note.md");
        await socket.whenSent(LIVE_END);
        expect(order).toEqual(["flush", ...note, "release", "commit"]);
      } else if (how === "quits") {
        await bridge.closeAll();
        // Asked while the page is still held, and done before the app goes on quitting.
        expect(order).toEqual([note[0], "release", "noted"]);
      } else {
        socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", fileId: "f", sessionId: "s1", seq: 5 }));
        // The window closes its live page when it hears the room ended (#78f6j9t9).
        bridge.close("Note.md");
        await round;
        expect(order).toEqual(["flush", "release", "round"]);
      }
    }, 10000);
  }

  // A room with a text in it, so a joiner's file is compared with it.
  const joinedWithText = async (): Promise<FakeSocket> => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "room");
    const frame = await encryptLiveFrame({
      frameKey: key, epoch: 1, sender: { account: "acct-b", device: "dev-b" }, counter: 0, vaultId: "v", fileId: "f", sessionId: "s1",
      kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("B", Y.encodeStateAsUpdate(doc)),
    });
    socket.updates = [b64(frame)];
    return socket;
  };

  it("opening a page again waits for the note before the file is compared", async () => {
    const socket = await joinedWithText();
    const order: string[] = [];
    let noted = (): void => undefined;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: () => createLiveOutbox({ dir, vaultId: "v", fileId: "left-again", keyForEpoch: async () => key }),
      emit: () => undefined,
      onLeft: () => new Promise((resolve) => { noted = () => { order.push("noted"); resolve(); }; }),
      mapBeforeReset: async () => { order.push("compare"); return "mapped" as const; },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md");
    const again = bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    await socket.whenSent(LIVE_JOIN, 2);
    // Let the second open run as far as it can before the note comes back: it must still be waiting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    noted();
    await again;
    expect(order).toEqual(["compare", "noted", "compare"]);
  }, 10000);

  // The note says "the room has all this file has". A file that was never compared may have more.
  for (const [how, answer, notes] of [["compared", "mapped", 1], ["closed before it was compared", "gone", 0], ["still waiting for the room's text", null, 0], ["started here", "seed", 1]] as const) {
    it(`leaving a page notes the file only once it was compared (${how}) (#4mftbax5)`, async () => {
      const socket = answer === null || answer === "seed" ? new FakeSocket() : await joinedWithText();
      socket.seedRole = answer === "seed";
      let noted = 0;
      let copies = 0;
      const released = vi.fn();
      const state = tracker();
      const bridge = createLiveBridge({
        socket,
        identity: { account: "a", device: "d", deviceName: "A" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: () => createLiveOutbox({ dir, vaultId: "v", fileId: "left-compared", keyForEpoch: async () => key }),
        emit: () => undefined,
        onLeft: () => { noted += 1; },
        onReleased: () => { released(); state.changed(); },
        mapBeforeReset: async () => (answer === "seed" ? undefined : answer ?? undefined),
        onBeforeBind: async () => { copies += 1; },
      });
      await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
      bridge.close("Note.md");
      await state.when(() => released.mock.calls.length, (calls) => calls > 0);
      expect(noted).toBe(notes);
      expect(copies).toBe(0);
    }, 10000);
  }

  it("a window that never answers doesn't keep the page out of sync", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageClose: () => order.push("release"),
      flush: () => new Promise(() => undefined),
      onReleased: () => { order.push("round"); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    vi.useFakeTimers();
    try {
      bridge.close("Note.md");
      await vi.advanceTimersByTimeAsync(4_900);
      expect(order).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(order).toEqual(["release", "round"]);
    } finally {
      vi.useRealTimers();
    }
  }, 10000);

  it("another page joining or ending on the same socket leaves this page's session alone", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    let committed = (_: { seq: number }): void => undefined;
    const state = tracker();
    const commit = vi.fn(() => {
      const promise = new Promise<{ seq: number }>((resolve) => { committed = resolve; });
      state.changed();
      return promise;
    });
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      commit,
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.close("Note.md");
    await state.when(() => commit.mock.calls.length, (calls) => calls > 0);
    // The next page joins its room while this one's end commit runs.
    socket.deliver(encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "next", sessionId: "s2", seed: true, baseIndex: 0, updates: [], snapshot: null }));
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId: "s2", seq: 4 }));
    committed({ seq: 5 });
    await socket.whenSent(LIVE_END);
    // The other devices hear that *this* room ended.
    expect(socket.headers[socket.sent.indexOf(LIVE_END)]).toMatchObject({ sessionId: "s1", seq: 5 });
    expect(events.map((event) => event.event)).not.toContain("ended");
  }, 10000);

  it("a page opened again before its last save landed stays held", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const state = tracker();
    const record = (step: string) => { order.push(step); state.changed(); };
    let flushed = (): void => undefined;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageOpen: () => record("hold"),
      onPageClose: () => record("release"),
      flush: () => new Promise((resolve) => { flushed = resolve; }),
      onReleased: () => { record("round"); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md");
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    flushed();
    await state.when(() => order, (steps) => steps.includes("round"));
    expect(order).toEqual(["hold", "hold", "round"]);
  }, 10000);

  // #rhvuk939: the last editor's close ends the session (save, end commit, live.end). Opened again
  // before that is done, the new session holds the page: the old one's end must leave it alone.
  for (const slow of ["save", "end commit", "failing end commit"] as const) {
    it(`a page opened again while its ${slow} is still running stays live`, async () => {
      const socket = new FakeSocket();
      const order: string[] = [];
      const events: LiveBridgeEvent[] = [];
      let done = (): void => undefined;
      const wait = () => new Promise<void>((resolve) => { done = resolve; });
      const state = tracker();
      const record = (step: string) => { order.push(step); state.changed(); };
      const bridge = createLiveBridge({
        socket,
        identity: { account: "a", device: "d", deviceName: "A" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
        emit: (event) => { events.push(event); state.changed(); },
        onPageOpen: () => record("hold"),
        onPageClose: () => record("release"),
        flush: slow === "save" ? wait : async () => undefined,
        commit: async () => {
          record("commit");
          if (slow !== "save") await wait();
          if (slow === "failing end commit") throw new Error("offline");
          return { seq: 5 };
        },
      });
      await bridge.open({ path: "Note.md", fileId: "f-reopen", readOnly: false });
      bridge.update("Note.md", b64(new Uint8Array([1])));
      await socket.whenSent(LIVE_UPDATE);
      bridge.close("Note.md");
      if (slow !== "save") await state.when(() => order, (steps) => steps.includes("commit"));
      await bridge.open({ path: "Note.md", fileId: "f-reopen", readOnly: false });
      const reopened = order.length;
      done();
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Nothing of the old session's end reaches the page or the rounds.
      expect(events.filter((event) => event.event === "closed")).toEqual([]);
      expect(order.slice(reopened)).toEqual([]);
      expect(socket.sent).not.toContain(LIVE_END);
      // The page is still live: what is typed now goes to the room.
      const before = socket.sent.filter((type) => type === LIVE_UPDATE).length;
      bridge.update("Note.md", b64(new Uint8Array([2])));
      await socket.whenSent(LIVE_UPDATE, before + 1);
      expect(socket.sent.filter((type) => type === LIVE_UPDATE).length).toBe(before + 1);
    });
  }

  // #k45ep9f4: back from a cut, the room had ended (the server no longer knows the session). The page
  // must stop being live, keep what is in it and sync it, not send into nothing.
  it("a rejoin into a room that ended meanwhile, or refused, ends the page; a server error leaves it live", async () => {
    const cases = [
      { error: "session_not_found", status: 404, ends: true },
      // No longer a member of the vault, or no longer allowed to join: the same for the page.
      { error: "vault_not_found", status: 404, ends: true },
      { error: "vault_role_required", status: 403, ends: true },
      { error: "not_member", status: 403, ends: true },
      { error: "internal", status: 500, ends: false },
    ];
    for (const { error, status, ends } of cases) {
      const socket = new FakeSocket();
      const events: LiveBridgeEvent[] = [];
      const order: string[] = [];
      let onEnded = (): void => undefined;
      const state = tracker();
      const record = (step: string) => { order.push(step); state.changed(); };
      const bridge = createLiveBridge({
        socket,
        identity: { account: "a", device: "d", deviceName: "A" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
        emit: (event) => { events.push(event); state.changed(); if (event.event === "ended") queueMicrotask(onEnded); },
        onPageOpen: () => record("hold"),
        onPageClose: () => record("release"),
      });
      // The window closes its live page when it hears the room ended (#78f6j9t9).
      onEnded = () => bridge.close("Note.md");
      await bridge.open({ path: "Note.md", fileId: `f-gone-${error}`, readOnly: false });
      // A refusal of another message (a snapshot that lost a race) is no refusal of the room.
      const id = socket.headers.find((header) => typeof header.id === "string")!.id;
      socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 409, error: "snapshot_conflict", type: LIVE_SNAPSHOT, sessionId: "s1", id }));
      // Nor is another page's first join refused on the same socket (it names no session yet).
      socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 404, error: "vault_not_found", type: LIVE_JOIN, id: "join-other-page" }));
      socket.rejoinError = { error, status };
      socket.up = false;
      socket.emitDown();
      bridge.update("Note.md", b64(new Uint8Array([1])));
      socket.up = true;
      socket.emitOpen(true);
      if (ends) {
        await state.when(() => order, (steps) => steps.length === 2);
        expect(order).toEqual(["hold", "release"]);
        expect(events.map((event) => event.event)).toEqual(expect.arrayContaining(["ended", "closed"]));
        // The page is told why: it says live editing is unavailable.
        expect((events.find((event) => event.event === "ended") as { reason?: string } | undefined)?.reason).toBe("refused");
      } else {
        await socket.whenSent(LIVE_JOIN, 2);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(order).toEqual(["hold"]);
        expect(events.some((event) => event.event === "ended" || event.event === "closed")).toBe(false);
      }
    }
  });

  it("tells main which devices took part when the room ends (#8f59xcxa)", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const ends: Array<{ path: string; fileId: string; peers: unknown[] }> = [];
    const events: LiveBridgeEvent[] = [];
    const logs: string[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      log: (code) => { logs.push(code); state.changed(); },
      onSessionEnd: (info) => { ends.push(info); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerUpdate(key, 1, "Desktop"));
    // A frame under another key fails decryption: its claimed name is never taken.
    socket.deliver(await peerUpdate(await deriveFrameKey(generateVaultKeyBytes(), "v"), 2, "Impostor"));
    // Both frames are read (the impostor's fails), and the session doesn't end on its own.
    await state.when(() => ({ applied: applied(events).length, failed: logs.some((code) => code.startsWith("live_decrypt_failed")) }), (now) => now.applied > 0 && now.failed);
    expect(ends).toHaveLength(0);
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId: "s1", seq: 7 }));
    await state.when(() => ends.length, (length) => length === 1);
    expect(ends).toEqual([{ path: "Note.md", fileId: "f", peers: [{ account: "acct-b", device: "dev-b", deviceName: "Desktop" }] }]);
  });

  it("never lists this device as its own peer, even when its frames are replayed to it", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const ends: Array<{ peers: unknown[] }> = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      onSessionEnd: (info) => { ends.push(info); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    // A rejoin or resume replays this device's own stored frames, correctly keyed.
    socket.deliver(await peerUpdate(key, 1, "Laptop", { account: "acct-a", device: "dev-a" }));
    socket.deliver(await peerUpdate(key, 2, "Desktop"));
    await state.when(() => applied(events).length, (length) => length === 2);
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId: "s1", seq: 7 }));
    await state.when(() => ends.length, (length) => length === 1);
    expect(ends.map((end) => end.peers)).toEqual([[{ account: "acct-b", device: "dev-b", deviceName: "Desktop" }]]);
  });

  it("a failed last-close end still records the session once", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const ends: Array<{ peers: unknown[] }> = [];
    const logs: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      log: (code) => { logs.push(code); state.changed(); },
      commit: async () => { throw new Error("offline"); },
      onSessionEnd: (info) => { ends.push(info); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerUpdate(key, 1, "Desktop"));
    await state.when(() => applied(events).length, (length) => length > 0);
    // This device edits last, so its close tries to end the room; the commit fails.
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.close("Note.md");
    await state.when(() => ({ failed: logs.includes("live_close_end_failed"), ends: ends.length }), (now) => now.failed && now.ends === 1);
    expect(ends.map((end) => end.peers)).toEqual([[{ account: "acct-b", device: "dev-b", deviceName: "Desktop" }]]);
  });

  it("the device that ends or leaves the session records it too; a session alone records nothing", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const ends: Array<{ peers: unknown[] }> = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      commit: async () => ({ seq: 3 }),
      onSessionEnd: (info) => { ends.push(info); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerUpdate(key, 1, "Desktop"));
    await state.when(() => applied(events).length, (length) => length > 0);
    await bridge.end("Note.md");
    await state.when(() => ends.length, (length) => length === 1);
    expect(ends.map((end) => end.peers)).toEqual([[{ account: "acct-b", device: "dev-b", deviceName: "Desktop" }]]);

    // Alone: closing records nothing.
    const alone = new FakeSocket();
    const aloneEnds: unknown[] = [];
    const aloneEvents: LiveBridgeEvent[] = [];
    const aloneState = tracker();
    const aloneBridge = createLiveBridge({
      socket: alone,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { aloneEvents.push(event); aloneState.changed(); },
      onSessionEnd: (info) => { aloneEnds.push(info); aloneState.changed(); },
    });
    await aloneBridge.open({ path: "Solo.md", fileId: "f-solo", readOnly: false });
    aloneBridge.close("Solo.md");
    await aloneState.when(() => aloneEvents, (list) => list.some((event) => event.event === "closed"));
    // Nothing must be recorded: let any pending callback run.
    await nextTurn();
    expect(aloneEnds).toHaveLength(0);
  });

  it("an unmapped outside write emits diverged and the session continues (L-E3b)", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      onOutsideWrite: () => "Note (conflict).md",
    });
    await bridge.open({ path: "Note.md", fileId: "f-out", readOnly: false });
    bridge.outsideWrite("Note.md", new Uint8Array([9]));
    await state.when(() => events, (list) => list.some((event) => event.event === "diverged" && event.copyPath === "Note (conflict).md"));
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "diverged", copyPath: "Note (conflict).md" });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    await socket.whenSent(LIVE_UPDATE);
  });

  it("a mapped outside write emits no diverged (L-E3b)", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => events.push(event),
      onOutsideWrite: () => null,
    });
    await bridge.open({ path: "Note.md", fileId: "f-out2", readOnly: false });
    // outsideWrite resolves once the mapper has answered: nothing can follow it.
    await bridge.outsideWrite("Note.md", new Uint8Array([9]));
    expect(events.some((event) => event.event === "diverged")).toBe(false);
  });
});
describe("#kzkvfbg7: a live page's file moved by another device", () => {
  it("the session goes on under its editor's path; its file, hold and outside writes follow the file", async () => {
    const socket = new FakeSocket();
    const events: LiveBridgeEvent[] = [];
    const calls: string[] = [];
    const outside: Array<{ path: string; key: string }> = [];
    const state = tracker();
    const record = (step: string) => { calls.push(step); state.changed(); };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { events.push(event); state.changed(); },
      onPageOpen: (path) => record(`open ${path}`),
      onPageClose: (path) => record(`close ${path}`),
      onPageMoved: (from, to) => record(`moved ${from} ${to}`),
      onLeftRoom: (path) => record(`left room ${path}`),
      onOutsideWrite: ({ path, key: page }) => { outside.push({ path, key: page }); return null; },
    });
    await bridge.open({ path: "Ren 0.md", fileId: "f-move", readOnly: false });
    expect(bridge.moved("Other.md", "Elsewhere.md")).toEqual([]);
    expect(bridge.moved("Ren 0.md", "Renamed.md")).toEqual(["Ren 0.md"]);
    // A write under the old name is no longer this page's; one under the new name is.
    await bridge.outsideWrite("Ren 0.md", new Uint8Array([9]));
    await bridge.outsideWrite("Renamed.md", new Uint8Array([9]));
    expect(outside).toEqual([{ path: "Renamed.md", key: "Ren 0.md" }]);
    // The editor still types under the path it opened.
    bridge.update("Ren 0.md", b64(new Uint8Array([1])));
    await socket.whenSent(LIVE_UPDATE);
    bridge.close("Ren 0.md");
    await state.when(
      () => ({ calls, closed: events.filter((event) => event.event === "closed").map((event) => (event as { path?: string }).path) }),
      (now) => now.calls.includes("close Renamed.md") && now.closed.length === 1,
    );
    expect(calls).toEqual(["open Ren 0.md", "moved Ren 0.md Renamed.md", "left room Renamed.md", "close Renamed.md"]);
    expect(events.filter((event) => event.event === "closed").map((event) => (event as { path?: string }).path)).toEqual(["Ren 0.md"]);
  });

  it("another page opened under the old name is refused: the moved page's session and its text go on", async () => {
    const socket = new FakeSocket();
    const calls: string[] = [];
    const state = tracker();
    const record = (step: string) => { calls.push(step); state.changed(); };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onPageOpen: (path) => record(`open ${path}`),
      onPageClose: (path) => record(`close ${path}`),
      onLeftRoom: (path) => record(`left room ${path}`),
    });
    await bridge.open({ path: "Ren 0.md", fileId: "f-move", readOnly: false });
    bridge.moved("Ren 0.md", "Renamed.md");
    const joins = socket.sent.filter((type) => type === LIVE_JOIN).length;
    await expect(bridge.open({ path: "Ren 0.md", fileId: "f-new", readOnly: false })).rejects.toMatchObject({ code: "page_moved" });
    expect(socket.sent.filter((type) => type === LIVE_JOIN).length).toBe(joins);
    // The renamed page is still live: what its editor types goes to the room, and its file is let go on close.
    const sent = socket.sent.filter((type) => type === LIVE_UPDATE).length;
    bridge.update("Ren 0.md", b64(new Uint8Array([1])));
    await socket.whenSent(LIVE_UPDATE, sent + 1);
    bridge.close("Ren 0.md");
    await state.when(() => calls, (list) => list.includes("close Renamed.md"));
    expect(calls).toEqual(["open Ren 0.md", "left room Renamed.md", "close Renamed.md"]);
  });

  it("an end whose save fails keeps the page live and held under its new name; the next end records it there", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const calls: string[] = [];
    const ends: string[] = [];
    const state = tracker();
    const record = (step: string) => { calls.push(step); state.changed(); };
    let saves = 0;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      flush: async () => { if (saves++ === 0) throw Object.assign(new Error("disk"), { code: "EIO" }); },
      commit: async () => ({ seq: 3 }),
      onPageOpen: (path) => record(`open ${path}`),
      onPageClose: (path) => record(`close ${path}`),
      onSessionEnd: ({ path }) => { ends.push(path); state.changed(); },
    });
    await bridge.open({ path: "Ren 0.md", fileId: "f", readOnly: false });
    socket.deliver(await peerUpdate(key, 1, "Desktop"));
    bridge.moved("Ren 0.md", "Renamed.md");
    await expect(bridge.end("Ren 0.md")).rejects.toMatchObject({ code: "EIO" });
    expect(calls).toEqual(["open Ren 0.md", "open Renamed.md"]);
    await bridge.end("Ren 0.md");
    await state.when(() => ends, (list) => list.length === 1 && list[0] === "Renamed.md");
    expect(ends).toEqual(["Renamed.md"]);
    expect(calls).toEqual(["open Ren 0.md", "open Renamed.md", "close Renamed.md"]);
  });
});

describe("#4qkzg8zp: a page opened with no connection, or one the room never answers", () => {
  const bridgeOn = (socket: FakeSocket, extra: Partial<Parameters<typeof createLiveBridge>[0]> = {}) => {
    const events: LiveBridgeEvent[] = [];
    const opened: string[] = [];
    const deleted: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => events.push(event),
      onPageOpen: (path) => opened.push(path),
      docFor: (fileId) => ({
        load: async () => ({ state: new Uint8Array([0, 0]), sessionId: "earlier" }),
        write: async () => undefined,
        delete: async () => { deleted.push(fileId); },
      }),
      ...extra,
    });
    return { bridge, events, opened, deleted };
  };

  it("with no connection, open is refused at once: no join, no round, and the page syncs as usual", async () => {
    const socket = new FakeSocket();
    socket.up = false;
    const prepare = vi.fn(async () => undefined);
    const { bridge, opened } = bridgeOn(socket, { prepare });
    await expect(bridge.open({ path: "Note.md", fileId: "f-off", readOnly: false })).rejects.toMatchObject({ code: "offline" });
    expect(socket.sent).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("a join that can't be sent ends the open, and keeps what an earlier visit left unsent", async () => {
    const socket = new FakeSocket();
    // Up when asked, gone by the time the join goes out (during the round before it).
    const { bridge, opened, deleted } = bridgeOn(socket, { prepare: async () => { socket.up = false; } });
    await expect(bridge.open({ path: "Note.md", fileId: "f-lost", readOnly: false })).rejects.toMatchObject({ code: "offline" });
    expect(opened).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("the connection going before the room answers ends the open; a reconnect then joins nothing", async () => {
    const socket = new FakeSocket();
    socket.silent = true;
    const { bridge, opened, events } = bridgeOn(socket);
    const open = bridge.open({ path: "Note.md", fileId: "f-down", readOnly: false });
    await socket.whenSent(LIVE_JOIN);
    socket.up = false;
    socket.emitDown();
    await expect(open).rejects.toMatchObject({ code: "offline" });
    // The room's answer comes after all: nothing of that open is left to take it.
    socket.deliver(encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "f-down", sessionId: "s1", seed: true, baseIndex: 0, updates: [], snapshot: null }));
    socket.up = true;
    socket.silent = false;
    const joins = socket.sent.filter((type) => type === LIVE_JOIN).length;
    socket.emitOpen(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(socket.sent.filter((type) => type === LIVE_JOIN).length).toBe(joins);
    expect(opened).toEqual([]);
    // No page event (#5tuxvscu: "ready" is for no page; the reconnect says it once more).
    expect(events.filter((event) => event.event !== "ready")).toEqual([]);
  });

  it("closing a page whose open still waits ends that open; a late joined changes nothing", async () => {
    const socket = new FakeSocket();
    socket.silent = true;
    const { bridge, opened, events, deleted } = bridgeOn(socket);
    const open = bridge.open({ path: "Note.md", fileId: "f-wait", readOnly: false });
    await socket.whenSent(LIVE_JOIN);
    bridge.close("Note.md");
    await expect(open).rejects.toMatchObject({ code: "stopped" });
    socket.deliver(encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "f-wait", sessionId: "s1", seed: true, baseIndex: 0, updates: [], snapshot: null }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter((event) => event.event !== "ready")).toEqual([]);
    expect(opened).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("opening the page again ends an open of it still waiting", async () => {
    const socket = new FakeSocket();
    socket.silent = true;
    const { bridge } = bridgeOn(socket);
    const first = bridge.open({ path: "Note.md", fileId: "f-again", readOnly: false });
    await socket.whenSent(LIVE_JOIN);
    socket.silent = false;
    const second = bridge.open({ path: "Note.md", fileId: "f-again", readOnly: false });
    await expect(first).rejects.toMatchObject({ code: "stopped" });
    await expect(second).resolves.toMatchObject({ sessionId: "s1" });
  });

  it("a page closed during the round before its join sends no join", async () => {
    const socket = new FakeSocket();
    let roundDone: (() => void) | null = null;
    let roundStarted!: () => void;
    const started = new Promise<void>((resolve) => { roundStarted = resolve; });
    const { bridge } = bridgeOn(socket, {
      prepare: () => { roundStarted(); return new Promise<void>((resolve) => { roundDone = resolve; }); },
    });
    const open = bridge.open({ path: "Note.md", fileId: "f-round", readOnly: false });
    await started;
    bridge.close("Note.md");
    roundDone!();
    await expect(open).rejects.toMatchObject({ code: "stopped" });
    expect(socket.sent).not.toContain(LIVE_JOIN);
  });

  it("a drop once the room has answered doesn't end the open: the reconnect joins the room again", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "room");
    const frame = await encryptLiveFrame({
      frameKey: key, epoch: 1, sender: { account: "acct-b", device: "dev-b" }, counter: 0, vaultId: "v", fileId: "f-mid", sessionId: "s1",
      kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("B", Y.encodeStateAsUpdate(doc)),
    });
    socket.updates = [b64(frame)];
    let compared = (): void => undefined;
    const comparing = new Promise<void>((resolve) => { compared = resolve; });
    let answer = (): void => undefined;
    const { bridge } = bridgeOn(socket, {
      docFor: () => ({ load: async () => null, write: async () => undefined, delete: async () => undefined }),
      // The room's answer is being taken in (the file is compared) when the connection goes.
      mapBeforeReset: () => new Promise((resolve) => { compared(); answer = () => resolve("mapped"); }),
    });
    const open = bridge.open({ path: "Note.md", fileId: "f-mid", readOnly: false });
    await comparing;
    socket.emitDown();
    answer();
    await expect(open).resolves.toMatchObject({ sessionId: "s1", role: "bind" });
    socket.emitOpen(true);
    expect(socket.sent.filter((type) => type === LIVE_JOIN)).toHaveLength(2);
  });

  it("closing another page leaves a waiting open alone", async () => {
    const socket = new FakeSocket();
    socket.silent = true;
    const { bridge } = bridgeOn(socket);
    const open = bridge.open({ path: "Note.md", fileId: "f-other", readOnly: false });
    await socket.whenSent(LIVE_JOIN);
    bridge.close("Other.md");
    socket.deliver(encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "f-other", sessionId: "s1", seed: true, baseIndex: 0, updates: [], snapshot: null }));
    await expect(open).resolves.toMatchObject({ sessionId: "s1", role: "seed" });
  });
});

describe("#2cfkvgw7: what a closing page's editor reports of its room doc", () => {
  it("reaches main with the room's id before the page is released, so the round that follows has it", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const state = tracker();
    const record = (step: string) => { order.push(step); state.changed(); };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      onLeftRoom: (path, room) => record(`left:${path}:${room ? `${room.room}:${room.sv.length}:${room.hash.slice(0, 4)}` : "none"}`),
      onPageClose: (path) => record(`release:${path}`),
      onReleased: () => { record("round"); },
    });
    const { sessionId } = await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md", { v: 1, sv: "AA==", hash: "a".repeat(64) });
    const first = [`left:Note.md:${sessionId}:1:aaaa`, "release:Note.md", "round"];
    await state.when(() => order, (steps) => steps.length === first.length && steps.every((step, index) => step === first[index]));
    expect(order).toEqual(first);
    // A report that isn't well formed, or none, leaves no room for the page.
    order.length = 0;
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md", { v: 1, sv: "AA==", hash: "x" });
    const second = ["left:Note.md:none", "release:Note.md", "round"];
    await state.when(() => order, (steps) => steps.length === second.length && steps.every((step, index) => step === second[index]));
    expect(order).toEqual(second);
  });

  // #78f6j9t9: the room ended under the open page (the other device left last): main releases the
  // page itself, so the editor's report, sent when it hears `ended`, is waited for first.
  const endedUnderPage = (extra: Partial<Parameters<typeof createLiveBridge>[0]> = {}) => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const state = tracker();
    const record = (step: string) => { order.push(step); state.changed(); };
    let onEnded: () => void = () => undefined;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => { if (event.event === "ended") onEnded(); },
      flush: async () => { record("saved"); },
      onLeftRoom: (path, room) => record(`left:${path}:${room ? `${room.room}:${room.hash.slice(0, 4)}` : "none"}`),
      onPageClose: (path) => record(`release:${path}`),
      onReleased: () => { record("round"); },
      ...extra,
    });
    return { socket, order, state, bridge, whenEnded: (run: () => void) => { onEnded = run; } };
  };

  it("the room ended under the open page: the editor's report reaches main with that room's id before the release", async () => {
    const { socket, order, state, bridge, whenEnded } = endedUnderPage();
    const { sessionId } = await bridge.open({ path: "Note.md", fileId: "f-ended-report", readOnly: false });
    // The window hears `ended` on the next turn, as over IPC: after main's own save, before the release.
    whenEnded(() => setImmediate(() => bridge.close("Note.md", { v: 1, sv: "AA==", hash: "a".repeat(64) })));
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId, seq: 3 }));
    const expected = ["saved", `left:Note.md:${sessionId}:aaaa`, "release:Note.md", "round"];
    await state.when(() => order, (steps) => steps.length === expected.length && steps.every((step, index) => step === expected[index]));
    expect(order).toEqual(expected);
  });

  it("the room ended and the window never reports: the page is still released after the wait, with no room", async () => {
    const { socket, order, bridge } = endedUnderPage();
    const { sessionId } = await bridge.open({ path: "Note.md", fileId: "f-ended-silent", readOnly: false });
    vi.useFakeTimers();
    try {
      socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId, seq: 3 }));
      await vi.advanceTimersByTimeAsync(4_900);
      expect(order).toEqual(["saved"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(order).toEqual(["saved", "release:Note.md", "round"]);
    } finally {
      vi.useRealTimers();
    }
  }, 10000);
});

describe("#uhmjfuj8: a live failure is logged as a code, never the error's message", () => {
  /** An error as the file system gives it: its message holds a path and a note's name. */
  const pathError = () => Object.assign(new Error("EIO: i/o error, open '/home/someone/Notes/Secret plan.md'"), { code: "EIO" });
  /** docs/engineering.md §1.3: no path, no note name, no message text in any line. */
  const expectNoPaths = (logs: string[]) =>
    expect(logs.filter((line) => /Secret|someone|\/|\s/.test(line))).toEqual([]);
  /** Bytes Yjs can't read: it throws `Error("Unexpected end of array")`. */
  const garbage = new Uint8Array([255, 255, 255, 255, 255]);

  class ThrowingSocket extends FakeSocket {
    failing = new Set<number>();
    override sendBinary(data: Uint8Array): boolean {
      if (this.failing.has(decodeLiveMessage(data).type)) throw pathError();
      return super.sendBinary(data);
    }
  }

  const bridgeWith = (socket: FakeSocket, logs: string[], extra: Partial<Parameters<typeof createLiveBridge>[0]> = {}, state = tracker()) => {
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId: `codes-${fileId}-${Math.random()}`, keyForEpoch: async () => key }),
      emit: () => undefined,
      log: (code) => { logs.push(code); state.changed(); },
      ...extra,
    });
    return { bridge, state };
  };

  const peerFrame = async (frameKey: CryptoKey, counter: number, body: Uint8Array) => {
    const frame = await encryptLiveFrame({
      frameKey, epoch: 1, sender: { account: "acct-b", device: "dev-b" }, counter, vaultId: "v", fileId: "f", sessionId: "s1",
      kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("Desktop", body),
    });
    return encodeLiveMessage(LIVE_UPDATE_OUT, { vault: "v", sessionId: "s1", index: counter }, frame);
  };
  const validUpdate = () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "from B");
    return Y.encodeStateAsUpdate(doc);
  };

  it("live_left_failed: noting the left page fails", async () => {
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(new FakeSocket(), logs, { onLeft: async () => { throw pathError(); } });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md");
    await state.when(() => logs, (lines) => lines.includes("live_left_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_history_failed: the session's History version can't be saved", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const logs: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const { bridge } = bridgeWith(socket, logs, {
      emit: (event) => { events.push(event); state.changed(); },
      onSessionEnd: async () => { throw pathError(); },
    }, state);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerFrame(key, 1, validUpdate()));
    await state.when(() => applied(events).length, (length) => length > 0);
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId: "s1", seq: 7 }));
    await state.when(() => logs, (lines) => lines.includes("live_history_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_release_round_failed: the round after the release fails", async () => {
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(new FakeSocket(), logs, { flush: async () => undefined, onReleased: async () => { throw pathError(); } });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.close("Note.md");
    await state.when(() => logs, (lines) => lines.includes("live_release_round_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_ydoc_write_failed: the crash-safe .ydoc can't be written", async () => {
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(new FakeSocket(), logs, {
      docFor: () => ({ load: async () => null, write: async () => { throw pathError(); }, delete: async () => undefined }),
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(validUpdate()));
    await state.when(() => logs, (lines) => lines.includes("live_ydoc_write_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_ydoc_apply_failed: an update from the page that can't be read", async () => {
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(new FakeSocket(), logs);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(garbage));
    await state.when(() => logs, (lines) => lines.includes("live_ydoc_apply_failed:Error"));
    expectNoPaths(logs);
  });

  it("live_ydoc_apply_failed: a peer's update that can't be read", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(socket, logs);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerFrame(key, 1, validUpdate()));
    socket.deliver(await peerFrame(key, 2, garbage));
    await state.when(() => logs, (lines) => lines.includes("live_ydoc_apply_failed:Error"));
    expect(logs.filter((line) => line.startsWith("live_decrypt_failed"))).toEqual([]);
    expectNoPaths(logs);
  });

  it("live_send_failed: an update can't be sent", async () => {
    const socket = new ThrowingSocket();
    socket.failing.add(LIVE_UPDATE);
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(socket, logs);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(validUpdate()));
    await state.when(() => logs, (lines) => lines.includes("live_send_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_awareness_failed: a cursor update can't be sent", async () => {
    const socket = new ThrowingSocket();
    socket.failing.add(LIVE_AWARENESS);
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(socket, logs);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.awareness("Note.md", b64(new Uint8Array([1, 2, 3])));
    await state.when(() => logs, (lines) => lines.includes("live_awareness_failed:EIO"));
    expectNoPaths(logs);
  });

  it("live_decrypt_failed: a frame under another key", async () => {
    const socket = new FakeSocket();
    socket.seedRole = false;
    const logs: string[] = [];
    const { bridge, state } = bridgeWith(socket, logs);
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    socket.deliver(await peerFrame(await deriveFrameKey(generateVaultKeyBytes(), "v"), 1, validUpdate()));
    await state.when(() => logs, (lines) => lines.some((line) => line.startsWith("live_decrypt_failed:")));
    expect(logs.filter((line) => line.startsWith("live_decrypt_failed:"))).toEqual([expect.stringMatching(/^live_decrypt_failed:[A-Za-z0-9_]{1,40}$/)]);
    expectNoPaths(logs);
  });
});

describe("#5tuxvscu: a closed page whose file is its room doc's text has that room's entries marked saved", () => {
  const H = "b".repeat(64);
  /** The editor's doc: what it typed, and the state vector its left report gives. */
  const editorDoc = new Y.Doc();
  editorDoc.getText("t").insert(0, "typed here");
  const ownUpdate = () => Y.encodeStateAsUpdate(editorDoc);
  const SV = b64(Y.encodeStateVector(editorDoc));
  const peerFrameFor = async (fileId: string, counter: number) => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "from B");
    const frame = await encryptLiveFrame({
      frameKey: key, epoch: 1, sender: { account: "acct-b", device: "dev-b" }, counter, vaultId: "v", fileId, sessionId: "s1",
      kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("Desktop", Y.encodeStateAsUpdate(doc)),
    });
    return encodeLiveMessage(LIVE_UPDATE_OUT, { vault: "v", sessionId: "s1", index: counter }, frame);
  };
  const setup = (fileId: string, extra: Partial<Parameters<typeof createLiveBridge>[0]> = {}) => {
    const socket = new FakeSocket();
    const logs: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const state = tracker();
    const base = createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key });
    const changed = <T>(run: () => Promise<T>): Promise<T> => run().then((value) => { state.changed(); return value; });
    const box: LiveOutbox = {
      ...base,
      append: (frame, sessionId) => changed(() => base.append(frame, sessionId)),
      appendAll: (frames) => changed(() => base.appendAll(frames)),
      remove: (ids) => changed(() => base.remove(ids)),
      markSaved: (ids) => changed(() => base.markSaved(ids)),
      removeSession: (sessionId) => changed(() => base.removeSession(sessionId)),
      replace: (ids, frame, sessionId) => changed(() => base.replace(ids, frame, sessionId)),
      clear: () => changed(() => base.clear()),
    };
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (id) => (id === fileId ? box : createLiveOutbox({ dir, vaultId: "v", fileId: id, keyForEpoch: async () => key })),
      emit: (event) => { events.push(event); state.changed(); },
      log: (code) => { logs.push(code); state.changed(); },
      flush: async () => undefined,
      ...extra,
    });
    return { socket, logs, events, state, box, bridge };
  };
  /** Opens the page, types one key (saved in the outbox), then the other device edits last. */
  const typedThenPeer = async (fileId: string, extra: Partial<Parameters<typeof createLiveBridge>[0]> = {}) => {
    const parts = setup(fileId, extra);
    await parts.bridge.open({ path: "Note.md", fileId, readOnly: false });
    parts.bridge.update("Note.md", b64(ownUpdate()));
    await parts.state.when(async () => (await parts.box.load()).entries.length, (length) => length === 1);
    parts.socket.deliver(await peerFrameFor(fileId, 1));
    await parts.state.when(() => applied(parts.events).length, (length) => length > 0);
    return parts;
  };
  const savedFlags = async (box: ReturnType<typeof createLiveOutbox>) => (await box.load()).entries.map((entry) => entry.saved === true);

  it("left with the file being the editor's text: the room's entries are marked saved", async () => {
    const { bridge, box, logs, state } = await typedThenPeer("f-saved-left", { fileTextHash: async () => H });
    bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await state.when(async () => await savedFlags(box), (flags) => flags.length === 1 && flags[0] === true);
    // The line follows the write: wait for it, not for a moment after it.
    await state.when(() => logs, (lines) => lines.includes("live_outbox_saved:1"));
    expect(logs).toContain("live_outbox_saved:1");
  });

  it("a report whose doc doesn't hold the room's entry marks nothing", async () => {
    const { bridge, box, logs, state } = await typedThenPeer("f-saved-notheld", { fileTextHash: async () => H });
    bridge.close("Note.md", { v: 1, sv: "AA==", hash: H });
    await state.when(() => logs, (lines) => lines.includes("live_outbox_saved:0"));
    expect(await savedFlags(box)).toEqual([false]);
  });

  it("the file is another text (not saved yet, or changed): nothing is marked", async () => {
    const { bridge, box, logs, state } = await typedThenPeer("f-saved-other", { fileTextHash: async () => "c".repeat(64) });
    bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await state.when(() => logs, (lines) => lines.includes("live_saved_unproven"));
    expect(await savedFlags(box)).toEqual([false]);
  });

  it("no report from the editor, or no file hash: nothing is checked or marked", async () => {
    const hashes: string[] = [];
    let firstReleased!: () => void;
    const firstDone = new Promise<void>((resolve) => { firstReleased = resolve; });
    const { bridge, box } = await typedThenPeer("f-saved-none", {
      fileTextHash: async (path) => { hashes.push(path); return H; },
      onReleased: () => { firstReleased(); },
    });
    bridge.close("Note.md");
    await firstDone;
    await nextTurn();
    expect(hashes).toEqual([]);
    expect(await savedFlags(box)).toEqual([false]);
    let secondReleased!: () => void;
    const secondDone = new Promise<void>((resolve) => { secondReleased = resolve; });
    const second = await typedThenPeer("f-saved-nohash", { onReleased: () => { secondReleased(); } });
    second.bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await secondDone;
    await nextTurn();
    expect(await savedFlags(second.box)).toEqual([false]);
    expect(second.logs.filter((code) => code.startsWith("live_saved"))).toEqual([]);
  });

  it("the file is read once the page's saves are in, not before", async () => {
    let saved: () => void = () => undefined;
    let flushStarted!: () => void;
    const flushing = new Promise<void>((resolve) => { flushStarted = resolve; });
    const order: string[] = [];
    const { bridge, box, state } = await typedThenPeer("f-saved-order", {
      flush: () => {
        const pending = new Promise<void>((resolve) => { saved = () => { order.push("saved"); resolve(); }; });
        flushStarted();
        return pending;
      },
      fileTextHash: async () => { order.push("hashed"); return H; },
    });
    bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await flushing;
    expect(order).toEqual([]);
    saved();
    await state.when(async () => await savedFlags(box), (flags) => flags.length === 1 && flags[0] === true);
    expect(order).toEqual(["saved", "hashed"]);
  });

  it("the room ended while the page was open: its report on close marks that room's entries", async () => {
    let hashed = 0;
    const { bridge, box, socket, events, state } = await typedThenPeer("f-saved-ended", { fileTextHash: async () => { hashed += 1; return H; } });
    socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: "v", sessionId: "s1", seq: 7 }));
    await state.when(() => events, (list) => list.some((event) => event.event === "ended"));
    expect(await savedFlags(box)).toEqual([false]);
    bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await state.when(async () => await savedFlags(box), (flags) => flags.length === 1 && flags[0] === true);
    // Once: a second close of the page has no room left to check.
    bridge.close("Note.md", { v: 1, sv: SV, hash: H });
    await nextTurn();
    expect(hashed).toBe(1);
  });
});

describe("#qh4q9byk: the server's error string is logged only when it is a code", () => {
  const pathText = "open '/home/someone/Notes/Secret plan.md'";
  const expectNoPaths = (logs: string[]) => expect(logs.filter((line) => /Secret|someone|\/|\s/.test(line))).toEqual([]);
  const opened = async () => {
    const socket = new FakeSocket();
    const logs: string[] = [];
    const state = tracker();
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId: `server-error-${fileId}-${Math.random()}`, keyForEpoch: async () => key }),
      emit: () => undefined,
      log: (code) => { logs.push(code); state.changed(); },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    const joinId = (socket.headers.find((_header, index) => socket.sent[index] === LIVE_JOIN) as { id: string }).id;
    return { socket, logs, state, joinId };
  };

  it("live_error: another error from the server", async () => {
    const { socket, logs, state } = await opened();
    socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 500, error: pathText, type: LIVE_UPDATE, id: "other" }));
    socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 500, error: "bad_live_frame", type: LIVE_UPDATE, id: "other" }));
    await state.when(() => logs.filter((line) => line.startsWith("live_error:")), (lines) =>
      lines.length === 2 && lines[0] === "live_error:unknown" && lines[1] === "live_error:bad_live_frame");
    expect(logs.filter((line) => line.startsWith("live_error:"))).toEqual(["live_error:unknown", "live_error:bad_live_frame"]);
    expectNoPaths(logs);
  });

  it("live_refused: the server refuses this page's join after it started", async () => {
    const { socket, logs, state, joinId } = await opened();
    socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 403, error: pathText, type: LIVE_JOIN, id: joinId }));
    await state.when(() => logs, (lines) => lines.includes("live_refused:unknown"));
    expectNoPaths(logs);
  });

  it("live_refused: a code from the server is kept", async () => {
    const { socket, logs, state, joinId } = await opened();
    socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 404, error: "session_gone", type: LIVE_JOIN, id: joinId }));
    await state.when(() => logs, (lines) => lines.includes("live_refused:session_gone"));
  });
});

describe("#vg7dsqx9: a room refusing an update with 409 live_session_full", () => {
  it("ends the live session cleanly: the typed frame stays in the outbox, the page saves and syncs normally", async () => {
    const socket = new FakeSocket();
    const logs: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const order: string[] = [];
    const state = tracker();
    const H = "b".repeat(64);
    const editorDoc = new Y.Doc();
    editorDoc.getText("t").insert(0, "typed before the room was full");
    const typedSV = b64(Y.encodeStateVector(editorDoc));
    const fileId = "f-full";
    const box = createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key });
    const record = (step: string) => { order.push(step); state.changed(); };
    let onEnded = (): void => undefined;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "acct-a", device: "dev-a", deviceName: "Laptop" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: () => box,
      emit: (event) => { events.push(event); state.changed(); if (event.event === "ended") queueMicrotask(onEnded); },
      log: (code) => { logs.push(code); state.changed(); },
      flush: async () => { record("saved"); },
      fileTextHash: async () => H,
      onPageOpen: () => record("hold"),
      onPageClose: () => record("release:Note.md"),
      onReleased: () => record("round"),
    });
    // The page answers `ended` with its room-doc report, as the editor does.
    onEnded = () => bridge.close("Note.md", { v: 1, sv: typedSV, hash: H });
    await bridge.open({ path: "Note.md", fileId, readOnly: false });
    const joinId = (socket.headers.find((header) => typeof header.id === "string") as { id: string }).id;
    bridge.update("Note.md", b64(Y.encodeStateAsUpdate(editorDoc)));
    await vi.waitFor(async () => expect((await box.load()).entries).toHaveLength(1), { timeout: 4_000 });
    socket.deliver(encodeLiveMessage(LIVE_ERROR, { status: 409, error: "live_session_full", type: LIVE_UPDATE, id: joinId, sessionId: "s1" }));

    await state.when(() => order, (steps) => steps.includes("round"));
    expect(order.filter((step) => step !== "saved")).toEqual(["hold", "release:Note.md", "round"]);
    expect(order.includes("saved")).toBe(true);
    expect(order.indexOf("saved")).toBeLessThan(order.indexOf("release:Note.md"));
    const ended = events.find((event) => event.event === "ended");
    expect(ended).toMatchObject({ reason: "refused", code: "live_session_full" });
    expect(logs).toContain("live_session_full");
    expect(logs.filter((line) => line.startsWith("live_error:"))).toEqual([]);
    // The refused frame is still in the outbox (and marked saved once the file holds it).
    await state.when(() => logs, (lines) => lines.includes("live_outbox_saved:1"));
    const entries = (await box.load()).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.saved).toBe(true);
    const decoded = new Y.Doc();
    Y.applyUpdate(decoded, entries[0]!.update);
    expect(decoded.getText("t").toString()).toBe("typed before the room was full");
    decoded.destroy();
    editorDoc.destroy();
  });
});
