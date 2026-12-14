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
import { TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYDoc } from "y-prosemirror";
import { decodeLivePayload, decryptLiveFrame, deriveFrameKey, encodeLivePayload, encryptLiveFrame, generateVaultKeyBytes } from "@gumply/sync-crypto";
import { makeEditor, setupDom } from "./support/editor.js";
import { createLiveExtension } from "../src/editor/live/live-extension.js";
import { createLiveBridge, type LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";
import type { DeviceSocket } from "../../desktop/src/sync/device-socket.js";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { decodeLiveMessage, encodeLiveMessage, LIVE_ENDED, LIVE_JOIN, LIVE_JOINED, LIVE_UPDATE } from "@gumply/sync-engine/live/live-wire";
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
  /** A server → client message (`ended`, …). */
  deliver(data: Uint8Array): void { for (const listener of this.binary) listener(data); }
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

  describe("#ifm8nta3: whitespace typed while the resumed page waits reaches the room exactly", () => {
    /** Each textblock's text, whitespace included: what the person sees and types into. */
    const blocksOf = (json: unknown) => {
      const out: string[] = [];
      const walk = (node: { type?: string; text?: string; content?: unknown[] }): string => {
        if (node.type === "text") return node.text ?? "";
        const inner = (node.content ?? []).map((child) => walk(child as typeof node)).join("");
        const isTextblock = (node.content ?? []).every((child) => (child as typeof node).type === "text" || (child as typeof node).type === "hardBreak");
        if (node.type !== "doc" && isTextblock) out.push(inner);
        return inner;
      };
      walk(json as Parameters<typeof walk>[0]);
      return out;
    };
    /** Where in the page `text`'s block starts, or ends. */
    const at = (editor: ReturnType<typeof makeEditor>, text: string, where: "start" | "end") => {
      let pos = -1;
      editor.state.doc.descendants((node, offset) => {
        if (pos < 0 && node.isTextblock && node.textContent === text) pos = where === "start" ? offset + 1 : offset + node.nodeSize - 1;
        return pos < 0;
      });
      if (pos < 0) throw new Error("no such block");
      return pos;
    };

    // The room holds `room`; the saved session adds this device's "offline" line at the end.
    for (const [name, room, block, where, typed, expectedBlocks, expectedMarkdown] of [
      ["a space at the end of the last line", "server", "offline", "end", " ", ["server", "offline x"], "server\n\noffline x"],
      ["several spaces at the end of the last line", "server", "offline", "end", "   ", ["server", "offline   x"], "server\n\noffline   x"],
      ["a tab at the end of the last line", "server", "offline", "end", "\t", ["server", "offline\tx"], "server\n\noffline\tx"],
      ["a space at the end of a paragraph that isn't the last", "server", "server", "end", " ", ["server x", "offline"], "server x\n\noffline"],
      ["a space at the end of a list item", "server\n\n- one\n- two", "two", "end", " ", ["server", "one", "two x", "offline"], "server\n\n- one\n- two x\n\noffline"],
      ["a space at the end of a heading", "# server", "server", "end", " ", ["server x", "offline"], "# server x\n\noffline"],
      ["a space at the start of a paragraph", "server", "offline", "start", " ", ["server", " xoffline"], null],
    ] as const) {
      it(`${name}: the room's markdown and its blocks are exactly what was typed`, async () => {
        const source = makeEditor(room);
        const roomDoc = prosemirrorToYDoc(source.state.doc, "prosemirror");
        const roomState = Y.encodeStateAsUpdate(roomDoc);
        source.destroy();
        const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "other" }, roomState);
        let release: () => void = () => undefined;
        socket.holdJoin = new Promise<void>((resolve) => { release = resolve; });
        const savedFrag = roomDoc.getXmlFragment("prosemirror");
        const line = new Y.XmlElement("paragraph");
        line.insert(0, [new Y.XmlText("offline")]);
        savedFrag.insert(savedFrag.length, [line]);
        const savedState = Y.encodeStateAsUpdate(roomDoc);
        roomDoc.destroy();
        const logs: string[] = [];
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        let emitSink: ((state: unknown) => void) | null = null;
        const bridge = createLiveBridge({
          socket,
          identity: { account: "a", device: "d", deviceName: "Laptop" },
          vaultId,
          frameKey: async () => ({ epoch: 1, key: frameKey }),
          outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, "resume-space", name.replace(/\W+/g, "-"), fileId), vaultId, fileId, keyForEpoch: async () => frameKey }),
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
          command: async (command: string, args: Record<string, unknown>) => {
            if (command === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
            if (command === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
            if (command === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
            if (command === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
            if (command === "sync.live.close") { bridge.close(String(args.path)); return { ok: true, result: null }; }
            return { ok: false, error: "unknown" };
          },
        };
        // The file as the restart left it.
        const editor = makeEditor(`${room}\n\noffline`, [createLiveExtension({ pageId: "resume-space", path: "resume-space.md", kind: "page" })]);
        try {
          await until(() => expect(socket.sent).toContain(LIVE_JOIN));
          // The person puts the caret there and types.
          editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at(editor, block, where))));
          editor.view.dispatch(editor.state.tr.insertText(typed));
          release();
          await until(() => expect(socket.updateFrames.length).toBeGreaterThan(0));
          // The person goes on typing at the caret, now live: a space read away would give "offlinex".
          editor.view.dispatch(editor.state.tr.insertText("x"));
          const roomNow = async () => {
            const doc = new Y.Doc();
            Y.applyUpdate(doc, roomState);
            for (const frame of socket.updateFrames) {
              const { payload } = await decryptLiveFrame({ frameKey, epoch: 1, frame, vaultId, fileId: "f", sessionId: "s1", kind: 0 });
              Y.applyUpdate(doc, decodeLivePayload(payload).body);
            }
            const json = (await import("y-prosemirror")).yDocToProsemirrorJSON(doc, "prosemirror");
            doc.destroy();
            const view = makeEditor("");
            view.commands.setContent(json);
            const markdown = readMarkdown(view);
            view.destroy();
            return { blocks: blocksOf(json), markdown };
          };
          await vi.waitFor(async () => expect((await roomNow()).blocks).toEqual(expectedBlocks), { timeout: 5_000, interval: 50 });
          const final = await roomNow();
          expect(blocksOf(editor.getJSON())).toEqual(expectedBlocks);
          // The room's markdown is the page's, exactly.
          expect(final.markdown).toBe(readMarkdown(editor));
          if (expectedMarkdown !== null) expect(final.markdown).toBe(expectedMarkdown);
          expect(logs.filter((code) => code === "live_update_before_join")).toEqual([]);
          expect(warn.mock.calls.map((call) => String(call[0]))).not.toContain("[live] live_typed_unmerged");
        } finally {
          warn.mockRestore();
          editor.destroy();
          delete (window as unknown as { gumplySync?: unknown }).gumplySync;
        }
      }, 15000);
    }
  });
});

