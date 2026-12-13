/**
 * L-W1 cross-seam test: main's `LiveBridge` (fake socket) → a fake `onState` → the renderer's
 * `windowLiveBridge` + `createLiveExtension`. Main emits `diverged`/`reset`/`joined` while
 * `open` is still resolving; the renderer subscribes by path first and must not miss them.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc } from "y-prosemirror";
import { decodeLivePayload, decryptLiveFrame, deriveFrameKey, encodeLivePayload, encryptLiveFrame, generateVaultKeyBytes } from "@gumply/sync-crypto";
import { makeEditor, setupDom } from "./support/editor.js";
import { createLiveExtension } from "../src/editor/live/live-extension.js";
import { createLiveBridge, type LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";
import type { DeviceSocket } from "../../desktop/src/sync/device-socket.js";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { decodeLiveMessage, encodeLiveMessage, LIVE_JOIN, LIVE_JOINED, LIVE_UPDATE } from "@gumply/sync-engine/live/live-wire";
import { readMarkdown } from "./support/editor.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

class FakeSocket implements DeviceSocket {
  readonly sent: number[] = [];
  /** #ibh3fiyu: every update frame this device sent, in order. */
  readonly updateFrames: Uint8Array[] = [];
  seedRole = false;
  sendUpdates = true;
  /** #ibh3fiyu: the room answers a join only once this settles. */
  holdJoin: Promise<void> | null = null;
  private binary = new Set<(data: Uint8Array) => void>();
  constructor(
    private readonly frameKey: CryptoKey,
    private readonly vaultId: string,
    private readonly fileId: string,
    private readonly sender: { account: string; device: string },
    private readonly serverState: Uint8Array,
  ) {}
  sendBinary(data: Uint8Array): boolean {
    const message = decodeLiveMessage(data);
    this.sent.push(message.type);
    if (message.type === LIVE_UPDATE && message.body) this.updateFrames.push(message.body);
    if (message.type === LIVE_JOIN) {
      const reply = (updates: string[]) => {
        const joined = encodeLiveMessage(LIVE_JOINED, {
          vault: this.vaultId,
          fileId: this.fileId,
          sessionId: "s1",
          seed: this.seedRole,
          baseIndex: 0,
          updates,
          snapshot: null,
        });
        for (const listener of this.binary) listener(joined);
      };
      const held = this.holdJoin ?? Promise.resolve();
      if (!this.sendUpdates) {
        void held.then(() => reply([]));
      } else {
        void held.then(() => encryptLiveFrame({
          frameKey: this.frameKey,
          epoch: 1,
          sender: this.sender,
          counter: 0,
          vaultId: this.vaultId,
          fileId: this.fileId,
          sessionId: "s1",
          kind: 0,
          payload: encodeLivePayload("Server", this.serverState),
        })).then((frame) => reply([b64(frame)]));
      }
    }
    return true;
  }
  onBinary(l: (data: Uint8Array) => void): () => void { this.binary.add(l); return () => this.binary.delete(l); }
  onOpen(): () => void { return () => undefined; }
  onDown(): () => void { return () => undefined; }
  onStop(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  isOpen(): boolean { return true; }
  drop(): void {}
  stop(): void {}
}

const vaultId = "v";
let dir: string;
let frameKey: CryptoKey;
let serverState: Uint8Array;

