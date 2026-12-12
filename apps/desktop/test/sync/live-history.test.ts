/**
 * #8f59xcxa: after a two-device live session, each device's History has a "Live with <other>"
 * version. Two real `LiveBridge`s on the open test server (one account, devices "Laptop" and
 * "Desktop"), each saving through `recordLiveSession` into its own real vault store.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { deriveFrameKey, generateVaultKeyBytes } from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { historyDir, readHistory } from "../../../server/src/history.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { startDeviceSocket, type DeviceSocket } from "../../src/sync/device-socket.js";
import { createLiveBridge, type LiveBridge, type LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";
import { liveClient, recordLiveSession } from "@gumply/sync-engine/live/live-history";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";

const accountId = "00000000-0000-4000-8000-000000000001";
const token = "token";
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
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
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message(challenge, accountId, deviceId)));
  const opened = await call(baseUrl, `/api/devices/${deviceId}/session`, { method: "POST", json: { challenge, signature: b64(signature) } });
  if (opened.status !== 200) throw new Error(`session ${opened.status}`);
  return { deviceId, session: opened.body!.token as string };
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

let dir: string;
let server: TestSyncServer;
let vaultId: string;
let frameKey: CryptoKey;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-live-history-"));
  server = await startTestSyncServer({ accountId });
  vaultId = server.createVault(accountId);
  frameKey = await deriveFrameKey(generateVaultKeyBytes(), vaultId);
});

afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

interface Device {
  name: string;
  root: string;
  store: VaultStore;
  socket: DeviceSocket;
  bridge: LiveBridge;
  doc: Y.Doc;
  events: LiveBridgeEvent[];
  saved: Promise<boolean>[];
}

async function device(name: string): Promise<Device> {
  const root = join(dir, name);
  await rm(root, { recursive: true, force: true });
  await import("node:fs/promises").then((fs) => fs.mkdir(root, { recursive: true }));
  await writeFile(join(root, "Plan.md"), "plan\n");
  const store = new VaultStore(root);
  await store.init();
  const registered = await openDeviceAs(server.baseUrl, name);
  const socket = startDeviceSocket({
    baseUrl: () => server.baseUrl,
    getAccessToken: async () => token,
    getDeviceSession: async () => registered.session,
    onText: () => undefined,
    log: () => undefined,
    retryMs: 100,
  });
  await new Promise<void>((resolve) => {
    if (socket.isOpen()) return resolve();
    const off = socket.onOpen(() => { off(); resolve(); });
  });
  const doc = new Y.Doc();
  const events: LiveBridgeEvent[] = [];
  const saved: Promise<boolean>[] = [];
  const self: Device = { name, root, store, socket, bridge: undefined as unknown as LiveBridge, doc, events, saved };
  self.bridge = createLiveBridge({
    socket,
    identity: { account: accountId, device: registered.deviceId, deviceName: name },
    vaultId,
    frameKey: async () => ({ epoch: 1, key: frameKey }),
    outboxFor: (fileId) => createLiveOutbox({ dir: join(root, ".outbox"), vaultId, fileId, keyForEpoch: async () => frameKey }),
    // The renderer side: a reset replaces the doc, an update merges into it.
    emit: (event) => {
      events.push(event);
      const update = (event as { update?: string }).update;
      if (update && (event.event === "reset" || event.event === "update")) Y.applyUpdate(self.doc, unb64(update), "remote");
    },
    commit: async () => ({ seq: 0 }),
    onSessionEnd: ({ path, peers }) => {
      const result = recordLiveSession({ path, peers, ownAccount: accountId, save: (input) => store.saveLiveVersion(input) });
      saved.push(result);
      return result.then(() => undefined);
    },
  });
  return self;
}

/** The renderer typing: change the doc and send the delta over the bridge. */
function type(device: Device, text: string): void {
  const before = Y.encodeStateVector(device.doc);
  device.doc.getText("t").insert(device.doc.getText("t").length, text);
  device.bridge.update("Plan.md", b64(Y.encodeStateAsUpdate(device.doc, before)));
}

const liveRows = async (root: string) =>
  (await readHistory(historyDir(root, "Plan"))).entries.filter((entry) => entry.source === "sync" && entry.reason === "live");

describe("a two-device live session in History (#8f59xcxa)", () => {
  it("each device's History has a version naming the other device", { timeout: 30_000 }, async () => {
    const laptop = await device("Laptop");
    const desktop = await device("Desktop");

    // Laptop opens first and seeds; Desktop joins and binds to its state.
    const opened = await laptop.bridge.open({ path: "Plan.md", fileId: "page-plan", readOnly: false });
    expect(opened.role).toBe("seed");
    laptop.doc.getText("t").insert(0, "plan\n");
    laptop.bridge.update("Plan.md", b64(Y.encodeStateAsUpdate(laptop.doc)));
    await desktop.bridge.open({ path: "Plan.md", fileId: "page-plan", readOnly: false });
    await waitFor(() => desktop.doc.getText("t").toString() === "plan\n");

    type(laptop, "from Laptop\n");
    await waitFor(() => desktop.doc.getText("t").toString().includes("from Laptop"));
    type(desktop, "from Desktop\n");
    await waitFor(() => laptop.doc.getText("t").toString().includes("from Desktop"));

    // Autosave wrote the session's text into both files.
    for (const one of [laptop, desktop]) await writeFile(join(one.root, "Plan.md"), one.doc.getText("t").toString());

    // Laptop leaves (Desktop made the last edit); then Desktop, the last editor, ends the room.
    laptop.bridge.close("Plan.md");
    desktop.bridge.close("Plan.md");
    await waitFor(() => laptop.saved.length === 1 && desktop.saved.length === 1);
    expect(await Promise.all([...laptop.saved, ...desktop.saved])).toEqual([true, true]);

    const onLaptop = await liveRows(laptop.root);
    const onDesktop = await liveRows(desktop.root);
    expect(onLaptop.map((entry) => entry.client)).toEqual(["Desktop"]);
    expect(onDesktop.map((entry) => entry.client)).toEqual(["Laptop"]);
    // The version is the session's final page.
    const kept = await readFile(join(historyDir(laptop.root, "Plan"), onLaptop[0]!.file), "utf8");
    expect(kept).toContain("from Laptop");
    expect(kept).toContain("from Desktop");

    for (const one of [laptop, desktop]) {
      one.bridge.closeAll();
      one.socket.stop();
    }
  });

  it("names another person's device with the person, and each device once", () => {
    const peers = [
      { account: "acct-ann", device: "d1", deviceName: "Laptop" },
      { account: "acct-ann", device: "d1", deviceName: "Laptop" },
      { account: accountId, device: "d2", deviceName: "Desktop" },
    ];
    const names = (account: string) => ({ "acct-ann": "Ann", [accountId]: "me@example.test" })[account];
    expect(liveClient(peers, accountId, names)).toBe("Laptop (Ann), Desktop");
  });
});
