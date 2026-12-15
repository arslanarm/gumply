import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { deriveFrameKey, encodeLivePayload, encryptLiveFrame, generateVaultKeyBytes, LIVE_KIND_Y_UPDATE } from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { startDeviceSocket, type DeviceSocket } from "../../src/sync/device-socket.js";
import { createLiveOutbox, type LiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { inOutboxTurn, startLiveSession, type LiveJoinCompare, type LivePage, type LiveSession } from "@gumply/sync-engine/live/live-sessions";
import type { LiveClock } from "@gumply/sync-engine/live/live-lag";
import { decodeLiveMessage, encodeLiveMessage, LIVE_AWARENESS_OUT, LIVE_JOIN, LIVE_JOINED, LIVE_UPDATE, LIVE_UPDATE_OUT } from "@gumply/sync-engine/live/live-wire";

const accountId = "00000000-0000-4000-8000-000000000001";
const token = "token";
const REMOTE = { remote: true } as const;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const message = (challenge: string, account: string, device: string) =>
  new TextEncoder().encode(`gumply-device-session/v1\n${challenge}\n${account}\n${device}`);

async function call(baseUrl: string, path: string, options: { method?: string; json?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const res = await fetch(`${baseUrl}${path}`, { method: options.method ?? "GET", headers, body });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

/** Register a device over HTTP, prove its Ed25519 key, and open a real device session. */
async function openDeviceAs(baseUrl: string, name: string): Promise<{ deviceId: string; session: string }> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const authPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const registered = await call(baseUrl, "/api/devices", {
    method: "POST",
    json: { name, publicKey: b64(new Uint8Array(32).fill(7)), authPublicKey: b64(authPublicKey) },
  });
  if (registered.status !== 201) throw new Error(`register ${registered.status}`);
  const deviceId = registered.body!.id as string;
  const challenged = await call(baseUrl, `/api/devices/${deviceId}/challenge`, { method: "POST" });
  const challenge = challenged.body!.challenge as string;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message(challenge, accountId, deviceId)),
  );
  const opened = await call(baseUrl, `/api/devices/${deviceId}/session`, {
    method: "POST",
    json: { challenge, signature: b64(signature) },
  });
  if (opened.status !== 200) throw new Error(`session ${opened.status}`);
  return { deviceId, session: opened.body!.token as string };
}

class YTextPage implements LivePage {
  doc = new Y.Doc();
  text = this.doc.getText("t");
  private readonly handlers = new Set<(update: Uint8Array, origin: unknown) => void>();
  constructor(initial = "") {
    if (initial) this.text.insert(0, initial);
  }
  encodeState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }
  resetTo(state: Uint8Array): void {
    // Replace, don't merge: a joiner must not keep its own independent copy. The local-update
    // listeners move to the new doc (a real renderer re-binds after a reset too).
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state, REMOTE);
    this.doc.destroy();
    this.doc = doc;
    this.text = doc.getText("t");
    for (const handler of this.handlers) this.doc.on("update", handler);
  }
  applyUpdate(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, REMOTE);
  }
  onLocalUpdate(listener: (update: Uint8Array) => void): () => void {
    const handler = (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) listener(update);
    };
    this.handlers.add(handler);
    this.doc.on("update", handler);
    return () => {
      this.handlers.delete(handler);
      this.doc.off("update", handler);
    };
  }
  value(): string {
    return this.text.toString();
  }
}

async function waitFor(check: () => boolean, ms = 6000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * #7iad9fh7: the room on the server has `text`, so the device that started it got its first text
 * there. A device joining sooner finds an empty room and takes another path (no fixed wait for it).
 * Asked as a reader: it sends nothing and leaves at once.
 */
/** The text a stored `.ydoc` state holds. */
const savedText = (state: Uint8Array): string => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc.getText("t").toString();
};

/** How many frames a device's outbox holds for a page. */
const outboxEntries = async (name: string, fileId: string): Promise<number> => {
  try {
    return (JSON.parse(await readFile(join(dir, name, `${fileId}.outbox`), "utf8")) as { entries: unknown[] }).entries.length;
  } catch {
    return 0;
  }
};

async function roomHas(fileId: string, text: string): Promise<void> {
  await expect.poll(async () => {
    const reader = await peer(aDevice, "R", "", fileId, { readOnly: true, mapBeforeReset: () => "mapped" });
    try {
      await reader.session.start();
      return reader.page.value();
    } finally {
      reader.session.stop();
      reader.socket.stop();
    }
  }, { timeout: 10_000, interval: 50 }).toBe(text);
}

function open(socket: DeviceSocket): Promise<void> {
  if (socket.isOpen()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = socket.onOpen(() => {
      off();
      resolve();
    });
  });
}

let dir: string;
let server: TestSyncServer;
let vaultId: string;
let frameKey: CryptoKey;
let aDevice: { deviceId: string; session: string };
let bDevice: { deviceId: string; session: string };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-live-"));
  server = await startTestSyncServer({ accountId });
  vaultId = server.createVault(accountId);
  aDevice = await openDeviceAs(server.baseUrl, "A");
  bDevice = await openDeviceAs(server.baseUrl, "B");
  frameKey = await deriveFrameKey(generateVaultKeyBytes(), vaultId);
});

afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

function outbox(name: string, fileId: string) {
  return createLiveOutbox({
    dir: join(dir, name),
    vaultId,
    fileId,
    keyForEpoch: async () => frameKey,
  });
}

interface Peer {
  socket: DeviceSocket;
  page: YTextPage;
  session: LiveSession;
}

async function peer(
  device: { deviceId: string; session: string },
  name: string,
  initial: string,
  fileId: string,
  options: {
    onPeer?: (info: { device: string; event: "joined" | "left" }) => void;
    retryMs?: number;
    onBeforeBind?: (serverState: Uint8Array) => Promise<string | null | void>;
    keepState?: (state: Uint8Array) => Promise<string | null | void>;
    mapBeforeReset?: (info: LiveJoinCompare) => "mapped" | "unmapped" | undefined | Promise<"mapped" | "unmapped" | undefined>;
    onDiverged?: (copyPath: string) => void;
    endIdleMs?: number;
    awayGraceMs?: number;
    presentMs?: number;
    quietCapMs?: number;
    outboxCompactAt?: number;
    /** Wraps the page's outbox (to slow or count its writes). */
    outboxWrap?: (inner: LiveOutbox) => LiveOutbox;
    /** Makes each frame's sealing take this long (a slow send step). */
    frameKeyDelayMs?: number;
    /** Told when a frame starts being sealed. */
    onFrameKey?: () => void;
    log?: (code: string) => void;
    /** Time for presence and the idle end (a fake clock the test moves). */
    clock?: LiveClock;
    onAwareness?: (info: { device: string }) => void;
    /** Sees the session's own frame listeners (to hand it a frame again, as a late one). */
    onFrameListener?: (listener: (data: Uint8Array) => void) => void;
    readOnly?: boolean;
    seedAllowed?: boolean;
    onIdleEnd?: () => void;
    doc?: {
      load(): Promise<{ state: Uint8Array; sessionId: string } | null>;
      write(state: Uint8Array, sessionId: string): Promise<void>;
      delete(): Promise<void>;
    };
    flush?: () => Promise<void>;
    commit?: () => Promise<{ seq: number }>;
  } = {},
): Promise<Peer> {
  const socket = startDeviceSocket({
    baseUrl: () => server.baseUrl,
    getAccessToken: async () => token,
    getDeviceSession: async () => device.session,
    onText: () => undefined,
    log: () => undefined,
    retryMs: options.retryMs ?? 100,
  });
  await open(socket);
  const page = new YTextPage(initial);
  const tap = options.onFrameListener;
  const session = startLiveSession({
    socket: tap
      ? Object.assign(Object.create(socket) as DeviceSocket, { onBinary: (listener: (data: Uint8Array) => void) => { tap(listener); return socket.onBinary(listener); } })
      : socket,
    identity: { account: accountId, device: device.deviceId, deviceName: name },
    vaultId,
    fileId,
    page,
    outbox: options.outboxWrap ? options.outboxWrap(outbox(name, fileId)) : outbox(name, fileId),
    frameKey: async () => {
      options.onFrameKey?.();
      if (options.frameKeyDelayMs) await new Promise((resolve) => setTimeout(resolve, options.frameKeyDelayMs));
      return { epoch: 1, key: frameKey };
    },
    onPeer: options.onPeer,
    onBeforeBind: options.onBeforeBind,
    ...(options.keepState ? { keepState: options.keepState } : {}),
    onDiverged: options.onDiverged,
    ...(options.mapBeforeReset ? { mapBeforeReset: options.mapBeforeReset } : {}),
    ...(options.endIdleMs !== undefined ? { endIdleMs: options.endIdleMs } : {}),
    ...(options.awayGraceMs !== undefined ? { awayGraceMs: options.awayGraceMs } : {}),
    ...(options.presentMs !== undefined ? { presentMs: options.presentMs } : {}),
    ...(options.quietCapMs !== undefined ? { quietCapMs: options.quietCapMs } : {}),
    ...(options.outboxCompactAt !== undefined ? { outboxCompactAt: options.outboxCompactAt } : {}),
    ...(options.log ? { log: options.log } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.onAwareness ? { onAwareness: options.onAwareness } : {}),
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.seedAllowed === false ? { seedAllowed: false } : {}),
    ...(options.onIdleEnd ? { onIdleEnd: options.onIdleEnd } : {}),
    ...(options.doc ? { doc: options.doc } : {}),
    ...(options.flush ? { flush: options.flush } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
  });
  return { socket, page, session };
}

/**
 * #7d9z4jjh: presence and the idle end on a clock the test moves, in 1 s steps; the room itself
 * (server, sockets, crypto) runs in real time between the steps.
 */