describe("#2cfkvgw7: leaving a live page reports its room doc for the round", () => {
  it("the text's hash is the round's hash of the file the page writes, and main gets it with the room", async () => {
    const { createHash } = await import("node:crypto");
    const { pageTextKey } = await import("@gumply/sync-engine/live/live-stamp");
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "d" }, serverState);
    socket.seedRole = true;
    socket.sendUpdates = false;
    let emitSink: ((state: unknown) => void) | null = null;
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Server" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, `trail-${fileId}`), vaultId, fileId, keyForEpoch: async () => frameKey }),
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
      onLeftRoom: (_path, room) => { leftRoom = room; },
    });
    let leftRoom: { room: string; sv: Uint8Array; hash: string } | null | undefined;
    let closedWith: unknown = undefined;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { closedWith = args.left; bridge.close(String(args.path), args.left); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };
    const editor = makeEditor("First line.", [createLiveExtension({ pageId: "trail", path: "trail.md", kind: "page" })]);
    try {
      await until(() => expect(socket.sent.filter((type) => type === LIVE_UPDATE).length).toBeGreaterThan(0));
      const end = () => editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      end();
      editor.commands.insertContent(" alpha");
      // What another device in the room writes when it leaves now: its properties, then this text.
      const earlier = `---\ntags: []\nupdated: 2026-12-13T10:00:05.000Z\n---\n\n${readMarkdown(editor)}\n`;
      end();
      editor.commands.insertContent(" beta");
      editor.commands.insertContent({ type: "paragraph", content: [{ type: "text", text: "Third." }] });
      const latest = `---\ntags: []\n---\n\n${readMarkdown(editor)}\n`;
      editor.destroy();
      await until(() => expect(closedWith).toBeDefined());
      const report = closedWith as { v: number; sv: string; hash: string };
      // The round's side: the hash of a page file's text, as `loop.ts` takes it.
      const roundHash = (file: string) => createHash("sha256").update(pageTextKey(file)).digest("hex");
      expect(report.v).toBe(1);
      expect(report.hash).toBe(roundHash(latest));
      expect(report.hash).not.toBe(roundHash(earlier));
      // Main reads it, with the room's id: what the round stamps and compares with.
      await until(() => expect(leftRoom).toBeTruthy());
      expect(leftRoom!.room).toBe("s1");
      expect(leftRoom!.hash).toBe(report.hash);
      expect(Buffer.from(leftRoom!.sv).toString("base64")).toBe(report.sv);
    } finally {
      if (!editor.isDestroyed) editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);
  // #78f6j9t9: the other device left last, so the room ends under this open page and main releases
  // it: the editor reports its room doc at once, and the round after the release has it.
  it("the room ending under the open page: the editor reports it at once, main has it before the release", async () => {
    const { createHash } = await import("node:crypto");
    const { pageTextKey } = await import("@gumply/sync-engine/live/live-stamp");
    const socket = new FakeSocket(frameKey, vaultId, "f", { account: "a", device: "d" }, serverState);
    socket.seedRole = true;
    socket.sendUpdates = false;
    let emitSink: ((state: unknown) => void) | null = null;
    const order: string[] = [];
    const reports: unknown[] = [];
    const bridge = createLiveBridge({
      socket,
      identity: { account: "a", device: "d", deviceName: "Server" },
      vaultId,
      frameKey: async () => ({ epoch: 1, key: frameKey }),
      outboxFor: (fileId) => createLiveOutbox({ dir: join(dir, `ended-${fileId}`), vaultId, fileId, keyForEpoch: async () => frameKey }),
      emit: (event: LiveBridgeEvent) => emitSink?.(event),
      flush: async () => undefined,
      onLeftRoom: (_path, room) => order.push(room ? `left:${room.room}:${room.hash}` : "left:none"),
      onPageClose: () => order.push("release"),
    });
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emitSink = callback; return () => { emitSink = null; }; },
      command: async (name: string, args: Record<string, unknown>) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId, role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") return { ok: true, result: await bridge.open({ path: String(args.path), fileId: "f", readOnly: false }) };
        if (name === "sync.live.update") { bridge.update(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.awareness") { bridge.awareness(String(args.path), String(args.bytes)); return { ok: true, result: null }; }
        if (name === "sync.live.close") { reports.push(args.left); bridge.close(String(args.path), args.left); return { ok: true, result: null }; }
        return { ok: false, error: "unknown" };
      },
    };
    const editor = makeEditor("First line.", [createLiveExtension({ pageId: "ended", path: "ended.md", kind: "page" })]);
    try {
      await until(() => expect(socket.sent.filter((type) => type === LIVE_UPDATE).length).toBeGreaterThan(0));
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertContent(" typed");
      const file = `---\ntags: []\n---\n\n${readMarkdown(editor)}\n`;
      const hash = createHash("sha256").update(pageTextKey(file)).digest("hex");
      socket.deliver(encodeLiveMessage(LIVE_ENDED, { vault: vaultId, fileId: "f", sessionId: "s1", seq: 2 }));
      await until(() => expect(order).toEqual([`left:s1:${hash}`, "release"]));
      // Once: closing the page later has no room left to report.
      editor.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(reports).toHaveLength(1);
    } finally {
      if (!editor.isDestroyed) editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  }, 15000);
});
