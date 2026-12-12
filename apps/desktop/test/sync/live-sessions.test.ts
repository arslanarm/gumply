import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { deriveFrameKey, encodeLivePayload, encryptLiveFrame, generateVaultKeyBytes, LIVE_KIND_Y_UPDATE } from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { startDeviceSocket, type DeviceSocket } from "../../src/sync/device-socket.js";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { startLiveSession, type LiveJoinCompare, type LivePage, type LiveSession } from "@gumply/sync-engine/live/live-sessions";
import { decodeLiveMessage, encodeLiveMessage, LIVE_JOIN, LIVE_JOINED, LIVE_UPDATE, LIVE_UPDATE_OUT } from "@gumply/sync-engine/live/live-wire";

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
    mapBeforeReset?: (info: LiveJoinCompare) => "mapped" | "unmapped" | undefined | Promise<"mapped" | "unmapped" | undefined>;
    onDiverged?: (copyPath: string) => void;
    endIdleMs?: number;
    awayGraceMs?: number;
    presentMs?: number;
    quietCapMs?: number;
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
  const session = startLiveSession({
    socket,
    identity: { account: accountId, device: device.deviceId, deviceName: name },
    vaultId,
    fileId,
    page,
    outbox: outbox(name, fileId),
    frameKey: async () => ({ epoch: 1, key: frameKey }),
    onPeer: options.onPeer,
    onBeforeBind: options.onBeforeBind,
    onDiverged: options.onDiverged,
    ...(options.mapBeforeReset ? { mapBeforeReset: options.mapBeforeReset } : {}),
    ...(options.endIdleMs !== undefined ? { endIdleMs: options.endIdleMs } : {}),
    ...(options.awayGraceMs !== undefined ? { awayGraceMs: options.awayGraceMs } : {}),
    ...(options.presentMs !== undefined ? { presentMs: options.presentMs } : {}),
    ...(options.quietCapMs !== undefined ? { quietCapMs: options.quietCapMs } : {}),
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.seedAllowed === false ? { seedAllowed: false } : {}),
    ...(options.onIdleEnd ? { onIdleEnd: options.onIdleEnd } : {}),
    ...(options.doc ? { doc: options.doc } : {}),
    ...(options.flush ? { flush: options.flush } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
  });
  return { socket, page, session };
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
    // authenticated as the same device.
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
    // The whole state came too (the resume), after it.
    expect(seen.slice(first + 1).some((update) => carries(update, seeder))).toBe(true);
    a.session.stop(); back.session.stop();
    a.socket.stop(); back.socket.stop();
  }, 15000);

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