beforeAll(async () => {
  setupDom();
  dir = await mkdtemp(join(tmpdir(), "gumply-cross-"));
  frameKey = await deriveFrameKey(generateVaultKeyBytes(), vaultId);
  const source = makeEditor("server");
  const serverDoc = prosemirrorToYDoc(source.state.doc, "prosemirror");
  serverState = Y.encodeStateAsUpdate(serverDoc);
  serverDoc.destroy();
  source.destroy();
});
// (Retried: a session closed by the last test may still be writing its outbox.)
afterAll(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
beforeEach(() => setupDom());

/** Wait for what must happen, instead of a fixed pause that a loaded machine can outrun. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 10 });

describe("L-W1 ⇄ L-E2 cross-seam ordering", () => {
  it("a bind joiner receives reset/joined emitted before open returns, and diverged reaches the page", async () => {
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "d" }, serverState);
    let emitSink: ((state: unknown) => void) | null = null;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Server" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, fileId), vaultId, fileId, keyForEpoch: async () => frameKey }),
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
      onBeforeBind: async () => "notes/Plan (conflict copy 2026-12-10).md",
    });

    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { bridge.close(String(args.path)); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };

    const states: Array<{ outside?: { copyPath: string } }> = [];
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string; outside?: { copyPath: string } }>).detail;
      if (detail?.pageId === "page") states.push(detail);
    };
    window.addEventListener("gumply:live-page-state", onState);
    const editor = makeEditor("local", [createLiveExtension({ pageId: "page", path: "page.md", kind: "page" })]);
    try {
      // The buffered reset/joined were flushed: the page shows the server text, editable.
      await until(() => expect(editor.getText().trim()).toBe("server"));
      await until(() => expect(states.some((state) => state.outside)).toBe(true));
      expect(editor.isEditable).toBe(true);
      // The start-rule `diverged` reached the L-U2 page state with its copy path.
      expect(states.some((state) => state.outside?.copyPath === "notes/Plan (conflict copy 2026-12-10).md")).toBe(true);
    } finally {
      window.removeEventListener("gumply:live-page-state", onState);
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);

  it("the seeding device is editable and its typing is sent (Must 1)", async () => {
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "d" }, serverState);
    socket.seedRole = true;
    socket.sendUpdates = false;
    let emitSink: ((state: unknown) => void) | null = null;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Server" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, fileId), vaultId, fileId, keyForEpoch: async () => frameKey }),
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
    });
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { bridge.close(String(args.path)); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };
    const editor = makeEditor("local", [createLiveExtension({ pageId: "page2", path: "seed.md", kind: "page" })]);
    try {
      const updatesSent = () => socket.sent.filter((type) => type === 2).length; // LIVE_UPDATE
      // The page seeded the room (its first update went out), so it has joined.
      await until(() => expect(updatesSent()).toBeGreaterThan(0));
      expect(editor.isEditable).toBe(true);
      const seedUpdates = updatesSent();
      editor.commands.insertContent("X");
      expect(editor.getText()).toContain("X");
      await until(() => expect(updatesSent()).toBeGreaterThan(seedUpdates));
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);

  it("a device that comes back to a room it left can edit the page", async () => {
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "d" }, serverState);
    socket.seedRole = true;
    socket.sendUpdates = false;
    let emitSink: ((state: unknown) => void) | null = null;
    const outbox = createLiveOutbox({ dir: join(dir, "back"), vaultId, fileId: "f", keyForEpoch: async () => frameKey });
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Server" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: () => outbox,
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
    });
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { bridge.close(String(args.path)); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };
    const open = () => makeEditor("local", [createLiveExtension({ pageId: "back", path: "back.md", kind: "page" })]);
    let editor = open();
    try {
      // The first visit seeds the room, and leaves its frames in the outbox.
      await expect.poll(async () => (await outbox.load()).entries.length, { timeout: 5_000 }).toBeGreaterThan(0);
      editor.destroy();
      // Another device keeps the room, so this one joins it again and is sent its state.
      socket.seedRole = false;
      socket.sendUpdates = true;
      editor = open();
      await expect.poll(() => editor.getText().trim(), { timeout: 5_000 }).toBe("server");
      expect(editor.isEditable).toBe(true);
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);

  it("#ibh3fiyu: after a restart with a saved session, what is typed while the room answers reaches the room exactly", async () => {
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "other" }, serverState);
    let release: () => void = () => undefined;
    socket.holdJoin = new Promise<void>((resolve) => { release = resolve; });
    // The saved session: the room's text, and this device's own line typed before the restart.
    const saved = new Y.Doc();
    Y.applyUpdate(saved, serverState);
    const savedFrag = saved.getXmlFragment("prosemirror");
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("offline")]);
    savedFrag.insert(savedFrag.length, [line]);
    const savedState = Y.encodeStateAsUpdate(saved);
    saved.destroy();
    const logs: string[] = [];
    let emitSink: ((state: unknown) => void) | null = null;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Laptop" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, "resume-wait", fileId), vaultId, fileId, keyForEpoch: async () => frameKey }),
      docFor: () => ({
        load: async () => ({ state: savedState, sessionId: "s1" }),
        write: async () => undefined,
        delete: async () => undefined,
      }),
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
      log: (code) => logs.push(code),
    });
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { bridge.close(String(args.path)); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };
    // The file as the restart left it.
    const editor = makeEditor("server\n\noffline", [createLiveExtension({ pageId: "resume", path: "resume.md", kind: "page" })]);
    try {
      await until(() => expect(socket.sent).toContain(LIVE_JOIN));
      // Typed while the room hasn't answered: inside a word, not at a line's end (#3x9jnvwb).
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.isText && node.text === "server") at = pos + 3;
        return at < 0;
      });
      editor.view.dispatch(editor.state.tr.insertText("WAIT", at));
      release();
      await until(() => expect(socket.updateFrames.length).toBeGreaterThan(0));
      // What the room has: its own state and every update this device sent.
      const room = new Y.Doc();
      const roomText = async () => {
        Y.applyUpdate(room, serverState);
        for (const frame of socket.updateFrames) {
          const { payload } = await decryptLiveFrame({ frameKey, epoch: 1, frame, vaultId, fileId: "f", sessionId: "s1", kind: 0 });
          Y.applyUpdate(room, decodeLivePayload(payload).body);
        }
        const view = makeEditor("");
        const json = (await import("y-prosemirror")).yDocToProsemirrorJSON(room, "prosemirror");
        view.commands.setContent(json);
        const md = readMarkdown(view);
        view.destroy();
        return md;
      };
      await vi.waitFor(async () => expect(await roomText()).toBe("serWAITver\n\noffline"), { timeout: 5_000, interval: 50 });
      expect(readMarkdown(editor)).toBe("serWAITver\n\noffline");
      // The editor kept it until joined: the session never got an update it had to drop.
      expect(logs.filter((code) => code === "live_update_before_join")).toEqual([]);
      room.destroy();
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);
});
