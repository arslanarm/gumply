/**
 * Both link state machines against the open test server's link relay, with the
 * real device-link crypto. This is the test that would catch the commit/reveal
 * order and the N-device-id binding.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
} from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import {
  runExistingDeviceLink,
  runNewDeviceLink,
  type LinkTransport,
  type LinkView,
} from "../../src/sync/device-link.js";

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

let server: TestSyncServer;
let accountId: string;
let nId: string;
let eId: string;

beforeAll(async () => {
  server = await startTestSyncServer();
  accountId = server.accountId;
  nId = server.registerDevice(accountId, { name: "new", publicKey: Buffer.alloc(32, 1) });
  eId = server.registerDevice(accountId, { name: "existing", publicKey: Buffer.alloc(32, 2), established: true });
});
afterAll(async () => {
  await server?.close();
});

function transportFor(deviceId: string): LinkTransport {
  const transport = server.linkTransport(accountId, deviceId);
  return {
    start: (pkN) => transport.start(fromB64(pkN)),
    view: async (rid) => (await transport.view(rid)) as LinkView,
    commit: (rid, pkE, c) => transport.commit(rid, fromB64(pkE), fromB64(c)),
    nonce: (rid, nN) => transport.nonce(rid, fromB64(nN)),
    reveal: (rid, nE) => transport.reveal(rid, fromB64(nE)),
    payload: (rid, ct) => transport.payload(rid, fromB64(ct)),
    done: (rid) => transport.done(rid),
    cancel: (rid, reason) => transport.cancel(rid, reason),
  };
}

describe("link protocol: both sides against the real repository", () => {
  it("N links, E types N's code, and N's key matches the account public key", { timeout: 20_000 }, async () => {
    const accountPair = await generateAccountKeyPair();
    const accountPublic = await exportAccountPublicKey(accountPair);
    const accountPrivate = await exportAccountPrivateKey(accountPair);
    const eStates: Array<{ code?: string }> = [];
    let nRid = "";
    let prove: Uint8Array | null = null;
    let resolveRid: (rid: string) => void = () => undefined;
    const ridReady = new Promise<string>((resolve) => {
      resolveRid = resolve;
    });
    let resolveCode: (code: string) => void = () => undefined;
    const codeReady = new Promise<string>((resolve) => {
      resolveCode = resolve;
    });

    const newDevice = runNewDeviceLink({
      transport: transportFor(nId),
      accountId,
      deviceId: nId,
      accountPublicKey: accountPublic,
      proveAndWrap: async (pkcs8) => {
        prove = pkcs8;
      },
      onStarted: (rid) => {
        nRid = rid;
        resolveRid(rid);
      },
      onState: (state) => {
        if (state.phase === "code" && state.code) resolveCode(state.code);
      },
    });

    const rid = await ridReady;
    const existing = runExistingDeviceLink({
      transport: transportFor(eId),
      rid,
      accountId,
      deviceId: eId,
      newDeviceId: nId,
      accountPrivatePkcs8: accountPrivate,
      deviceName: "new",
      requestedAt: "12:00",
      approve: async () => true,
      readCode: () => codeReady,
      onState: (state) => {
        eStates.push(state);
      },
    });

    const [nResult, eResult] = await Promise.all([newDevice, existing]);
    expect(eResult).toEqual({ ok: true });
    expect(nResult).toEqual({ ok: true });
    expect(nRid).toBe(rid);
    expect(prove).not.toBeNull();
    const { accountPublicKeyFromPrivateKey } = await import("@gumply/sync-crypto");
    expect(Buffer.from(await accountPublicKeyFromPrivateKey(prove!))).toEqual(Buffer.from(accountPublic));
    // E never sees the digits; N does.
    expect(eStates.length).toBeGreaterThan(0);
    for (const state of eStates) expect("code" in state).toBe(false);
    expect(b64(accountPublic)).toHaveLength(44);
  });
});
