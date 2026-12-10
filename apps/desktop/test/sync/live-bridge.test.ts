import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveFrameKey, generateVaultKeyBytes } from "@gumply/sync-crypto";
import type { DeviceSocket } from "../../src/sync/device-socket.js";
import { createLiveOutbox } from "../../src/sync/live-outbox.js";
import { createLiveBridge, type LiveBridgeEvent } from "../../src/sync/live-bridge.js";
import { decodeLiveMessage, encodeLiveMessage, LIVE_AWARENESS, LIVE_END, LIVE_ERROR, LIVE_JOIN, LIVE_JOINED, LIVE_LEAVE, LIVE_UPDATE } from "../../src/sync/live-wire.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

class FakeSocket implements DeviceSocket {
  readonly sent: number[] = [];
  readonly headers: Array<Record<string, unknown>> = [];
  rejectJoin = false;
  seedRole = true;
  private binary = new Set<(data: Uint8Array) => void>();
  sendBinary(data: Uint8Array): boolean {
    const message = decodeLiveMessage(data);
    this.sent.push(message.type);
    this.headers.push(message.header);
    if (message.type === LIVE_JOIN) {
      const id = (message.header as { id?: string }).id;
      queueMicrotask(() => {
        if (this.rejectJoin) {
          const error = encodeLiveMessage(LIVE_ERROR, { status: 403, error: "bad_live_frame", type: LIVE_JOIN, id });
          for (const listener of this.binary) listener(error);
          return;
        }
        const joined = encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "f", sessionId: "s1", seed: this.seedRole, baseIndex: 0, updates: [], snapshot: null });
        for (const listener of this.binary) listener(joined);
      });
    }
    return true;
  }
  onBinary(l: (d: Uint8Array) => void): () => void { this.binary.add(l); return () => this.binary.delete(l); }
  private downs = new Set<() => void>();
  private opens = new Set<(reconnected: boolean) => void>();
  onOpen(l: (reconnected: boolean) => void): () => void { this.opens.add(l); return () => this.opens.delete(l); }
  onDown(l: () => void): () => void { this.downs.add(l); return () => this.downs.delete(l); }
  emitDown(): void { for (const l of this.downs) l(); }
  emitOpen(reconnected: boolean): void { for (const l of this.opens) l(reconnected); }
  onStop(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  isOpen(): boolean { return true; }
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

describe("main-side live bridge transport (L-W1 §15.3.2)", () => {
  it("open returns role seed, local update/awareness become frames, close emits closed", async () => {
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

    const opened = await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    expect(opened).toEqual({ sessionId: "s1", role: "seed" });
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "joined", role: "seed" });

    // The renderer's first update is the seed (allowed before/at joined); then awareness.
    bridge.update("Note.md", b64(new Uint8Array([1, 2, 3])));
    bridge.awareness("Note.md", b64(new Uint8Array([9])));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(socket.sent).toContain(LIVE_UPDATE);
    expect(socket.sent).toContain(LIVE_AWARENESS);

    // L-U2: the shared socket dropping/returning is surfaced per open session.
    socket.emitDown();
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "offline" });
    socket.emitOpen(true);
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "online" });

    bridge.close("Note.md");
    await new Promise((resolve) => setTimeout(resolve, 80));
    // This device made the last edit, so the last-close path ends the session (L-W2).
    expect(socket.sent).toContain(LIVE_END);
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
    await expect(bridge.open({ path: "Note.md", fileId: "f", readOnly: false })).rejects.toThrow();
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socket.sent).not.toContain(LIVE_UPDATE);
    expect(socket.sent).not.toContain(LIVE_AWARENESS);
    bridge.close("Note.md");
  }, 10000);

  it("ends after idle and the end commit runs with the page released first (Must 2)", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: () => undefined,
      endIdleMs: 40,
      onPageOpen: (path) => order.push(`open:${path}`),
      onPageClose: (path) => order.push(`close:${path}`),
      flush: async () => { order.push("flush"); },
      commit: async () => {
        order.push("commit");
        return { seq: 7 };
      },
    });
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1, 2, 3])));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toContain("close:Note.md");
    expect(order).toContain("flush");
    expect(order).toContain("commit");
    // The page is released before the commit round, so the round can include it.
    expect(order.indexOf("close:Note.md")).toBeLessThan(order.indexOf("commit"));
    expect(socket.sent).toContain(LIVE_END);
  }, 10000);


  it("no command or event carries a key-like field (L-W1-4)", async () => {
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
    await bridge.open({ path: "Note.md", fileId: "f", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.awareness("Note.md", b64(new Uint8Array([2])));
    bridge.close("Note.md");
    await new Promise((resolve) => setTimeout(resolve, 30));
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
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(order.indexOf("close:Note.md")).toBeLessThan(order.indexOf("commit"));
    expect(socket.sent).toContain(LIVE_END);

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
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readSocket.sent).not.toContain(LIVE_END);
  });

  it("a failed last-close end falls back to a normal close (Must 2)", async () => {
    const socket = new FakeSocket();
    const order: string[] = [];
    const events: LiveBridgeEvent[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      frameKey: async () => ({ epoch: 1, key }),
      outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
      emit: (event) => events.push(event),
      onPageOpen: () => order.push("open"),
      onPageClose: () => order.push("close"),
      log: (code) => order.push(`log:${code}`),
      commit: async () => { throw new Error("offline"); },
    });
    await bridge.open({ path: "Note.md", fileId: "f-fail", readOnly: false });
    bridge.update("Note.md", b64(new Uint8Array([1])));
    bridge.close("Note.md");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toContain("log:live_close_end_failed");
    expect(order.filter((step) => step === "open")).toHaveLength(order.filter((step) => step === "close").length);
    expect(order[order.length - 1]).toBe("close");
    expect(events).toContainEqual({ kind: "live", path: "Note.md", sessionId: "s1", event: "closed" });
  });
});