function presenceClock() {
  let time = 0;
  let timers: Array<{ at: number; run: () => void; handle: number }> = [];
  let handles = 0;
  const clock: LiveClock = {
    now: () => time,
    setTimeout: (run, ms) => { handles += 1; timers.push({ at: time + ms, run, handle: handles }); return handles; },
    clearTimeout: (handle) => { timers = timers.filter((timer) => timer.handle !== handle); },
  };
  const advance = async (ms: number) => {
    for (const end = time + ms; time < end;) {
      time = Math.min(end, time + 1_000);
      for (let due = timers.find((t) => t.at <= time); due; due = timers.find((t) => t.at <= time)) {
        timers = timers.filter((t) => t !== due);
        due.run();
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  return { clock, advance, now: () => time };
}

describe("LiveSessions relay (L-W1)", () => {
  /** A real joining peer's `.ydoc`: B joins A over `base`, goes offline, types `unsent`. */
  async function offlineJoiner(fileId: string, base: string, unsent: string) {
    const writes: Array<{ state: Uint8Array; sessionId: string }> = [];
    const doc = {
      load: async () => null,
      write: async (state: Uint8Array, sessionId: string) => { writes.push({ state, sessionId }); },
      delete: async () => undefined,
    };
    const a = await peer(aDevice, "A", base, fileId);
    await a.session.start();
    await roomHas(fileId, base);
    const b = await peer(bDevice, "B", "", fileId, { doc, retryMs: 60_000 });
    await b.session.start();
    // B's `.ydoc` holds the room: it has joined it.
    await waitFor(() => writes.some((write) => savedText(write.state) === base));
    b.socket.drop();
    b.page.text.insert(b.page.text.length, unsent);
    await waitFor(() => writes.some((write) => savedText(write.state).includes(unsent)));
    const expected = writes[writes.length - 1];
    if (!expected) throw new Error("the joining peer wrote no .ydoc");
    return { a, b, fixture: expected };
  }

  it("A seeds; B joins the same session and gets the seed (L-W1-1)", async () => {
    const a = await peer(aDevice, "A", "Hello", "page-1");
    await a.session.start();
    await roomHas("page-1", "Hello");

    const b = await peer(bDevice, "B", "Hello", "page-1");
    await b.session.start();

    expect(b.session.sessionId()).toBe(a.session.sessionId());
    expect(b.page.value()).toBe("Hello");
    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("a local edit on A reaches B", async () => {
    const a = await peer(aDevice, "A", "One", "page-2");
    await a.session.start();
    await roomHas("page-2", "One");
    const b = await peer(bDevice, "B", "One", "page-2");
    await b.session.start();
    expect(b.page.value()).toBe("One");

    a.page.text.insert(a.page.text.length, "!");
    await waitFor(() => b.page.value() === "One!");
    expect(b.page.value()).toBe("One!");

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("resends an edit made while disconnected, and B converges (L-W1-8)", async () => {
    const a = await peer(aDevice, "A", "Base", "page-8");
    await a.session.start();
    await roomHas("page-8", "Base");
    const b = await peer(bDevice, "B", "Base", "page-8");
    await b.session.start();
    expect(b.page.value()).toBe("Base");

    // A's socket drops; the session is still open, so the local edit is written to the outbox
    // before the (failed) send.
    const stored = await outboxEntries("A", "page-8");
    a.socket.stop();
    a.page.text.insert(a.page.text.length, "!");
    await expect.poll(() => outboxEntries("A", "page-8"), { timeout: 6_000, interval: 25 }).toBeGreaterThan(stored);
    a.session.stop();

    // Reconnect with a fresh socket + session over the same page and outbox.
    const socket2 = startDeviceSocket({
      baseUrl: () => server.baseUrl,
      getAccessToken: async () => token,
      getDeviceSession: async () => aDevice.session,
      onText: () => undefined,
      log: () => undefined,
    });
    await open(socket2);
    const session2 = startLiveSession({
      socket: socket2,
      identity: { account: accountId, device: aDevice.deviceId, deviceName: "A" },
      vaultId,
      fileId: "page-8",
      page: a.page,
      outbox: outbox("A", "page-8"),
      frameKey: async () => ({ epoch: 1, key: frameKey }),
    });
    await session2.start();

    await waitFor(() => b.page.value() === "Base!");
    expect(b.page.value()).toBe("Base!");

    session2.stop();
    socket2.stop();
    b.session.stop();
    b.socket.stop();
  }, 15000);

  it("rejects start on a live.error correlated to the join id (L-W1-10)", async () => {
    const socket = startDeviceSocket({
      baseUrl: () => server.baseUrl,
      getAccessToken: async () => token,
      getDeviceSession: async () => aDevice.session,
      onText: () => undefined,
      log: () => undefined,
    });
    await open(socket);
    const session = startLiveSession({
      socket,
      identity: { account: accountId, device: aDevice.deviceId, deviceName: "A" },
      vaultId: "no-such-vault",
      fileId: "nowhere",
      page: new YTextPage("X"),
      outbox: outbox("A", "error"),
      frameKey: async () => ({ epoch: 1, key: frameKey }),
    });
    await expect(session.start()).rejects.toThrow(/live join failed/);
    session.stop();
    socket.stop();
  }, 10000);

  it("drops a replayed frame by (session, device, counter) (L-W1-7)", async () => {
    const a = await peer(aDevice, "A", "R", "page-replay");
    await a.session.start();
    await roomHas("page-replay", "R");
    const b = await peer(bDevice, "B", "R", "page-replay");
    await b.session.start();
    expect(b.page.value()).toBe("R");

    a.page.text.insert(a.page.text.length, "1");
    await waitFor(() => b.page.value() === "R1");
    const before = b.session.lastApplied();

    // Read A's latest frame from its persisted outbox and replay it through a second socket
    // authenticated as the same device. (#juc9yxuj: saves trail sends; wait for the key's own
    // entry, after the seed's.)
    await expect.poll(() => outboxEntries("A", "page-replay"), { timeout: 10_000 }).toBe(2);
    const stored = JSON.parse(await readFile(join(dir, "A", "page-replay.outbox"), "utf8")) as {
      entries: Array<{ frame: string }>;
    };
    const frame = new Uint8Array(Buffer.from(stored.entries[stored.entries.length - 1]!.frame, "base64"));
    const raw = startDeviceSocket({
      baseUrl: () => server.baseUrl,
      getAccessToken: async () => token,
      getDeviceSession: async () => aDevice.session,
      onText: () => undefined,
      log: () => undefined,
    });
    await open(raw);
    let rawJoined = false;
    raw.onBinary((data) => { if (decodeLiveMessage(data).type === LIVE_JOINED) rawJoined = true; });
    let relayed = 0;
    b.socket.onBinary((data) => { if (decodeLiveMessage(data).type === LIVE_UPDATE_OUT) relayed += 1; });
    const sessionId = a.session.sessionId()!;
    raw.sendBinary(encodeLiveMessage(LIVE_JOIN, { vault: vaultId, fileId: "page-replay", sessionId, id: "raw" }));
    await waitFor(() => rawJoined);
    raw.sendBinary(encodeLiveMessage(LIVE_UPDATE, { vault: vaultId, sessionId, id: "raw" }, frame));
    raw.sendBinary(encodeLiveMessage(LIVE_UPDATE, { vault: vaultId, sessionId, id: "raw" }, frame));
    // Both replays reached B; give it a moment to (wrongly) apply them.
    await waitFor(() => relayed >= 2);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // B already applied that counter, so neither duplicate advances its applied index or text.
    expect(b.session.lastApplied()).toBe(before);
    expect(b.page.value()).toBe("R1");

    raw.stop();
    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("leaving relays live.peer to the other device", async () => {
    const peers: Array<{ device: string; event: string }> = [];
    const a = await peer(aDevice, "A", "S", "page-leave", { onPeer: (info) => peers.push(info) });
    await a.session.start();
    await roomHas("page-leave", "S");
    const b = await peer(bDevice, "B", "S", "page-leave");
    await b.session.start();
    await waitFor(() => peers.some((p) => p.device === bDevice.deviceId && p.event === "joined"));

    b.session.stop();
    b.socket.stop();
    await waitFor(() => peers.some((p) => p.device === bDevice.deviceId && p.event === "left"));
    expect(peers).toContainEqual({ device: bDevice.deviceId, event: "left" });

    a.session.stop();
    a.socket.stop();
  }, 15000);

  it("a dropped socket reconnects and replays what it missed (L-W1-5)", async () => {
    const a = await peer(aDevice, "A", "RC", "page-reconnect");
    await a.session.start();
    await roomHas("page-reconnect", "RC");
    const b = await peer(bDevice, "B", "RC", "page-reconnect");
    await b.session.start();
    expect(a.page.value()).toBe("RC");

    // Drop A's connection; B keeps editing while A is away.
    a.socket.drop();
    b.page.text.insert(b.page.text.length, "!");
    await waitFor(() => b.page.value() === "RC!");

    // A's DeviceSocket reconnects, LiveSessions re-joins, and the server replays B's update.
    await waitFor(() => a.page.value() === "RC!");
    expect(a.page.value()).toBe("RC!");

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("both devices edit while offline, both rejoin, and converge (L-W1-11/12)", async () => {
    const a = await peer(aDevice, "A", "B", "page-both");
    await a.session.start();
    await roomHas("page-both", "B");
    const b = await peer(bDevice, "B", "B", "page-both");
    await b.session.start();
    expect(a.page.value()).toBe("B");

    // Both sockets drop; each device edits while offline (the frame is persisted to its outbox).
    a.socket.drop();
    b.socket.drop();
    a.page.text.insert(a.page.text.length, "A");
    b.page.text.insert(b.page.text.length, "B");
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Both reconnect, re-join, replay and resend their outboxes, and converge with nothing lost.
    await waitFor(() => a.page.value() === b.page.value() && a.page.value().includes("A") && a.page.value().includes("B"));
    expect(a.page.value()).toBe(b.page.value());
    expect(a.page.value()).toContain("A");
    expect(a.page.value()).toContain("B");

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("applies a snapshot when the room was compacted past its lastApplied (L-W1-9)", async () => {
    const a = await peer(aDevice, "A", "C", "page-snap");
    await a.session.start();
    await roomHas("page-snap", "C");
    // B reconnects slowly (2 s) so the snapshot lands before it rejoins.
    const b = await peer(bDevice, "B", "C", "page-snap", { retryMs: 2_000 });
    await b.session.start();
    expect(b.page.value()).toBe("C");
    // What a joiner is given now, read as a member who only reads.
    const asJoiner = async (): Promise<{ text: string; history: number | null }> => {
      let history: Uint8Array[] | null = [];
      const reader = await peer(aDevice, "R", "", "page-snap", { readOnly: true, mapBeforeReset: (info) => { history = info.history; return "mapped"; } });
      await reader.session.start();
      reader.session.stop();
      reader.socket.stop();
      return { text: reader.page.value(), history: history && history.length };
    };

    a.page.text.insert(a.page.text.length, "1");
    await waitFor(() => b.page.value() === "C1");
    // B goes offline and stays away long enough for A to edit and compact the room.
    b.socket.drop();
    a.page.text.insert(a.page.text.length, "2");
    await expect.poll(asJoiner).toEqual({ text: "C12", history: 3 });
    // seed(0) + edit(1) + edit(2) => next index 3; the snapshot covers everything below it.
    await a.session.snapshot(3);
    // A joiner isn't told what the room started with any more: that update is gone (#4mftbax5).
    await expect.poll(asJoiner).toEqual({ text: "C12", history: null });
    expect(b.page.value()).toBe("C1");

    // B rejoins with baseIndex 3 > its lastApplied 1: it applies the snapshot then no updates.
    await waitFor(() => b.page.value() === "C12", 6000);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("a joiner with a different file snapshots it before binding (L-W1 start rule)", async () => {
    const a = await peer(aDevice, "A", "REMOTE", "page-bind");
    await a.session.start();
    await roomHas("page-bind", "REMOTE");

    const history: string[] = [];
    const copies: string[] = [];
    const diverged: string[] = [];
    let seenBefore: string | null = null;
    const b = await peer(bDevice, "B", "LOCAL", "page-bind", {
      onBeforeBind: async () => {
        // The document still holds this device's own bytes when the hook runs ...
        seenBefore = b.page.value();
        history.push(b.page.value());
        copies.push(b.page.value());
        return "Conflicts/LOCAL (Gumply sync conflict).md";
      },
      onDiverged: (copyPath) => diverged.push(copyPath),
    });
    await b.session.start();

    // ... and only then does it bind to the session state.
    expect(seenBefore).toBe("LOCAL");
    expect(history).toEqual(["LOCAL"]);
    expect(copies).toEqual(["LOCAL"]);
    expect(diverged).toEqual(["Conflicts/LOCAL (Gumply sync conflict).md"]);
    expect(b.page.value()).toBe("REMOTE");

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("only the device that made the last edit ends an idle session (Must 2)", async () => {
    const aEnds: number[] = [];
    const bEnds: number[] = [];
    const a = await peer(aDevice, "A", "Z", "page-idle", { endIdleMs: 150, presentMs: 0, onIdleEnd: () => aEnds.push(1) });
    await a.session.start();
    await roomHas("page-idle", "Z");
    const b = await peer(bDevice, "B", "Z", "page-idle", { endIdleMs: 150, presentMs: 0, onIdleEnd: () => bEnds.push(1) });
    await b.session.start();

    a.page.text.insert(a.page.text.length, "A");
    await waitFor(() => b.page.value() === "ZA");
    // A edited last, so only A asks to end; B's own window (it started when B got the edit) passes too.
    await waitFor(() => aEnds.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bEnds).toHaveLength(0);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  // #k45ep9f4: a device cut off for longer than the idle time must find its room still there, so
  // what it typed meanwhile merges in (a room ended meanwhile leaves it only a conflict copy).
  it("a device cut off past the idle time comes back to its room, and its typing merges in", async () => {
    const aEnds: number[] = [];
    const bEnds: number[] = [];
    const left: string[] = [];
    const a = await peer(aDevice, "A", "Cut", "page-cut", { endIdleMs: 150, awayGraceMs: 5_000, presentMs: 0, onIdleEnd: () => aEnds.push(1), onPeer: (info) => { if (info.event === "left") left.push(info.device); } });
    await a.session.start();
    await roomHas("page-cut", "Cut");
    const b = await peer(bDevice, "B", "Cut", "page-cut", { endIdleMs: 150, presentMs: 0, onIdleEnd: () => bEnds.push(1) });
    await b.session.start();

    b.socket.holdDown?.(true);
    b.socket.drop();
    await waitFor(() => left.includes(bDevice.deviceId));
    // Both type while B is cut off, and stay idle well past the idle time.
    a.page.text.insert(a.page.text.length, " a");
    b.page.text.insert(b.page.text.length, " b");
    await new Promise((resolve) => setTimeout(resolve, 600));
    // A edited last as far as it knows, but B may be back; B can't know what A typed.
    expect(aEnds).toHaveLength(0);
    expect(bEnds).toHaveLength(0);

    b.socket.holdDown?.(false);
    await waitFor(() => a.page.value() === b.page.value() && a.page.value().includes(" a") && a.page.value().includes(" b"));
    // Back in the room, the idle end runs again, on one device only: B's typing came last to both.
    await waitFor(() => bEnds.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(aEnds).toHaveLength(0);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("a room whose other device doesn't come back ends once the grace is over; one that came back doesn't wait", async () => {
    const aEnds: number[] = [];
    const left: string[] = [];
    const joined: string[] = [];
    const a = await peer(aDevice, "A", "Gone", "page-gone", {
      endIdleMs: 150,
      awayGraceMs: 1_500,
      presentMs: 0,
      onIdleEnd: () => aEnds.push(Date.now()),
      onPeer: (info) => (info.event === "left" ? left : joined).push(info.device),
    });
    await a.session.start();
    await roomHas("page-gone", "Gone");
    const b = await peer(bDevice, "B", "Gone", "page-gone");
    await b.session.start();

    // B drops and is back at once: A's end doesn't wait for it.
    const joins = joined.length;
    b.socket.drop();
    await waitFor(() => left.includes(bDevice.deviceId) && joined.length > joins);
    const typedAt = Date.now();
    a.page.text.insert(a.page.text.length, " 1");
    await waitFor(() => aEnds.length > 0);
    expect(aEnds[0]! - typedAt).toBeLessThan(1_200);

    // B goes for good: A's end waits out the grace from when B left, then happens.
    b.socket.holdDown?.(true);
    b.socket.drop();
    const leftAt = Date.now();
    await waitFor(() => left.filter((device) => device === bDevice.deviceId).length === 2);
    a.page.text.insert(a.page.text.length, " 2");
    const before = aEnds.length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(aEnds).toHaveLength(before);
    await waitFor(() => aEnds.length > before);
    expect(aEnds.at(-1)! - leftAt).toBeGreaterThanOrEqual(1_400);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  // #tazsvybk: quiet must not end a room another device is in: the page would stop being live
  // for both, with nothing to bring it back.
  const heartbeat = (p: Peer) => {
    const timer = setInterval(() => p.session.awareness(new Uint8Array([1])), 100);
    return () => clearInterval(timer);
  };
  it("quiet doesn't end a room another device is still in; it ends once that device has gone quiet", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Here", "page-here", { endIdleMs: 150, presentMs: 600, onIdleEnd: () => aEnds.push(Date.now()) });
    await a.session.start();
    await roomHas("page-here", "Here");
    const b = await peer(bDevice, "B", "Here", "page-here");
    await b.session.start();
    const stopBeat = heartbeat(b);

    // (Counted from here: A's own seed may have run out its idle time before B came.)
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => b.page.value() === "Here a");
    // Well past the idle time (and past what B's joining alone counts for): B is still heard from.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(aEnds).toHaveLength(before);

    // B stays in the room but goes silent (a connection gone without a word): A ends after the window.
    stopBeat();
    const silentAt = Date.now();
    await waitFor(() => aEnds.length > before);
    expect(aEnds[before]! - silentAt).toBeGreaterThanOrEqual(400);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("a joiner, never told who was in the room before it, doesn't end it while that device is heard from", async () => {
    const bEnds: number[] = [];
    const a = await peer(aDevice, "A", "First", "page-first");
    await a.session.start();
    await roomHas("page-first", "First");
    const stopBeat = heartbeat(a);
    const b = await peer(bDevice, "B", "First", "page-first", { endIdleMs: 150, presentMs: 600, onIdleEnd: () => bEnds.push(1) });
    await b.session.start();

    b.page.text.insert(b.page.text.length, " b");
    await waitFor(() => a.page.value() === "First b");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(bEnds).toHaveLength(0);
    stopBeat();
    await waitFor(() => bEnds.length > 0);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("a device that joins counts as in the room before it says anything", async () => {
    const aEnds: number[] = [];
    const joined: string[] = [];
    const a = await peer(aDevice, "A", "Hi", "page-hi", { endIdleMs: 150, presentMs: 900, onIdleEnd: () => aEnds.push(Date.now()), onPeer: (info) => { if (info.event === "joined") joined.push(info.device); } });
    await a.session.start();
    await roomHas("page-hi", "Hi");
    const b = await peer(bDevice, "B", "Hi", "page-hi");
    await b.session.start();
    await waitFor(() => joined.includes(bDevice.deviceId));
    const joinedAt = Date.now();
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => aEnds.length > before);
    expect(aEnds[before]! - joinedAt).toBeGreaterThanOrEqual(700);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("an update from another device counts as hearing from it, as its heartbeat does", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Up", "page-up", { endIdleMs: 150, presentMs: 900, onIdleEnd: () => aEnds.push(Date.now()) });
    await a.session.start();
    await roomHas("page-up", "Up");
    const b = await peer(bDevice, "B", "Up", "page-up");
    await b.session.start();
    // B's joining is long past the window; only its typing says it is still here.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    b.page.text.insert(b.page.text.length, " b");
    await waitFor(() => a.page.value() === "Up b");
    const heardAt = Date.now();
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => aEnds.length > before);
    expect(aEnds[before]! - heardAt).toBeGreaterThanOrEqual(700);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("by default, a device heard from a moment ago keeps the room", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Def", "page-def", { endIdleMs: 150, onIdleEnd: () => aEnds.push(1) });
    await a.session.start();
    await roomHas("page-def", "Def");
    const b = await peer(bDevice, "B", "Def", "page-def");
    await b.session.start();
    b.session.awareness(new Uint8Array([1]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(aEnds).toHaveLength(before);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("#7d9z4jjh (fake clock, default times): an open page's awareness renewal keeps its device present; once it leaves, the room ends at idle", async () => {
    const { clock, advance, now } = presenceClock();
    const aEnds: number[] = [];
    const peerEvents: string[] = [];
    let heardAwareness = 0;
    const logs: string[] = [];
    const a = await peer(aDevice, "A", "Open", "page-open", {
      clock,
      log: (code) => logs.push(code),
      onIdleEnd: () => aEnds.push(now()),
      // (Only B's: the reader `roomHas` uses joins and leaves too.)
      onPeer: (info) => { if (info.device === bDevice.deviceId) peerEvents.push(info.event); },
      onAwareness: () => { heardAwareness += 1; },
    });
    await a.session.start();
    await roomHas("page-open", "Open");
    const b = await peer(bDevice, "B", "Open", "page-open");
    await b.session.start();
    await waitFor(() => peerEvents.includes("joined"));
    // A typed last: A is the device that ends the room.
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => b.page.value() === "Open a");

    // B's page stays open: its awareness is renewed every 15 s (y-protocols). Five minutes on, far
    // past the idle time and the 90 s a device counts as here, A still keeps the room.
    for (let beat = 0; beat < 20; beat += 1) {
      const before = heardAwareness;
      b.session.awareness(new Uint8Array([1]));
      await waitFor(() => heardAwareness > before);
      await advance(15_000);
    }
    expect(aEnds).toEqual([]);

    // B leaves the page: A holds the room through the grace for a lost connection (120 s), then
    // ends it at the next idle look.
    b.session.stop();
    await waitFor(() => peerEvents.includes("left"));
    const leftAt = now();
    await advance(119_000);
    expect(aEnds).toEqual([]);
    await advance(40_000);
    expect(aEnds).toHaveLength(1);
    expect(aEnds[0]! - leftAt).toBeLessThanOrEqual(120_000 + 30_000);
    // What the log said, in codes and counts only (§1.3): no device, page or person.
    const presence = logs.filter((code) => code.startsWith("live_presence:"));
    for (const code of presence) expect(code).toMatch(/^live_presence:[a-z_]+:present=\d+:away=\d+$/);
    expect(presence).toContain("live_presence:idle_wait_present:present=1:away=0");
    expect(presence).toContain("live_presence:peer_left:present=0:away=1");
    expect(presence.at(-1)).toBe("live_presence:idle_end:present=0:away=1");
    expect(logs.join("\n")).not.toContain(bDevice.deviceId);
    expect(logs.join("\n")).not.toContain("page-open");

    a.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 30000);

  it("#n44wbb6y: a join logs what it found (the room empty, or its state compared with the file)", async () => {
    const logsA: string[] = [];
    const logsB: string[] = [];
    // A may not seed: the room it opens stays without a state.
    const a = await peer(aDevice, "A", "Empty", "page-join-empty", { seedAllowed: false, log: (code) => logsA.push(code) });
    await a.session.start();
    const b = await peer(bDevice, "B", "Empty", "page-join-empty", { log: (code) => logsB.push(code) });
    await b.session.start();
    expect(logsA.filter((code) => code.startsWith("live_join_state:"))).toEqual(["live_join_state:seed"]);
    expect(logsB.filter((code) => code.startsWith("live_join_state:"))).toEqual(["live_join_state:empty"]);
    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();

    const logsC: string[] = [];
    const c = await peer(aDevice, "A", "Full", "page-join-full");
    await c.session.start();
    await roomHas("page-join-full", "Full");
    const d = await peer(bDevice, "B", "Full", "page-join-full", { log: (code) => logsC.push(code) });
    await d.session.start();
    expect(logsC.filter((code) => code.startsWith("live_join_state:") || code.startsWith("live_join_mapped:")))
      .toEqual(["live_join_state:compared", "live_join_mapped:none"]);
    expect(logsB.filter((code) => code.startsWith("live_join_mapped:"))).toEqual([]);
    c.session.stop();
    d.session.stop();
    c.socket.stop();
    d.socket.stop();
  }, 20000);

  for (const [name, typedMeanwhile] of [["with nothing new in the room", false], ["after the other device typed", true]] as const) {
    it(`#n44wbb6y: a rejoin logs rejoin, never empty or compared (${name})`, async () => {
      const fileId = `page-rejoin-state-${typedMeanwhile ? "typed" : "quiet"}`;
      const logs: string[] = [];
      const a = await peer(aDevice, "A", "RJ", fileId, { log: (code) => logs.push(code) });
      await a.session.start();
      await roomHas(fileId, "RJ");
      const b = await peer(bDevice, "B", "RJ", fileId);
      await b.session.start();
      const joins = () => logs.filter((code) => code.startsWith("live_join_state:"));
      a.socket.drop();
      if (typedMeanwhile) {
        b.page.text.insert(b.page.text.length, "!");
        await waitFor(() => a.page.value() === "RJ!");
      }
      await waitFor(() => joins().length === 2);
      expect(joins()).toEqual(["live_join_state:seed", "live_join_state:rejoin"]);
      a.session.stop();
      b.session.stop();
      a.socket.stop();
      b.socket.stop();
    }, 15000);
  }

  it("#n44wbb6y: a rejoin to a room that still has no state logs rejoin, not empty", async () => {
    // A rejoin is sent the room's whole stored state, so it is empty only when the room never had
    // one: here A opened it and may not seed.
    const logs: string[] = [];
    const a = await peer(aDevice, "A", "Never", "page-rejoin-empty", { seedAllowed: false, log: (code) => logs.push(code) });
    await a.session.start();
    const joins = () => logs.filter((code) => code.startsWith("live_join_state:"));
    a.socket.drop();
    await waitFor(() => joins().length === 2);
    expect(joins()).toEqual(["live_join_state:seed", "live_join_state:rejoin"]);
    a.session.stop();
    a.socket.stop();
  }, 15000);

  it("#n44wbb6y: a resume from another session logs stale", async () => {
    const { a, b, fixture } = await offlineJoiner("page-stale-state-src", "BASE", "UNSENT");
    const logs: string[] = [];
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    const c = await peer(aDevice, "C", "OTHER", "page-stale-state-dst", { doc, log: (code) => logs.push(code), onBeforeBind: async () => "copy.md" });
    await c.session.start();
    expect(logs.filter((code) => code.startsWith("live_join_state:"))).toEqual(["live_join_state:stale"]);
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("#qh4q9byk: a join that fails with a code that isn't one logs internal, never its text", async () => {
    const a = await peer(aDevice, "A", "Fails", "page-join-fails-text");
    await a.session.start();
    await roomHas("page-join-fails-text", "Fails");
    const logs: string[] = [];
    const b = await peer(bDevice, "B", "Fails", "page-join-fails-text", {
      log: (code) => logs.push(code),
      mapBeforeReset: () => { throw Object.assign(new Error("compare broke"), { code: "open '/home/someone/Notes/Secret plan.md'" }); },
    });
    await expect(b.session.start()).rejects.toThrow();
    expect(logs).toContain("live_start_failed:internal");
    expect(logs.filter((line) => /Secret|someone|\//.test(line))).toEqual([]);
    b.session.stop();
    a.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  it("#n44wbb6y: a join that fails after the room answered logs a code before it stops", async () => {
    const a = await peer(aDevice, "A", "Fails", "page-join-fails");
    await a.session.start();
    await roomHas("page-join-fails", "Fails");
    const logs: string[] = [];
    const b = await peer(bDevice, "B", "Fails", "page-join-fails", {
      log: (code) => logs.push(code),
      mapBeforeReset: () => { throw Object.assign(new Error("compare broke"), { code: "compare_broke" }); },
    });
    await expect(b.session.start()).rejects.toThrow();
    expect(logs).toContain("live_start_failed:compare_broke");
    b.session.stop();
    a.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("#82nmu3ma (fake clock, default times): a late awareness from a device that left doesn't make it present again; the room still ends at grace plus idle", async () => {
    const { clock, advance, now } = presenceClock();
    const aEnds: number[] = [];
    const peerEvents: string[] = [];
    const logs: string[] = [];
    const listeners: Array<(data: Uint8Array) => void> = [];
    const a = await peer(aDevice, "A", "Late", "page-late-aw", {
      clock,
      log: (code) => logs.push(code),
      onIdleEnd: () => aEnds.push(now()),
      onPeer: (info) => { if (info.device === bDevice.deviceId) peerEvents.push(info.event); },
      onFrameListener: (listener) => listeners.push(listener),
    });
    // What reaches A's connection: B's awareness frames, as the server relays them.
    let fromB: Uint8Array | null = null;
    a.socket.onBinary((data) => { if (decodeLiveMessage(data).type === LIVE_AWARENESS_OUT) fromB = data; });
    await a.session.start();
    await roomHas("page-late-aw", "Late");
    const b = await peer(bDevice, "B", "Late", "page-late-aw");
    await b.session.start();
    await waitFor(() => peerEvents.includes("joined"));
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => b.page.value() === "Late a");
    b.session.awareness(new Uint8Array([1]));
    await waitFor(() => fromB !== null);

    b.session.stop();
    await waitFor(() => peerEvents.includes("left"));
    const leftAt = now();
    // 100 s after B left, its awareness comes in late (as one sent just before the leave, held up).
    await advance(100_000);
    expect(aEnds).toEqual([]);
    for (const listener of listeners) listener(fromB!);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Without the guard, B would count as here until 190 s and the room would wait past it.
    await advance(60_000);
    expect(aEnds).toHaveLength(1);
    expect(aEnds[0]! - leftAt).toBeLessThanOrEqual(120_000 + 30_000);
    const presence = logs.filter((code) => code.startsWith("live_presence:"));
    expect(presence).not.toContain("live_presence:idle_wait_present:present=1:away=1");
    expect(presence.at(-1)).toBe("live_presence:idle_end:present=0:away=1");

    a.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 30000);

  it("#7d9z4jjh (fake clock, default times): a device still in the room but silent stops counting 90 s after it was last heard", async () => {
    const { clock, advance, now } = presenceClock();
    const aEnds: number[] = [];
    const peerEvents: string[] = [];
    let heardAwareness = 0;
    const a = await peer(aDevice, "A", "Quiet", "page-quiet", {
      clock,
      onIdleEnd: () => aEnds.push(now()),
      onPeer: (info) => { if (info.device === bDevice.deviceId) peerEvents.push(info.event); },
      onAwareness: () => { heardAwareness += 1; },
    });
    await a.session.start();
    await roomHas("page-quiet", "Quiet");
    const b = await peer(bDevice, "B", "Quiet", "page-quiet");
    await b.session.start();
    await waitFor(() => peerEvents.includes("joined"));
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => b.page.value() === "Quiet a");
    await advance(60_000);
    b.session.awareness(new Uint8Array([1]));
    await waitFor(() => heardAwareness > 0);
    const lastHeard = now();
    // No word from B after this, and no leave: B counts as here for 90 s, then A ends the room.
    await advance(89_000);
    expect(aEnds).toEqual([]);
    await advance(40_000);
    expect(aEnds).toHaveLength(1);
    expect(aEnds[0]! - lastHeard).toBeGreaterThanOrEqual(90_000);
    expect(peerEvents).not.toContain("left");

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 30000);

  it("a room with no update for the cap ends even with another device in it, its heartbeat going on", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Night", "page-night", { endIdleMs: 150, presentMs: 60_000, quietCapMs: 900, onIdleEnd: () => aEnds.push(Date.now()) });
    await a.session.start();
    await roomHas("page-night", "Night");
    const b = await peer(bDevice, "B", "Night", "page-night");
    await b.session.start();
    // Only awareness from B the whole time: it is in the room, but nobody types.
    const stopBeat = heartbeat(b);
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    const typedAt = Date.now();
    await waitFor(() => aEnds.length > before, 4_000);
    const waited = aEnds[before]! - typedAt;
    expect(waited).toBeGreaterThanOrEqual(800);
    expect(waited).toBeLessThan(2_000);
    stopBeat();

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("an update before the cap starts it again", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Late", "page-late", { endIdleMs: 150, presentMs: 60_000, quietCapMs: 1_000, onIdleEnd: () => aEnds.push(Date.now()) });
    await a.session.start();
    await roomHas("page-late", "Late");
    const b = await peer(bDevice, "B", "Late", "page-late");
    await b.session.start();
    const stopBeat = heartbeat(b);
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " 1");
    // At 9/10 of the cap, one more key: the quiet starts over.
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(aEnds).toHaveLength(before);
    a.page.text.insert(a.page.text.length, " 2");
    const againAt = Date.now();
    await waitFor(() => aEnds.length > before, 4_000);
    expect(aEnds[before]! - againAt).toBeGreaterThanOrEqual(900);
    stopBeat();

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("this device's own frames, from another window of it, don't count as another device", async () => {
    const aEnds: number[] = [];
    const a = await peer(aDevice, "A", "Me", "page-me", { endIdleMs: 150, presentMs: 60_000, onIdleEnd: () => aEnds.push(1) });
    await a.session.start();
    await roomHas("page-me", "Me");
    const again = await peer(aDevice, "A", "Me", "page-me");
    await again.session.start();
    const stopBeat = heartbeat(again);
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => aEnds.length > before, 3_000);
    stopBeat();

    a.session.stop();
    again.session.stop();
    a.socket.stop();
    again.socket.stop();
  }, 20000);

  it("a device that left the room no longer counts as in it: the end waits only for the grace", async () => {
    const aEnds: number[] = [];
    const left: string[] = [];
    const a = await peer(aDevice, "A", "Bye", "page-bye", {
      endIdleMs: 150,
      awayGraceMs: 300,
      presentMs: 60_000,
      onIdleEnd: () => aEnds.push(1),
      onPeer: (info) => { if (info.event === "left") left.push(info.device); },
    });
    await a.session.start();
    await roomHas("page-bye", "Bye");
    const b = await peer(bDevice, "B", "Bye", "page-bye");
    await b.session.start();
    b.session.awareness(new Uint8Array([1]));
    b.session.stop();
    await waitFor(() => left.includes(bDevice.deviceId));
    const before = aEnds.length;
    a.page.text.insert(a.page.text.length, " a");
    await waitFor(() => aEnds.length > before, 3_000);

    a.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  // #ew4nn2je: in Firefox an outbox write takes hundreds of ms; keys must not wait for it.
  it("keys go out without waiting for the outbox, and the frames sent during one write are saved in the next", async () => {
    const writes: number[] = [];
    // While closed, every outbox write waits: what reaches B meanwhile was sent before being saved.
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const gated = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(frames) {
        writes.push(frames.length);
        if (gate) await gate;
        return inner.appendAll(frames);
      },
    });
    const failures: string[] = [];
    const a = await peer(aDevice, "A", "Hold", "page-hold", { outboxWrap: gated, log: (code) => { if (code.includes("failed")) failures.push(code); } });
    await a.session.start();
    await roomHas("page-hold", "Hold");
    const b = await peer(bDevice, "B", "Hold", "page-hold");
    await b.session.start();
    // The seed's frame is saved first.
    await expect.poll(() => outboxEntries("A", "page-hold"), { timeout: 5_000 }).toBeGreaterThan(0);
    const before = writes.length;
    const saved = await outboxEntries("A", "page-hold");
    gate = new Promise<void>((resolve) => { open = resolve; });
    // Ten keys 20 ms apart: each is a frame of its own (the send step is quick here).
    let typed = "";
    for (let i = 0; i < 10; i += 1) {
      a.page.text.insert(a.page.text.length, String(i));
      typed += String(i);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // All of them reach B with no write done.
    await waitFor(() => b.page.value() === `Hold${typed}`, 10_000);
    expect(await outboxEntries("A", "page-hold")).toBe(saved);
    // Then all ten are saved, in two writes: the first frame's, then the rest together.
    open();
    await expect.poll(() => outboxEntries("A", "page-hold"), { timeout: 5_000 }).toBe(saved + 10);
    expect(writes.slice(before)).toEqual([1, 9]);
    expect(failures).toEqual([]);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 30000);

  // #ew4nn2je: what is typed while a frame is being sealed leaves as one frame.
  it("keys typed while a send is in flight go out together, and the other device gets them all", async () => {
    let frames = 0;
    const counting = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(sent) {
        frames += sent.length;
        return inner.appendAll(sent);
      },
    });
    const failures: string[] = [];
    let sealing = 0;
    const a = await peer(aDevice, "A", "Burst", "page-burst", { outboxWrap: counting, frameKeyDelayMs: 100, onFrameKey: () => { sealing += 1; }, log: (code) => { if (code.includes("failed")) failures.push(code); } });
    await a.session.start();
    await roomHas("page-burst", "Burst");
    const b = await peer(bDevice, "B", "Burst", "page-burst");
    await b.session.start();
    // #juc9yxuj: wait on state, not on time: the seed's frame is saved (saves trail sends), and
    // nothing else of A's is waiting to be.
    await expect.poll(async () => frames >= 1 && (await outbox("A", "page-burst").load()).entries.length === frames, { timeout: 10_000 }).toBe(true);
    const before = frames;
    const sealedBefore = sealing;
    // One key; once its frame is being sealed (100 ms), 29 more.
    a.page.text.insert(a.page.text.length, "0");
    await waitFor(() => sealing > sealedBefore);
    let typed = "0";
    for (let i = 1; i < 30; i += 1) {
      a.page.text.insert(a.page.text.length, String(i % 10));
      typed += String(i % 10);
    }
    // B gets every key, in order.
    await waitFor(() => b.page.value() === `Burst${typed}`, 10_000);
    // Two frames saved (saves trail sends): the first key's, then the 29 together...
    await expect.poll(() => frames - before, { timeout: 10_000 }).toBe(2);
    expect(sealing - sealedBefore).toBe(2);
    // ...and no third one after them.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames - before).toBe(2);
    // And no step failed on finding its keys already sent.
    expect(failures).toEqual([]);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("the sender logs how long its keys waited to be sent, and the receiver how long frames waited to be applied", async () => {
    const logsA: string[] = [];
    const logsB: string[] = [];
    const a = await peer(aDevice, "A", "Lag", "page-lag", { frameKeyDelayMs: 150, log: (code) => logsA.push(code) });
    await a.session.start();
    await roomHas("page-lag", "Lag");
    const b = await peer(bDevice, "B", "Lag", "page-lag", { log: (code) => logsB.push(code) });
    await b.session.start();
    await new Promise((resolve) => setTimeout(resolve, 400));
    // One key, then nine more 10 ms apart while its 150 ms send step runs: those go out together after it.
    a.page.text.insert(a.page.text.length, "x");
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (let i = 0; i < 9; i += 1) {
      a.page.text.insert(a.page.text.length, "x");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await waitFor(() => b.page.value() === "Lag" + "x".repeat(10), 10_000);
    // Stopping logs the window so far (a running session logs every 10 s).
    a.session.stop();
    b.session.stop();
    const parse = (logs: string[], prefix: string) =>
      logs.filter((code) => code.startsWith(prefix)).map((code) => code.slice(prefix.length).split(":").map(Number));
    const sent = parse(logsA, "live_send_lag_ms:");
    expect(sent).toHaveLength(1);
    const [p50, max, count] = sent[0]!;
    // The second key waited from when it was typed (~30 ms in) through the first step (to ~150 ms)
    // and its own (150 ms): ~270 ms. Timed from the batch's last key or the step's start it'd be ~150.
    expect(max).toBeGreaterThanOrEqual(230);
    expect(p50).toBeLessThanOrEqual(max!);
    expect(count).toBeGreaterThanOrEqual(2);
    const received = parse(logsB, "live_recv_lag_ms:");
    expect(received).toHaveLength(1);
    expect(received[0]![2]).toBeGreaterThanOrEqual(1);
    // B typed nothing and A received nothing: neither logs the other side's figure.
    expect(parse(logsB, "live_send_lag_ms:")).toEqual([]);
    expect(parse(logsA, "live_recv_lag_ms:")).toEqual([]);
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("a long session's outbox is merged into one entry past the limit, and a rejoin still delivers it", async () => {
    const compactions: string[] = [];
    const a = await peer(aDevice, "A", "Long", "page-long", { outboxCompactAt: 4, retryMs: 60_000, log: (code) => { if (code.startsWith("live_outbox_compacted")) compactions.push(code); } });
    await a.session.start();
    await roomHas("page-long", "Long");
    const b = await peer(bDevice, "B", "Long", "page-long");
    await b.session.start();
    for (let i = 0; i < 12; i += 1) {
      a.page.text.insert(a.page.text.length, `-${i}`);
      await waitFor(() => b.page.value().endsWith(`-${i}`));
    }
    // #ycdhw2ag: saves trail the sends (send-first), so wait until the stored entries hold all of
    // A's typing; a count alone passes at once on an outbox that isn't written yet.
    const stored = async (): Promise<string> => {
      const { entries } = await outbox("A", "page-long").load();
      const merged = new Y.Doc();
      if (entries.length > 0) Y.applyUpdate(merged, Y.mergeUpdates(entries.map((entry) => entry.update)));
      return merged.getText("t").toString();
    };
    await expect.poll(stored, { timeout: 10_000 }).toContain("-11");
    const text = await stored();
    for (let i = 0; i < 12; i += 1) expect(text).toContain(`-${i}`);
    // Past the limit, merged into few entries. (A save writes its frames first and merges after,
    // in the same turn: wait for the merge too, now that an empty outbox can't pass for it.)
    await expect.poll(() => outboxEntries("A", "page-long"), { timeout: 10_000 }).toBeLessThanOrEqual(5);
    // Merged once past the limit, not again on every send after it.
    expect(compactions.length).toBeLessThanOrEqual(3);

    // A is cut off and types on, past the limit again: the merge then holds frames the server
    // never got. Back in the room, B gets every one of them.
    a.socket.holdDown?.(true);
    a.socket.drop();
    const merges = compactions.length;
    for (let i = 0; i < 8; i += 1) {
      a.page.text.insert(a.page.text.length, ` off${i}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await waitFor(() => compactions.length > merges);
    a.socket.holdDown?.(false);
    await waitFor(() => b.page.value().endsWith(" off7"), 10_000);
    expect(b.page.value()).toBe(a.page.value());

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("an end with nothing committed keeps the outbox", async () => {
    const a = await peer(aDevice, "A", "Keep", "page-keep", { flush: async () => undefined });
    await a.session.start();
    await roomHas("page-keep", "Keep");
    // The room's first text (A's seed) is saved first; then the key typed.
    await expect.poll(() => outboxEntries("A", "page-keep"), { timeout: 3_000 }).toBe(1);
    a.page.text.insert(a.page.text.length, " typed");
    await expect.poll(() => outboxEntries("A", "page-keep"), { timeout: 3_000 }).toBe(2);
    await a.session.finish();
    expect(await outboxEntries("A", "page-keep")).toBe(2);
    a.session.stop();
    a.socket.stop();
  }, 20000);

  it("a join drops another session's entries, and the end commit drops the session's own; a failed end keeps them", async () => {
    // An entry left from an earlier room on this page.
    const old = await encryptLiveFrame({
      frameKey,
      epoch: 1,
      sender: { account: accountId, device: aDevice.deviceId },
      counter: 0,
      vaultId,
      fileId: "page-drop",
      sessionId: "an-old-room",
      kind: LIVE_KIND_Y_UPDATE,
      // Text the server never got (an empty update would count as stored anyway).
      payload: encodeLivePayload("A", (() => { const doc = new Y.Doc(); doc.getText("t").insert(0, "old room text"); return Y.encodeStateAsUpdate(doc); })()),
    });
    await outbox("A", "page-drop").append(old, "an-old-room");
    let commits = 0;
    let failCommit = true;
    const kept: Uint8Array[] = [];
    const a = await peer(aDevice, "A", "Drop", "page-drop", {
      // #5tuxvscu: the old room's entry goes only once its text is kept.
      keepState: async (state) => { kept.push(state); return "copy.md"; },
      flush: async () => undefined,
      commit: async () => {
        commits += 1;
        if (failCommit) throw new Error("offline");
        return { seq: 1 };
      },
    });
    await a.session.start();
    await roomHas("page-drop", "Drop");
    const sessions = async () => (await outbox("A", "page-drop").load()).entries.map((entry) => entry.sessionId);
    await expect.poll(sessions, { timeout: 3_000 }).not.toContain("an-old-room");
    const keptText = new YTextPage();
    Y.applyUpdate(keptText.doc, kept[0]!, REMOTE);
    expect(keptText.value()).toBe("old room text");

    // The room's first text (A's seed) is saved first; then the key typed.
    await expect.poll(sessions, { timeout: 3_000 }).toHaveLength(1);
    a.page.text.insert(a.page.text.length, " typed");
    await expect.poll(sessions, { timeout: 3_000 }).toHaveLength(2);
    // The end commit fails: what was typed stays in the outbox.
    await expect(a.session.finish()).rejects.toThrow("offline");
    expect(commits).toBe(1);
    expect(await sessions()).toHaveLength(2);
    // It is stored: the entries go.
    failCommit = false;
    await a.session.finish();
    expect(await sessions()).toEqual([]);

    a.session.stop();
    a.socket.stop();
  }, 20000);

  describe("#5tuxvscu: text typed in an earlier room that never reached the file or the room is kept on the next join", () => {
    /** An entry of an earlier room: text the server never got, and (here) not in the page's file. */
    const oldEntry = async (fileId: string, device: { deviceId: string }, name: string, room = "an-earlier-room", text = "typed before the app quit") => {
      const frame = await encryptLiveFrame({
        frameKey,
        epoch: 1,
        sender: { account: accountId, device: device.deviceId },
        counter: 0,
        vaultId,
        fileId,
        sessionId: room,
        kind: LIVE_KIND_Y_UPDATE,
        payload: encodeLivePayload(name, (() => { const doc = new Y.Doc(); doc.getText("t").insert(0, text); return Y.encodeStateAsUpdate(doc); })()),
      });
      await outbox(name, fileId).append(frame, room);
    };
    const keptIn = (bytes: Uint8Array[]) => bytes.map((state) => {
      const page = new YTextPage();
      Y.applyUpdate(page.doc, state, REMOTE);
      return page.value();
    });

    it("the device opens a new room (seed): the text is on the page or kept", async () => {
      await oldEntry("page-kept-seed", aDevice, "A");
      const kept: Uint8Array[] = [];
      const a = await peer(aDevice, "A", "File text", "page-kept-seed", { keepState: async (state) => { kept.push(state); return "copy.md"; } });
      await a.session.start();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const anywhere = [a.page.value(), ...keptIn(kept)].join("\n");
      expect(anywhere).toContain("typed before the app quit");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("the device joins another device's new room (bind): the text is on the page or kept", async () => {
      const a = await peer(aDevice, "A", "File text", "page-kept-bind");
      await a.session.start();
      await roomHas("page-kept-bind", "File text");
      await oldEntry("page-kept-bind", bDevice, "B");
      const kept: Uint8Array[] = [];
      const b = await peer(bDevice, "B", "File text", "page-kept-bind", { keepState: async (state) => { kept.push(state); return "copy.md"; } });
      await b.session.start();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const anywhere = [b.page.value(), ...keptIn(kept)].join("\n");
      expect(anywhere).toContain("typed before the app quit");
      a.session.stop();
      b.session.stop();
      a.socket.stop();
      b.socket.stop();
    }, 20000);

    it("kept once, the entries go: the next join keeps nothing again", async () => {
      await oldEntry("page-kept-once", aDevice, "A");
      const kept: Uint8Array[] = [];
      const keepState = async (state: Uint8Array) => { kept.push(state); return "copy.md"; };
      const diverged: string[] = [];
      const a = await peer(aDevice, "A", "File text", "page-kept-once", { keepState, onDiverged: (copyPath) => diverged.push(copyPath) });
      await a.session.start();
      expect(kept).toHaveLength(1);
      expect(diverged).toEqual(["copy.md"]);
      const sessions = async () => (await outbox("A", "page-kept-once").load()).entries.map((entry) => entry.sessionId);
      // #wwhkyrpt: the outbox prune write no longer holds the join; wait for the file, not the join.
      await expect.poll(sessions).not.toContain("an-earlier-room");
      a.socket.drop();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(kept).toHaveLength(1);
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("two earlier rooms, one kept and one not: only the kept room's entries go", async () => {
      await oldEntry("page-two-rooms", aDevice, "A", "room-one", "first room text");
      await oldEntry("page-two-rooms", aDevice, "A", "room-two", "second room text");
      const keptTexts: string[] = [];
      const keepState = async (state: Uint8Array) => {
        const text = keptIn([state])[0]!;
        if (text.includes("second")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        keptTexts.push(text);
        return "copy.md";
      };
      const a = await peer(aDevice, "A", "File text", "page-two-rooms", { keepState });
      await a.session.start();
      expect(keptTexts).toEqual(["first room text"]);
      const left = async () => (await outbox("A", "page-two-rooms").load()).entries.map((entry) => entry.sessionId);
      await expect.poll(left).toContain("room-two");
      await expect.poll(left).not.toContain("room-one");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    for (const kind of ["typed", "deleted"] as const) it(`an earlier room whose entries can't be read without its state (no .ydoc, ${kind}) is held, never dropped`, async () => {
      // The room's text before this device typed: never stored here (the .ydoc didn't land).
      const base = new Y.Doc();
      base.getText("t").insert(0, "room text");
      const before = Y.encodeStateVector(base);
      if (kind === "typed") base.getText("t").insert(9, " typed after");
      else base.getText("t").delete(0, 5);
      // A delete adds nothing to the state vector: encoded against it, the update is its delete set alone.
      const typed = Y.encodeStateAsUpdate(base, kind === "typed" ? before : Y.encodeStateVector(base));
      const fileId = `page-held-pending-${kind}`;
      const frame = await encryptLiveFrame({
        frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 0, vaultId, fileId, sessionId: "an-earlier-room",
        kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("A", typed),
      });
      await outbox("A", fileId).append(frame, "an-earlier-room");
      const kept: Uint8Array[] = [];
      const logs: string[] = [];
      const a = await peer(aDevice, "A", "File text", fileId, { keepState: async (state) => { kept.push(state); return null; }, log: (code) => logs.push(code) });
      await a.session.start();
      expect(kept).toEqual([]);
      expect(logs).toContain("live_earlier_held:1:incomplete");
      expect((await outbox("A", fileId).load()).entries.map((entry) => entry.sessionId)).toContain("an-earlier-room");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("an earlier room whose entries are all proven in the file (saved) needs no copy: they go", async () => {
      await oldEntry("page-saved-room", aDevice, "A");
      const box = outbox("A", "page-saved-room");
      await box.markSaved(await box.ids("an-earlier-room"));
      const kept: Uint8Array[] = [];
      const logs: string[] = [];
      const a = await peer(aDevice, "A", "File text", "page-saved-room", { keepState: async (state) => { kept.push(state); return "copy.md"; }, log: (code) => logs.push(code) });
      await a.session.start();
      expect(kept).toEqual([]);
      expect(logs).toContain("live_earlier_saved:1");
      expect(logs).toContain("live_outbox_dropped:counter=0:state=0:other=1");
      await expect.poll(async () => (await box.load()).entries.map((entry) => entry.sessionId)).not.toContain("an-earlier-room");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("an earlier room with one entry not proven in the file is kept whole, as a copy", async () => {
      await oldEntry("page-half-saved", aDevice, "A", "an-earlier-room", "saved part");
      const box = outbox("A", "page-half-saved");
      await box.markSaved(await box.ids("an-earlier-room"));
      await oldEntry("page-half-saved", aDevice, "A", "an-earlier-room", "unsaved part");
      const kept: Uint8Array[] = [];
      const a = await peer(aDevice, "A", "File text", "page-half-saved", { keepState: async (state) => { kept.push(state); return "copy.md"; } });
      await a.session.start();
      expect(kept).toHaveLength(1);
      expect(keptIn(kept)[0]).toContain("unsaved part");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("a stopped session marks saved only the entries it had when it stopped, never a later one", async () => {
      const logs: string[] = [];
      const a = await peer(aDevice, "A", "File text", "page-mark-stop", { log: (code) => logs.push(code) });
      await a.session.start();
      const room = a.session.sessionId()!;
      a.socket.drop();
      a.page.text.insert(a.page.text.length, " typed while cut off");
      const box = outbox("A", "page-mark-stop");
      await expect.poll(async () => (await box.ids(room)).length, { timeout: 3_000 }).toBeGreaterThan(0);
      // Nothing to mark before the session stops.
      await a.session.markSaved(Y.encodeStateVector(a.page.doc));
      expect((await box.load()).entries.some((entry) => entry.saved)).toBe(false);
      expect(logs.filter((code) => code.startsWith("live_outbox_saved"))).toEqual([]);
      a.session.stop();
      // Written after the stop (another visit to the room, its turn after the stop's).
      const later = await inOutboxTurn(box.path(), async () => {
        const frame = await encryptLiveFrame({
          frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 99, vaultId, fileId: "page-mark-stop", sessionId: room,
          // What the reported doc holds, so only the stop's turn keeps it out.
          kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("A", Y.encodeStateAsUpdate(a.page.doc)),
        });
        return box.append(frame, room);
      });
      // Stopped again (the page closed after its room ended): what it had at the first stop counts.
      a.session.stop();
      await a.session.markSaved(Y.encodeStateVector(a.page.doc));
      const entries = (await box.load()).entries.filter((entry) => entry.sessionId === room);
      expect(entries.filter((entry) => entry.id !== later.id).every((entry) => entry.saved === true)).toBe(true);
      expect(entries.find((entry) => entry.id === later.id)?.saved).toBeUndefined();
      expect(logs).toContain(`live_outbox_saved:${entries.length - 1}`);
      a.socket.stop();
    }, 20000);

    it("an entry of the room the editor's doc never took in (another visit's, a resent one) is not marked", async () => {
      const a = await peer(aDevice, "A", "File text", "page-mark-foreign");
      await a.session.start();
      const room = a.session.sessionId()!;
      a.socket.drop();
      a.page.text.insert(a.page.text.length, " typed here");
      const box = outbox("A", "page-mark-foreign");
      await expect.poll(async () => (await box.ids(room)).length, { timeout: 3_000 }).toBeGreaterThan(0);
      // Before the stop, in the outbox under this room, but from a doc the page never had.
      const foreign = await inOutboxTurn(box.path(), async () => {
        const frame = await encryptLiveFrame({
          frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 98, vaultId, fileId: "page-mark-foreign", sessionId: room,
          // Not that client's first update: the update's own range starts past clock 0.
          kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("A", (() => {
            const doc = new Y.Doc();
            doc.getText("t").insert(0, "first");
            const sv = Y.encodeStateVector(doc);
            doc.getText("t").insert(5, " an earlier process typed this");
            return Y.encodeStateAsUpdate(doc, sv);
          })()),
        });
        return box.append(frame, room);
      });
      a.session.stop();
      await a.session.markSaved(Y.encodeStateVector(a.page.doc));
      const entries = (await box.load()).entries.filter((entry) => entry.sessionId === room);
      expect(entries.find((entry) => entry.id === foreign.id)?.saved).toBeUndefined();
      expect(entries.filter((entry) => entry.id !== foreign.id).every((entry) => entry.saved === true)).toBe(true);
      // A room with an entry not marked is kept whole on the next join of another room (see
      // "an earlier room with one entry not proven in the file is kept whole").
      a.socket.stop();
    }, 20000);

    it("the resume case: an entry resent into the same room but not taken into the page is not marked", async () => {
      const b = await peer(bDevice, "B", "File text", "page-mark-resume");
      await b.session.start();
      await roomHas("page-mark-resume", "File text");
      const room = b.session.sessionId()!;
      // A's `.ydoc` of the room, from before it typed E1; E1's own `.ydoc` write never landed.
      const before = Y.encodeStateAsUpdate(b.page.doc);
      const local = new Y.Doc();
      Y.applyUpdate(local, before);
      // A's client already has items before E1 (as on any page it typed on): E1 isn't its first update.
      local.getText("t").insert(local.getText("t").length, " earlier");
      const typedBefore = Y.encodeStateAsUpdate(local);
      const sv = Y.encodeStateVector(local);
      local.getText("t").insert(local.getText("t").length, " E1 typed while cut off");
      const e1 = await encryptLiveFrame({
        frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 0, vaultId, fileId: "page-mark-resume", sessionId: room,
        kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("A", Y.encodeStateAsUpdate(local, sv)),
      });
      const box = outbox("A", "page-mark-resume");
      const entry = await box.append(e1, room);
      const a = await peer(aDevice, "A", "File text", "page-mark-resume", {
        doc: { load: async () => ({ state: typedBefore, sessionId: room }), write: async () => undefined, delete: async () => undefined },
      });
      await a.session.start();
      await new Promise((resolve) => setTimeout(resolve, 200));
      a.session.stop();
      await a.session.markSaved(Y.encodeStateVector(a.page.doc));
      const saved = (await box.load()).entries.find((loaded) => loaded.id === entry.id)?.saved === true;
      // Marked only if the editor's doc (what the file was written from) has E1's text.
      expect(saved).toBe(a.page.value().includes("E1 typed while cut off"));
      b.session.stop();
      a.socket.stop();
      b.socket.stop();
    }, 20000);

    it("a frame still being saved when the session stops is among the entries it marks", async () => {
      let slow = true;
      const a = await peer(aDevice, "A", "File text", "page-mark-inflight", {
        outboxWrap: (inner) => ({
          ...inner,
          async appendAll(frames) {
            if (slow) await new Promise((resolve) => setTimeout(resolve, 300));
            return inner.appendAll(frames);
          },
        }),
      });
      await a.session.start();
      const room = a.session.sessionId()!;
      a.page.text.insert(a.page.text.length, " typed just before closing");
      await new Promise((resolve) => setTimeout(resolve, 50));
      a.session.stop();
      slow = false;
      await a.session.markSaved(Y.encodeStateVector(a.page.doc));
      const entries = (await outbox("A", "page-mark-inflight").load()).entries.filter((entry) => entry.sessionId === room);
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.every((entry) => entry.saved === true)).toBe(true);
      a.socket.stop();
    }, 20000);

    it("each join logs what it took out of the outbox and why (counts only)", async () => {
      await oldEntry("page-drop-counts", aDevice, "A");
      const logs: string[] = [];
      const a = await peer(aDevice, "A", "File text", "page-drop-counts", { log: (code) => logs.push(code), keepState: async () => "copy.md" });
      await a.session.start();
      const dropped = () => logs.filter((code) => code.startsWith("live_outbox_dropped:"));
      expect(dropped()).toEqual(["live_outbox_dropped:counter=0:state=0:other=1"]);
      // Typed, sent and stored by the room: a rejoin takes it out as stored, never as another room's.
      a.page.text.insert(a.page.text.length, " typed");
      await expect.poll(async () => (await outbox("A", "page-drop-counts").load()).entries.length, { timeout: 3_000 }).toBeGreaterThan(0);
      a.socket.drop();
      await waitFor(() => dropped().length === 2);
      const [, counter, state, other] = /^live_outbox_dropped:counter=(\d+):state=(\d+):other=(\d+)$/.exec(dropped()[1]!)!.map(Number);
      expect(counter! + state!).toBeGreaterThan(0);
      expect(other).toBe(0);
      expect(logs.join("\n")).not.toContain("typed");
      a.session.stop();
      a.socket.stop();
    }, 20000);

    it("the join's removal waits its turn: a save that started while the join kept an earlier room lands first", async () => {
      await oldEntry("page-drop-turn", aDevice, "A");
      const order: string[] = [];
      let open: () => void = () => undefined;
      let gate: Promise<void> | null = null;
      const turned = (inner: LiveOutbox): LiveOutbox => ({
        ...inner,
        async remove(ids) {
          order.push("remove");
          return inner.remove(ids);
        },
      });
      const a = await peer(aDevice, "A", "File text", "page-drop-turn", {
        outboxWrap: turned,
        keepState: async () => {
          // A key typed while the join is keeping the earlier room: its save is held.
          gate = new Promise<void>((resolve) => { open = resolve; });
          inOutboxTurn(outbox("A", "page-drop-turn").path(), async () => {
            order.push("save-start");
            await gate;
            order.push("save-end");
          }).catch(() => undefined);
          setTimeout(() => open(), 200);
          return "copy.md";
        },
      });
      await a.session.start();
      await waitFor(() => order.includes("remove") && order.includes("save-end"), 3_000);
      expect(order.indexOf("save-end")).toBeLessThan(order.indexOf("remove"));
      a.session.stop();
      a.socket.stop();
    }, 20000);

    for (const [name, keepState, logged] of [
      ["with nothing to keep them", undefined, "live_earlier_held:1:no_keeper"],
      ["when keeping them fails", async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }, "live_earlier_held:1:ENOSPC"],
      // §1.3: a code that isn't one (here a path) is never logged.
      ["when keeping them fails with a code holding a path", async () => { throw Object.assign(new Error("x"), { code: "/home/someone/Notes" }); }, "live_earlier_held:1:internal"],
    ] as const) {
      it(`${name}, the entries stay in the outbox (never dropped unkept), and the log says so`, async () => {
        const fileId = `page-held-${name.length}`;
        await oldEntry(fileId, aDevice, "A");
        const logs: string[] = [];
        const a = await peer(aDevice, "A", "File text", fileId, { log: (code) => logs.push(code), ...(keepState ? { keepState } : {}) });
        await a.session.start();
        const entries = await outbox("A", fileId).load();
        expect(entries.entries.map((entry) => entry.sessionId)).toContain("an-earlier-room");
        expect(logs.filter((code) => code.startsWith("live_earlier_"))).toEqual([logged]);
        a.session.stop();
        a.socket.stop();
      }, 20000);
    }
  });

  it("the end commit waits for pending saves: a save landing after the removal can't bring the session's entries back", async () => {
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    let writes = 0;
    const gated = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(frames) {
        writes += 1;
        if (gate) await gate;
        return inner.appendAll(frames);
      },
    });
    const a = await peer(aDevice, "A", "Wait", "page-wait", { outboxWrap: gated, flush: async () => undefined, commit: async () => ({ seq: 1 }) });
    await a.session.start();
    await roomHas("page-wait", "Wait");
    await expect.poll(() => outboxEntries("A", "page-wait"), { timeout: 3_000 }).toBeGreaterThan(0);
    gate = new Promise<void>((resolve) => { open = resolve; });
    const before = writes;
    a.page.text.insert(a.page.text.length, " typed");
    // Its frame is sent, and its save is held when the page ends.
    await waitFor(() => writes > before, 3_000);
    setTimeout(() => open(), 200);
    await a.session.finish();
    // Past the held save: had the removal not waited for it, it would have brought an entry back.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await outboxEntries("A", "page-wait")).toBe(0);
    a.session.stop();
    a.socket.stop();
  }, 20000);

  it("the end commit also waits for a frame still being sealed, which is saved only after it's sent", async () => {
    const a = await peer(aDevice, "A", "Seal", "page-seal", { frameKeyDelayMs: 300, flush: async () => undefined, commit: async () => ({ seq: 1 }) });
    await a.session.start();
    await roomHas("page-seal", "Seal");
    await expect.poll(() => outboxEntries("A", "page-seal"), { timeout: 3_000 }).toBeGreaterThan(0);
    a.page.text.insert(a.page.text.length, " typed");
    // The page ends while the key's frame is being sealed (300 ms).
    await a.session.finish();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await outboxEntries("A", "page-seal")).toBe(0);
    a.session.stop();
    a.socket.stop();
  }, 20000);

  it("a save that fails after its frame was sent is logged by the error's name, later saves go on, and it isn't saved again", async () => {
    const writes: number[] = [];
    let failNext = false;
    const failing = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(frames) {
        writes.push(frames.length);
        if (failNext) {
          failNext = false;
          throw Object.assign(new Error("cannot write /private/place/page.outbox"), { name: "QuotaExceededError" });
        }
        return inner.appendAll(frames);
      },
    });
    const logs: string[] = [];
    const a = await peer(aDevice, "A", "Fail", "page-fail", { outboxWrap: failing, log: (code) => logs.push(code) });
    await a.session.start();
    await roomHas("page-fail", "Fail");
    const b = await peer(bDevice, "B", "Fail", "page-fail");
    await b.session.start();
    await expect.poll(() => outboxEntries("A", "page-fail"), { timeout: 3_000 }).toBeGreaterThan(0);
    const saved = await outboxEntries("A", "page-fail");
    const before = writes.length;
    failNext = true;
    a.page.text.insert(a.page.text.length, "x");
    // Sent before the save was tried: B has it, and the failure is logged as a code and a name.
    await waitFor(() => b.page.value() === "Failx", 5_000);
    await waitFor(() => logs.includes("live_outbox_write_failed:QuotaExceededError"), 3_000);
    // Never the message: it can hold a path.
    expect(logs.join("\n")).not.toContain("private");
    a.page.text.insert(a.page.text.length, "y");
    await waitFor(() => b.page.value() === "Failxy", 5_000);
    // The next save holds only the next frame: the failed one isn't saved again.
    await expect.poll(() => outboxEntries("A", "page-fail"), { timeout: 3_000 }).toBe(saved + 1);
    expect(writes.slice(before)).toEqual([1, 1]);
    expect(logs.filter((code) => code.startsWith("live_outbox_write_failed"))).toHaveLength(1);
    expect(logs.filter((code) => code.startsWith("live_send_failed"))).toEqual([]);
    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  // #ew4nn2je review Must: with send-first, a key typed while the socket is down is saved after the
  // fact. A rejoin that read the outbox before that save had landed never resent it, and every
  // later key built on it stayed pending on the other device.
  it("a key typed while the socket is down reaches the other device although its save is slow (review probe)", async () => {
    const slow = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(frames) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return inner.appendAll(frames);
      },
    });
    const a = await peer(aDevice, "A", "P", "page-probe", { outboxWrap: slow });
    await a.session.start();
    await roomHas("page-probe", "P");
    const b = await peer(bDevice, "B", "P", "page-probe");
    await b.session.start();
    a.socket.drop();
    a.page.text.insert(a.page.text.length, "X");
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    a.page.text.insert(a.page.text.length, "Y");
    await waitFor(() => b.page.value() === "PXY", 6_000);
    a.session.stop(); b.session.stop();
    a.socket.stop(); b.socket.stop();
  }, 20000);

  it("a rejoin waits for a save in progress (fake clock): the key typed offline is resent once, and live editing goes on", async () => {
    // Saves take 100 ms on a clock the test moves.
    let time = 0;
    let timers: Array<{ at: number; run: () => void }> = [];
    const sleep = (ms: number) => new Promise<void>((resolve) => { timers.push({ at: time + ms, run: resolve }); });
    const advance = async (ms: number) => {
      for (let step = 0; step < ms; step += 10) {
        time += 10;
        for (const timer of timers.filter((t) => t.at <= time)) {
          timers = timers.filter((t) => t !== timer);
          timer.run();
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    // #imaen9ba: moves the clock until `done`, however long the real network takes under load (it
    // was 60 steps, about 1.5 s of real time). The test's own timeout is the bound.
    const advanceUntil = async (done: () => boolean) => {
      while (!done()) await advance(50);
    };
    // Every read and write of the file is counted: never two at once (guidelines §4).
    let typeOnLoad = false;
    let inFlight = 0;
    let most = 0;
    const counted = <T>(run: () => Promise<T>) => async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      try {
        return await run();
      } finally {
        inFlight -= 1;
      }
    };
    const slow = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      appendAll: (frames) => counted(async () => { await sleep(100); return inner.appendAll(frames); })(),
      load: async () => {
        const loaded = await counted(() => inner.load())();
        // Typed right after the rejoin read the file: its save runs while the join goes on.
        if (typeOnLoad) {
          typeOnLoad = false;
          a.page.text.insert(a.page.text.length, "Z");
        }
        return loaded;
      },
      remove: (ids) => counted(() => inner.remove(ids))(),
      replace: (ids, frame, sessionId) => counted(() => inner.replace(ids, frame, sessionId))(),
    });
    const logs: string[] = [];
    const a = await peer(aDevice, "A", "P", "page-held", { outboxWrap: slow, log: (code) => logs.push(code) });
    await a.session.start();
    await roomHas("page-held", "P");
    await advance(200);
    const b = await peer(bDevice, "B", "P", "page-held");
    await b.session.start();
    // A key whose save is under way when the socket drops; then one typed with it down.
    a.page.text.insert(a.page.text.length, "K");
    await waitFor(() => b.page.value() === "PK", 5_000);
    await advance(50);
    // #imaen9ba: by state, not wall time. The room's answer to the rejoin: the session's own
    // listener runs first, so when this one sees it the join's outbox read has asked for its turn.
    let rejoined = false;
    a.socket.onBinary((data) => { if (decodeLiveMessage(data).type === LIVE_JOINED) rejoined = true; });
    typeOnLoad = true;
    a.socket.drop();
    a.page.text.insert(a.page.text.length, "X");
    // The socket is back and the rejoin is waiting on the saves (the clock that ends them is held).
    await waitFor(() => rejoined, 10_000);
    expect(typeOnLoad, "the rejoin waits for the saves before it reads the outbox").toBe(true);
    expect(b.page.value()).toBe("PK");
    // The saves land (and Z's, asked for during the join, after them).
    await advanceUntil(() => b.page.value() === "PKXZ");
    expect(b.page.value()).toBe("PKXZ");
    // Resent once: only X (K reached the room before the drop).
    expect(logs.filter((code) => code.startsWith("live_outbox_resend:"))).toEqual([expect.stringMatching(/^live_outbox_resend:1:/)]);
    // And only by that resend. A rejoin in the same session never pushes the whole state (that's
    // only a start that loaded a saved .ydoc), so nothing else would have carried X: no whole-state
    // frame was sent or saved.
    expect((await outbox("A", "page-held").load()).entries.some((entry) => entry.full)).toBe(false);
    // And what A types next arrives too.
    a.page.text.insert(a.page.text.length, "Y");
    await advanceUntil(() => b.page.value() === "PKXZY");
    expect(b.page.value()).toBe("PKXZY");
    expect(most).toBe(1);
    a.session.stop(); b.session.stop();
    a.socket.stop(); b.socket.stop();
  }, 30000);

  it("#wwhkyrpt: a rejoin resends offline edits without waiting for the outbox prune write", async () => {
    let hold = false;
    let pruneStarted: () => void = () => undefined;
    const pruning = new Promise<void>((resolve) => { pruneStarted = resolve; });
    let release: () => void = () => undefined;
    const pruned = new Promise<void>((resolve) => { release = resolve; });
    const slowRemove = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async remove(ids) {
        if (!hold) return inner.remove(ids);
        pruneStarted();
        await pruned;
        return inner.remove(ids);
      },
    });
    const a = await peer(aDevice, "A", "P", "page-slow-prune", { outboxWrap: slowRemove, retryMs: 500 });
    await a.session.start();
    await roomHas("page-slow-prune", "P");
    const b = await peer(bDevice, "B", "P", "page-slow-prune");
    await b.session.start();
    // K reaches the room and is stored in the outbox, so the rejoin has an entry to prune.
    a.page.text.insert(a.page.text.length, "K");
    await waitFor(() => b.page.value() === "PK", 5000);
    await expect.poll(async () => (await outbox("A", "page-slow-prune").load()).entries.length).toBeGreaterThan(0);
    hold = true;
    a.socket.drop();
    await expect.poll(() => a.socket.isOpen()).toBe(false);
    a.page.text.insert(a.page.text.length, "X");
    await pruning;
    // While the prune write is still held, the offline edit reaches the other device.
    await waitFor(() => b.page.value() === "PKX", 5000);
    release();
    await expect.poll(async () => (await outbox("A", "page-slow-prune").load()).entries.length).toBe(1);
    a.session.stop(); b.session.stop();
    a.socket.stop(); b.socket.stop();
  }, 20000);

  it("a page opened again while the last visit's save is still running resends the key typed offline", async () => {
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const gated = (inner: LiveOutbox): LiveOutbox => ({
      ...inner,
      async appendAll(frames) {
        if (gate) await gate;
        return inner.appendAll(frames);
      },
    });
    const a = await peer(aDevice, "A", "P", "page-reopen", { outboxWrap: gated, retryMs: 60_000 });
    await a.session.start();
    await roomHas("page-reopen", "P");
    const b = await peer(bDevice, "B", "P", "page-reopen");
    await b.session.start();
    await expect.poll(() => outboxEntries("A", "page-reopen"), { timeout: 3_000 }).toBeGreaterThan(0);
    // The socket is gone; X goes nowhere and its save is held. The page is closed.
    gate = new Promise<void>((resolve) => { open = resolve; });
    a.socket.drop();
    a.page.text.insert(a.page.text.length, "X");
    await new Promise((resolve) => setTimeout(resolve, 100));
    a.session.stop();
    a.socket.stop();
    // Opened again: its join takes its turn after the old save, which lands a moment later.
    setTimeout(() => open(), 300);
    const again = await peer(aDevice, "A", "P", "page-reopen");
    await again.session.start();
    await waitFor(() => b.page.value() === "PX", 5_000);
    again.session.stop(); b.session.stop();
    again.socket.stop(); b.socket.stop();
  }, 20000);

  it("one page's outbox turns run one at a time, in order, also after one ends while others wait", async () => {
    const order: string[] = [];
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const turn = (name: string) => inOutboxTurn("page-x.outbox", async () => {
      running += 1;
      most = Math.max(most, running);
      order.push(`start ${name}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      order.push(`end ${name}`);
      running -= 1;
    });
    const first = turn("1");
    const second = turn("2");
    await new Promise((resolve) => setTimeout(resolve, 10));
    releases.shift()!();
    await first;
    // The first is over and the second runs: a third still waits for it.
    const third = turn("3");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["start 1", "end 1", "start 2"]);
    releases.shift()!();
    await second;
    await new Promise((resolve) => setTimeout(resolve, 10));
    releases.shift()!();
    await third;
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
    expect(most).toBe(1);
    // A failed turn doesn't stop the next.
    await expect(inOutboxTurn("page-x.outbox", async () => { throw new Error("disk"); })).rejects.toThrow("disk");
    expect(await inOutboxTurn("page-x.outbox", async () => "next")).toBe("next");
  });

  it("a read member never ends a session", async () => {
    const readEnds: number[] = [];
    const a = await peer(aDevice, "A", "R", "page-read-idle");
    await a.session.start();
    await roomHas("page-read-idle", "R");
    const b = await peer(bDevice, "B", "R", "page-read-idle", {
      readOnly: true,
      endIdleMs: 100,
      onIdleEnd: () => readEnds.push(1),
    });
    await b.session.start();

    a.page.text.insert(a.page.text.length, "x");
    await waitFor(() => b.page.value() === "Rx");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(readEnds).toHaveLength(0);

    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 20000);

  it("finish awaits the flush before the end commit (S4)", async () => {
    const order: string[] = [];
    const a = await peer(aDevice, "A", "D", "page-flush", {
      flush: async () => {
        order.push("flush");
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push("flushDone");
      },
      commit: async () => { order.push("commit"); return { seq: 1 }; },
    });
    await a.session.start();
    a.page.text.insert(a.page.text.length, "x");
    await a.session.finish();
    expect(order).toEqual(["flush", "flushDone", "commit"]);
    a.socket.stop();
  }, 15000);

  it("writes the .ydoc on local edits with its session id and deletes it on end (L-W2)", async () => {
    const written: Array<{ state: Uint8Array; sessionId: string }> = [];
    let deleted = false;
    const doc = {
      load: async () => null,
      write: async (state: Uint8Array, sessionId: string) => { written.push({ state, sessionId }); },
      delete: async () => { deleted = true; },
    };
    const a = await peer(aDevice, "A", "D", "page-ydoc", { doc });
    await a.session.start();
    a.page.text.insert(a.page.text.length, "!");
    await waitFor(() => written.some((write) => savedText(write.state) === "D!"));
    expect(written[written.length - 1]!.state.length).toBeGreaterThan(0);
    expect(written[written.length - 1]!.sessionId).toBe(a.session.sessionId());
    a.session.stop();
    await waitFor(() => deleted);
    a.socket.stop();
  }, 15000);

  it("a joining peer's .ydoc holds the full session state, not just deltas (M1)", async () => {
    const writes: Array<{ state: Uint8Array; sessionId: string }> = [];
    const doc = {
      load: async () => null,
      write: async (state: Uint8Array, sessionId: string) => { writes.push({ state, sessionId }); },
      delete: async () => undefined,
    };
    const a = await peer(aDevice, "A", "BASE TEXT", "page-full");
    await a.session.start();
    await roomHas("page-full", "BASE TEXT");
    const b = await peer(bDevice, "B", "", "page-full", { doc });
    await b.session.start();
    b.page.text.insert(b.page.text.length, "by-B");
    await waitFor(() => writes.some((write) => savedText(write.state).includes("by-B")));
    const last = writes[writes.length - 1]!;
    expect(last.sessionId).toBe(b.session.sessionId());
    const saved = new YTextPage();
    Y.applyUpdate(saved.doc, last.state, REMOTE);
    expect(saved.value()).toContain("BASE TEXT");
    expect(saved.value()).toContain("by-B");
    a.session.stop();
    b.session.stop();
    a.socket.stop();
    b.socket.stop();
  }, 15000);

  const textOf = (...updates: Uint8Array[]): string => {
    const doc = new Y.Doc();
    for (const update of updates) Y.applyUpdate(doc, update);
    return doc.getText("t").toString();
  };

  it("a joiner is given the room's updates from the text it started with (#4mftbax5)", async () => {
    const b = await peer(bDevice, "B", "Start", "page-history");
    await b.session.start();
    b.page.text.insert(5, " more");
    const reader = await peer(aDevice, "R", "", "page-history", { readOnly: true });
    await reader.session.start();
    await waitFor(() => reader.page.value() === "Start more");
    reader.session.stop(); reader.socket.stop();

    const seen: string[][] = [];
    const a = await peer(aDevice, "A", "file", "page-history", {
      mapBeforeReset: ({ history, serverState }) => { seen.push([...history!.map((update, i) => textOf(...history!.slice(0, i), update)), textOf(serverState)]); return "mapped"; },
    });
    await a.session.start();
    expect(seen).toEqual([["Start", "Start more", "Start more"]]);
    a.session.stop(); b.session.stop(); a.socket.stop(); b.socket.stop();
  }, 30000);

  it("the device that starts the room isn't compared with it (#4mftbax5)", async () => {
    let asked = 0;
    const a = await peer(aDevice, "A", "file", "page-starts", { mapBeforeReset: () => { asked += 1; return "unmapped"; }, onBeforeBind: async () => { asked += 1; } });
    await a.session.start();
    expect(asked).toBe(0);
    expect(a.page.value()).toBe("file");
    a.session.stop(); a.socket.stop();
  }, 15000);

  it("a joiner that is there before the room's first text is compared when it comes, and its text replaces the file's (#4mftbax5)", async () => {
    // B opens the room without seeding it, as a device whose first text is still on its way.
    const b = await peer(bDevice, "B", "", "page-late-text", { seedAllowed: false });
    await b.session.start();
    const seen: string[][] = [];
    const diverged: string[] = [];
    let before = "";
    const a = await peer(aDevice, "A", "file", "page-late-text", {
      mapBeforeReset: ({ rejoin, history, serverState }) => { seen.push([String(rejoin), textOf(...history!), textOf(serverState)]); return "unmapped"; },
      onBeforeBind: async () => { before = a.page.value(); return "copy.md"; },
      onDiverged: (path) => diverged.push(path),
    });
    await a.session.start();
    expect(seen).toEqual([]);
    b.page.text.insert(0, "Start");
    await waitFor(() => a.page.value() === "Start");
    expect(seen).toEqual([["false", "Start", "Start"]]);
    expect(before).toBe("file");
    expect(diverged).toEqual(["copy.md"]);
    b.page.text.insert(5, " more");
    await waitFor(() => a.page.value() === "Start more");
    expect(seen).toHaveLength(1);
    a.session.stop(); b.session.stop(); a.socket.stop(); b.socket.stop();
  }, 30000);

  it("the room's first text is compared too when it came while the joiner's connection was down (#4mftbax5)", async () => {
    const b = await peer(bDevice, "B", "", "page-late-drop", { seedAllowed: false });
    await b.session.start();
    const seen: string[] = [];
    let copies = 0;
    const a = await peer(aDevice, "A", "file", "page-late-drop", {
      mapBeforeReset: ({ rejoin, history }) => {
        if (rejoin) return undefined;
        seen.push(textOf(...history!));
        return "mapped";
      },
      onBeforeBind: async () => { copies += 1; },
    });
    await a.session.start();
    a.socket.drop();
    b.page.text.insert(0, "Start");
    await waitFor(() => a.page.value() === "Start");
    expect(seen).toEqual(["Start"]);
    b.page.text.insert(5, " more");
    await waitFor(() => a.page.value() === "Start more");
    expect(seen).toEqual(["Start"]);
    // From here on a reconnect is a plain one: what's on the page stays.
    a.socket.drop();
    a.page.text.insert(10, "!");
    await waitFor(() => b.page.value() === "Start more!");
    expect(a.page.value()).toBe("Start more!");
    expect(seen).toEqual(["Start"]);
    expect(copies).toBe(0);
    a.session.stop(); b.session.stop(); a.socket.stop(); b.socket.stop();
  }, 30000);

  it("a page opened again in a room it left is compared with its file, unsent edits included once (#fedvuk46)", async () => {
    const b = await peer(bDevice, "B", "Base", "page-again");
    await b.session.start();
    const a = await peer(aDevice, "A", "", "page-again");
    await a.session.start();
    await waitFor(() => a.page.value() === "Base");
    a.page.text.insert(4, " sent");
    await waitFor(() => b.page.value() === "Base sent");
    // Typed with the connection gone: only the outbox has it.
    a.socket.stop();
    a.page.text.insert(9, " unsent");
    const entries = async () => (await outbox("A", "page-again").load()).entries.length;
    await expect.poll(entries, { timeout: 6_000 }).toBe(2);
    a.session.stop();

    // One from an older room, still in the outbox, has no place in this one.
    const older = new Y.Doc();
    older.getText("t").insert(0, "Older room. ");
    await outbox("A", "page-again").append(await encryptLiveFrame({
      frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 0, vaultId, fileId: "page-again",
      sessionId: "older-room", kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("A", Y.encodeStateAsUpdate(older)),
    }), "older-room");

    const seen: Array<{ rejoin: boolean; text: string }> = [];
    let copied = 0;
    let saved = "";
    const again = await peer(aDevice, "A", "file", "page-again", {
      doc: {
        load: async () => null,
        write: async (state) => {
          const doc = new Y.Doc();
          Y.applyUpdate(doc, state);
          saved = doc.getText("t").toString();
        },
        delete: async () => undefined,
      },
      mapBeforeReset: ({ rejoin, serverState }) => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, serverState);
        seen.push({ rejoin, text: doc.getText("t").toString() });
        return "unmapped";
      },
      onBeforeBind: async () => { copied += 1; },
    });
    await again.session.start();
    expect(seen).toEqual([{ rejoin: false, text: "Base sent unsent" }]);
    expect(copied).toBe(1);
    expect(again.page.value()).toBe("Base sent unsent");
    await waitFor(() => b.page.value() === "Base sent unsent");
    again.page.text.insert(0, "More. ");
    await waitFor(() => b.page.value() === "More. Base sent unsent");
    // The crash-safe state has them as well.
    await expect.poll(() => saved, { timeout: 6_000 }).toBe("More. Base sent unsent");
    again.session.stop(); b.session.stop();
    again.socket.stop(); b.socket.stop();
  }, 30000);

  it("in a room the server has nothing for, the unsent edits replace the file, not join it (#fedvuk46)", async () => {
    // A reader keeps the room and never seeds it.
    const b = await peer(bDevice, "B", "", "page-empty-room", { readOnly: true });
    await b.session.start();
    const a = await peer(aDevice, "A", "", "page-empty-room");
    await a.session.start();
    a.socket.stop();
    a.page.text.insert(0, "unsent");
    await expect.poll(async () => (await outbox("A", "page-empty-room").load()).entries.length, { timeout: 6_000 }).toBe(1);
    a.session.stop();
    // The file was changed by another program meanwhile, so it's kept first.
    let kept = "";
    const again = await peer(aDevice, "A", "file", "page-empty-room", {
      mapBeforeReset: ({ history }) => { expect(history).toEqual([]); return "unmapped"; },
      onBeforeBind: async (state) => { kept = `${again.page.value()}, for ${textOf(state)}`; },
    });
    await again.session.start();
    expect(kept).toBe("file, for unsent");
    expect(again.page.value()).toBe("unsent");
    await waitFor(() => b.page.value() === "unsent");
    again.session.stop(); b.session.stop();
    again.socket.stop(); b.socket.stop();
  }, 30000);

  it("an edit made on a later visit to the same room still reaches the other device (#fedvuk46)", async () => {
    const b = await peer(bDevice, "B", "Base", "page-visits");
    await b.session.start();
    const visit = async (text: string) => {
      const a = await peer(aDevice, "A", "", "page-visits");
      await a.session.start();
      // B's first state may reach the server after A does.
      await waitFor(() => a.page.value().startsWith("Base"));
      if (text) {
        a.page.text.insert(a.page.text.length, text);
        await waitFor(() => b.page.value().endsWith(text));
      }
      a.session.stop();
      a.socket.stop();
    };
    await visit(" one");
    // Seeing its own frames on the server empties A's outbox, the only place the counter was kept.
    await visit("");
    await visit(" two");
    expect(b.page.value()).toBe("Base one two");
    b.session.stop();
    b.socket.stop();
  }, 30000);

  it("resumes a real joining peer's .ydoc when the same session is live (M2)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-real-resume", "BASE", "UNSENT");
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    const c = await peer(aDevice, "C", "", "page-real-resume", { doc });
    await c.session.start();
    await waitFor(() => c.page.value().includes("BASE") && c.page.value().includes("UNSENT"));
    expect(c.page.value()).toContain("BASE");
    expect(c.page.value()).toContain("UNSENT");
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("a resume's whole-state entry is never merged by compaction; the edits after it are (#ew4nn2je, #qbhjkdc5)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-resume-compact", "BASE", "UNSENT");
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    // An edit of this device's from before the resume, which the room never got (a counter past the
    // ones the room has from this device, so the join keeps it).
    const earlier = new Y.Doc();
    earlier.getText("t").insert(0, "EARLIER ");
    await outbox("C", "page-resume-compact").append(await encryptLiveFrame({
      frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 1000, vaultId, fileId: "page-resume-compact",
      sessionId: fixture.sessionId, kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("C", Y.encodeStateAsUpdate(earlier)),
    }), fixture.sessionId);
    // And a whole state from an earlier resume in the same session, after it.
    const olderFull = new Y.Doc();
    olderFull.getText("t").insert(0, "OLDER RESUME ");
    await outbox("C", "page-resume-compact").appendAll([{ frame: await encryptLiveFrame({
      frameKey, epoch: 1, sender: { account: accountId, device: aDevice.deviceId }, counter: 1001, vaultId, fileId: "page-resume-compact",
      sessionId: fixture.sessionId, kind: LIVE_KIND_Y_UPDATE, payload: encodeLivePayload("C", Y.encodeStateAsUpdate(olderFull)),
    }), sessionId: fixture.sessionId, full: true }]);
    const [before, older] = (await outbox("C", "page-resume-compact").load()).entries;
    const compactions: string[] = [];
    const c = await peer(aDevice, "C", "", "page-resume-compact", {
      doc,
      outboxCompactAt: 3,
      log: (code) => { if (code.startsWith("live_outbox_compacted")) compactions.push(code); },
    });
    await c.session.start();
    await waitFor(() => c.page.value().includes("UNSENT"));
    const load = async () => (await outbox("C", "page-resume-compact").load()).entries.filter((entry) => entry.sessionId === fixture.sessionId);
    await expect.poll(async () => (await load()).filter((entry) => entry.full).length, { timeout: 3_000 }).toBe(2);
    const full = (await load()).filter((entry) => entry.full)[1]!;
    for (let i = 0; i < 6; i += 1) {
      c.page.text.insert(c.page.text.length, `-${i}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await waitFor(() => compactions.length > 0, 5_000);
    // (The earlier entry is a separate document: its text may land on either side.)
    await waitFor(() => a.page.value().includes("-5"), 5_000);
    // #ryag78hi: saves trail sends, and a save merges after it appends. Wait for the stored state:
    // the resume's entry and what follows it hold every key, merged into fewer entries than keys.
    const storedAfter = async () => {
      const entries = await load();
      const at = entries.findIndex((entry) => entry.id === full.id);
      const text = new Y.Doc();
      Y.applyUpdate(text, full.update);
      for (const entry of entries.slice(at + 1)) Y.applyUpdate(text, entry.update);
      return { entries, at, text: text.getText("t").toString() };
    };
    await expect.poll(async () => (await storedAfter()).text, { timeout: 10_000 }).toContain("-5");
    await expect.poll(async () => { const { entries, at } = await storedAfter(); return entries.length - at - 1; }, { timeout: 10_000 }).toBeLessThan(6);
    const { entries, at } = await storedAfter();
    // This resume's entry is still there, unchanged, before everything typed after it.
    // And what was there before it stays as it was, in order (resent in that order).
    expect(entries.slice(0, at).map((entry) => entry.id)).toEqual([before!.id, older!.id]);
    expect(entries.filter((entry) => entry.full).map((entry) => entry.id)).toEqual([older!.id, full.id]);
    expect(Array.from(entries[at]!.update)).toEqual(Array.from(full.update));
    // What came after it was merged, and still holds every key.
    const after = entries.slice(at + 1);
    expect(after.length).toBeLessThan(6);
    const merged = new Y.Doc();
    for (const entry of after) Y.applyUpdate(merged, entry.update);
    const text = new Y.Doc();
    Y.applyUpdate(text, full.update);
    Y.applyUpdate(text, Y.encodeStateAsUpdate(merged));
    for (let i = 0; i < 6; i += 1) expect(text.getText("t").toString()).toContain(`-${i}`);
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 20000);

  it("back after a restart, a device's offline edits reach the room one by one before its whole state (#qbhjkdc5)", async () => {
    // A whole state carries every delete the sender knows, also of what reached it only after it had
    // deleted the element around it (another device's concurrent typing). Seen first, those read as
    // deleted on purpose, and the other device's rescue (#7igefiqq) leaves them lost. Each edit on
    // its own names only what this device deleted.
    const { a, b, fixture } = await offlineJoiner("page-resume-order", "BASE", "UNSENT");
    await expect.poll(() => outboxEntries("B", "page-resume-order"), { timeout: 6_000, interval: 25 }).toBeGreaterThan(0);
    b.session.stop();
    b.socket.stop();
    const seen: Uint8Array[] = [];
    const apply = a.page.applyUpdate.bind(a.page);
    a.page.applyUpdate = (update: Uint8Array) => {
      seen.push(update);
      apply(update);
    };
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    const back = await peer(bDevice, "B", "", "page-resume-order", { doc });
    await back.session.start();
    await waitFor(() => a.page.value().includes("UNSENT"));
    // A typed BASE, so A's own client holds it.
    const seeder = a.page.doc.clientID;
    const carries = (update: Uint8Array, client: number) => Y.decodeUpdate(update).structs.some((struct) => struct.id.client === client);
    const first = seen.findIndex((update) => carries(update, b.page.doc.clientID));
    expect(first).toBeGreaterThanOrEqual(0);
    // The first to bring B's edit is that edit alone, not a state that also holds A's text.
    expect(carries(seen[first]!, seeder)).toBe(false);
    // The whole state comes too (the resume), after it. It goes through the send chain (after the
    // join settles and its frame is sealed), so it may land a while after the resend: wait for it,
    // not for a moment (#66u35d8h).
    await expect.poll(() => seen.slice(first + 1).some((update) => carries(update, seeder)), { timeout: 10_000, interval: 25 }).toBe(true);
    a.session.stop(); back.session.stop();
    a.socket.stop(); back.socket.stop();
  }, 15000);

  it("a local update before the room answers isn't sent into nothing, and says so once (#ibh3fiyu)", async () => {
    const logs: string[] = [];
    const a = await peer(aDevice, "A", "Early", "page-early", { log: (code) => logs.push(code) });
    // Before `start`: no room yet.
    a.page.text.insert(a.page.text.length, " x");
    a.page.text.insert(a.page.text.length, " y");
    expect(logs.filter((code) => code === "live_update_before_join")).toHaveLength(1);
    await a.session.start();
    await roomHas("page-early", "Early x y");
    // Once in the room, typing is sent as usual and nothing more is logged.
    a.page.text.insert(a.page.text.length, " z");
    await roomHas("page-early", "Early x y z");
    expect(logs.filter((code) => code === "live_update_before_join")).toHaveLength(1);
    a.session.stop();
    a.socket.stop();
  }, 20000);

  it("a key typed while a resumed page joins leaves in a frame of its own, before the whole state (#ibh3fiyu)", async () => {
    // Merged into the resume's frame, the key would travel with every delete this device knows,
    // the very thing #qbhjkdc5 keeps the offline edits apart from.
    const { a, b, fixture } = await offlineJoiner("page-resume-key", "BASE", "UNSENT");
    await expect.poll(() => outboxEntries("B", "page-resume-key"), { timeout: 6_000, interval: 25 }).toBeGreaterThan(0);
    b.session.stop();
    b.socket.stop();
    const seen: Uint8Array[] = [];
    const apply = a.page.applyUpdate.bind(a.page);
    a.page.applyUpdate = (update: Uint8Array) => {
      seen.push(update);
      apply(update);
    };
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    // The key is typed while the join reads the outbox: in the room, before the resume is sent.
    let typeDuringJoin: (() => void) | null = null;
    let typeAfterResume: (() => void) | null = null;
    const back = await peer(bDevice, "B", "", "page-resume-key", {
      doc,
      // Sealing takes a while, so the resume waits behind the key's frame, and a key typed then waits too.
      frameKeyDelayMs: 150,
      // Logged right before the resume's whole state is queued: the next key comes after it.
      log: (code) => {
        if (!code.startsWith("live_outbox_resend:")) return;
        const run = typeAfterResume;
        typeAfterResume = null;
        if (run) setTimeout(run, 0);
      },
      outboxWrap: (inner) => ({
        ...inner,
        async load() {
          const run = typeDuringJoin;
          typeDuringJoin = null;
          run?.();
          return inner.load();
        },
      }),
    });
    let key: Y.ID | null = null;
    let later: Y.ID | null = null;
    const next = () => Y.createID(back.page.doc.clientID, Y.getState(back.page.doc.store, back.page.doc.clientID));
    typeDuringJoin = () => {
      key = next();
      back.page.text.insert(back.page.text.length, "K");
    };
    typeAfterResume = () => {
      later = next();
      back.page.text.insert(back.page.text.length, "L");
    };
    await back.session.start();
    await waitFor(() => a.page.value().includes("K") && a.page.value().includes("L"), 10_000);
    expect(key).not.toBeNull();
    expect(later).not.toBeNull();
    const seeder = a.page.doc.clientID;
    const carries = (update: Uint8Array, client: number) => Y.decodeUpdate(update).structs.some((struct) => struct.id.client === client);
    const has = (id: Y.ID) => (update: Uint8Array) => Y.decodeUpdate(update).structs.some((struct) =>
      struct.id.client === id.client && struct.id.clock <= id.clock && id.clock < struct.id.clock + struct.length);
    const first = seen.findIndex(has(key!));
    expect(first).toBeGreaterThanOrEqual(0);
    // The key's frame is the key alone, not the resume's whole state (which holds A's text).
    expect(carries(seen[first]!, seeder)).toBe(false);
    // And the whole state comes after it.
    await expect.poll(() => seen.slice(first + 1).some((update) => carries(update, seeder)), { timeout: 10_000, interval: 25 }).toBe(true);
    // A key typed once the whole state was queued, while it still waited: not in it either.
    const firstLater = seen.findIndex(has(later!));
    expect(firstLater).toBeGreaterThan(first);
    expect(carries(seen[firstLater]!, seeder)).toBe(false);
    a.session.stop(); back.session.stop();
    a.socket.stop(); back.socket.stop();
  }, 20000);

  it("never reverts a stale .ydoc; the conflict copy keeps the unsent edit (M3)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-real-src", "BASE", "UNSENT");
    let preserved: Uint8Array | null = null;
    const diverged: string[] = [];
    const writes: Array<{ state: Uint8Array; sessionId: string }> = [];
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async (state: Uint8Array, sessionId: string) => { writes.push({ state, sessionId }); },
      delete: async () => undefined,
    };
    const c = await peer(aDevice, "C", "B-COMMITTED", "page-real-dst", {
      doc,
      onBeforeBind: async (bytes) => { preserved = bytes; return "conflict.md"; },
      onDiverged: (copyPath) => diverged.push(copyPath),
    });
    await c.session.start();
    await waitFor(() => diverged.length > 0);
    expect(c.page.value()).toBe("B-COMMITTED");
    expect(c.session.sessionId()).not.toBe(fixture.sessionId);
    expect(diverged).toEqual(["conflict.md"]);
    const saved = new YTextPage();
    Y.applyUpdate(saved.doc, preserved!, REMOTE);
    expect(saved.value()).toContain("UNSENT");
    // The stale state must never leak into what this session writes as its own `.ydoc`.
    c.page.text.insert(c.page.text.length, "NEW");
    await waitFor(() => writes.some((write) => savedText(write.state).includes("NEW")));
    const last = writes[writes.length - 1]!;
    const decoded = new YTextPage();
    Y.applyUpdate(decoded.doc, last.state, REMOTE);
    expect(decoded.value()).toContain("NEW");
    expect(decoded.value()).not.toContain("UNSENT");
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("a stale resume's state never leaks into the new session's .ydoc (M3 leak)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-leak-src", "BASE", "UNSENT");
    const writes: Array<{ state: Uint8Array; sessionId: string }> = [];
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async (state: Uint8Array, sessionId: string) => { writes.push({ state, sessionId }); },
      delete: async () => undefined,
    };
    const c = await peer(aDevice, "C", "B-COMMITTED", "page-leak-dst", { doc });
    await c.session.start();
    c.page.text.insert(c.page.text.length, "NEW");
    await waitFor(() => writes.some((write) => savedText(write.state).includes("NEW")));
    const last = writes[writes.length - 1]!;
    const decoded = new YTextPage();
    Y.applyUpdate(decoded.doc, last.state, REMOTE);
    expect(decoded.value()).toContain("NEW");
    expect(decoded.value()).not.toContain("UNSENT");
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("a stale resume ignores a mapped answer and preserves the unsent edit (M4)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-m4-src", "BASE", "UNSENT");
    let preserved: Uint8Array | null = null;
    let mappedCalls = 0;
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    const c = await peer(aDevice, "C", "B-COMMITTED", "page-m4-dst", {
      doc,
      mapBeforeReset: async () => { mappedCalls += 1; return "mapped" as const; },
      onBeforeBind: async (bytes) => { preserved = bytes; return "copy.md"; },
    });
    await c.session.start();
    await waitFor(() => preserved !== null);
    expect(mappedCalls).toBe(0);
    expect(preserved).not.toBeNull();
    const saved = new YTextPage();
    Y.applyUpdate(saved.doc, preserved!, REMOTE);
    expect(saved.value()).toContain("UNSENT");
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("#5tuxvscu: with a host that keeps a state's text, a stale resume's .ydoc is kept as that text (not the file's)", async () => {
    const { a, b, fixture } = await offlineJoiner("page-stale-keep-src", "BASE", "UNSENT");
    const doc = {
      load: async () => ({ state: fixture.state, sessionId: fixture.sessionId }),
      write: async () => undefined,
      delete: async () => undefined,
    };
    const kept: Uint8Array[] = [];
    let fileCopies = 0;
    const c = await peer(aDevice, "C", "B-COMMITTED", "page-stale-keep-dst", {
      doc,
      keepState: async (state) => { kept.push(state); return "copy.md"; },
      onBeforeBind: async () => { fileCopies += 1; return "file-copy.md"; },
    });
    await c.session.start();
    await waitFor(() => kept.length > 0);
    const saved = new YTextPage();
    Y.applyUpdate(saved.doc, kept[0]!, REMOTE);
    expect(saved.value()).toContain("UNSENT");
    expect(kept).toHaveLength(1);
    expect(fileCopies).toBe(0);
    a.session.stop(); b.session.stop(); c.session.stop();
    a.socket.stop(); b.socket.stop(); c.socket.stop();
  }, 15000);

  it("a read member does not load or reset from the .ydoc (Nit 5)", async () => {
    let loaded = false;
    const doc = {
      load: async () => { loaded = true; return { state: new YTextPage("SAVED").encodeState(), sessionId: "s" }; },
      write: async () => undefined,
      delete: async () => undefined,
    };
    const a = await peer(aDevice, "A", "file", "page-read-resume", { doc, readOnly: true });
    await a.session.start();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(loaded).toBe(false);
    expect(a.page.value()).toBe("file");
    a.session.stop();
    a.socket.stop();
  }, 15000);
});
