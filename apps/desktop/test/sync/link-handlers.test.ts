import { describe, expect, it } from "vitest";
import { createLinkHandlers } from "../../src/sync/link-handlers.js";
import type { SyncApi, SyncKeyStore } from "../../src/sync/ports.js";
import type { LinkView } from "../../src/sync/device-link.js";

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const accountPublic = new Uint8Array(Buffer.from("c3Ip8hg49zLK8syffBFrJE1+l0lNAXINwWLbK8iKglk=", "base64"));
const accountPrivate = new Uint8Array(Buffer.from("MC4CAQAwBQYDK2VuBCIEIOjZ4r+IelKCfOTkpEZyo9hTJ2poscAlFgNdSOKxAMpR", "base64"));

function fakePorts() {
  const calls: string[] = [];
  const nN = b64(new Uint8Array(32).fill(7));
  let committed = false;
  let revealed = false;
  const view = (): LinkView =>
    revealed
      ? { step: "payload", newDeviceId: "device-c", pkN: b64(new Uint8Array(32).fill(1)), pkE: null, commitment: null, nN, nE: null, ct: "AAAA", expiresAt: "" }
      : committed
        ? { step: "nonce", newDeviceId: "device-c", pkN: b64(new Uint8Array(32).fill(1)), pkE: null, commitment: null, nN, nE: null, ct: null, expiresAt: "" }
        : { step: "started", newDeviceId: "device-c", pkN: b64(new Uint8Array(32).fill(1)), pkE: null, commitment: null, nN: null, nE: null, ct: null, expiresAt: "" };
  const api: SyncApi = {
    getAccountPublicKey: async () => accountPublic,
    startLink: async () => ({ rid: "r" }),
    getLink: async () => view(),
    commitLink: async () => {
      calls.push("commit");
      committed = true;
    },
    nonceLink: async () => undefined,
    revealLink: async () => {
      calls.push("reveal");
      revealed = true;
    },
    payloadLink: async () => {
      calls.push("payload");
    },
    doneLink: async () => undefined,
    cancelLink: async (_rid, reason) => {
      calls.push(`cancel:${reason}`);
    },
    establishChallenge: async () => ({ challengeId: "c", serverEphemeralPub: "", nonce: "" }),
    establishProof: async () => undefined,
  };
  const keys: SyncKeyStore = {
    get: async () => ({
      accountId: "account-ada",
      deviceId: "device-a",
      accountPublicKey: accountPublic,
      accountPrivateKeyPkcs8: accountPrivate,
      established: true,
    }),
    storeLinkedKeys: async () => undefined,
  };
  return { ports: { api, keys }, calls };
}

describe("link command handlers", () => {
  it("a second approve call shares the first run (one commit)", async () => {
    const { ports, calls } = fakePorts();
    const phases: string[] = [];
    const handlers = createLinkHandlers({
      ports,
      onState: (state) => phases.push(state.phase),
      sleep: async () => undefined,
    });
    await handlers.incoming({ rid: "r", deviceName: "new", requestedAt: "12:00" });
    const first = handlers.approve();
    const second = handlers.approve();
    const deadline = Date.now() + 2000;
    while (!phases.includes("code") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    handlers.typeCode("000000");
    await Promise.all([first, second]);
    expect(calls.filter((call) => call === "commit")).toHaveLength(1);
  });

  it("rejects an incoming request before commit and cancels it on the server", async () => {
    const { ports, calls } = fakePorts();
    const handlers = createLinkHandlers({ ports, onState: () => undefined });
    await handlers.incoming({ rid: "r", deviceName: "new", requestedAt: "12:00" });
    await expect(handlers.reject()).resolves.toEqual({ ok: false, failure: "cancelled" });
    expect(calls).toEqual(["cancel:cancelled"]);
  });

  it("rejecting one request does not poison the next approval", async () => {
    const { ports, calls } = fakePorts();
    const phases: string[] = [];
    const handlers = createLinkHandlers({
      ports,
      onState: (state) => phases.push(state.phase),
      sleep: async () => undefined,
    });
    await handlers.incoming({ rid: "r1", deviceName: "new", requestedAt: "12:00" });
    await handlers.reject();
    await handlers.incoming({ rid: "r2", deviceName: "new", requestedAt: "12:01" });
    const result = handlers.approve();
    const deadline = Date.now() + 2000;
    while (!phases.includes("code") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(phases).toContain("code");
    handlers.typeCode("000000");
    await result;
    expect(calls.filter((call) => call === "commit")).toHaveLength(1);
  });

  it("approving a request that is gone reports the failure (#d9kt7e22)", async () => {
    const { ports, calls } = fakePorts();
    const states: unknown[] = [];
    const handlers = createLinkHandlers({ ports, onState: (state) => states.push(state) });
    await handlers.incoming({ rid: "r", deviceName: "new", requestedAt: "12:00" });
    ports.api.getLink = async () => { throw Object.assign(new Error("link_expired"), { status: 409 }); };
    await expect(handlers.approve()).resolves.toEqual({ ok: false, failure: "request_failed" });
    expect(states).toEqual([
      { phase: "commit", deviceName: "new", requestedAt: "12:00" },
      { phase: "failed", failure: "request_failed", deviceName: "new" },
    ]);
    expect(calls).toEqual([]);
  });

  it("terminal events only close the request this device is handling", async () => {
    const { ports } = fakePorts();
    const phases: string[] = [];
    const handlers = createLinkHandlers({
      ports,
      onState: (state) => phases.push(state.phase),
      sleep: async () => undefined,
    });
    await handlers.incoming({ rid: "request-a", deviceName: "new", requestedAt: "12:00" });
    handlers.terminal("linked", "request-b");
    expect(phases).toEqual(["commit"]);
    handlers.terminal("linked", "request-a");
    expect(phases).toEqual(["commit", "linked"]);
  });

  it("cancels with mismatch when the typed code is wrong and never sends E's code", async () => {
    const { ports, calls } = fakePorts();
    const phases: string[] = [];
    const seen: unknown[] = [];
    const handlers = createLinkHandlers({
      ports,
      onState: (state) => {
        phases.push(state.phase);
        seen.push(state);
      },
      sleep: async () => undefined,
    });
    await handlers.incoming({ rid: "r", deviceName: "new", requestedAt: "12:00" });
    const running = handlers.approve();
    const deadline = Date.now() + 2000;
    while (!phases.includes("code") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    handlers.typeCode("999999");
    const result = await running;
    expect(result).toEqual({ ok: false, failure: "mismatch" });
    expect(calls).toContain("cancel:mismatch");
    expect(calls).not.toContain("payload");
    for (const state of seen) expect((state as { code?: string }).code).toBeUndefined();
  });
});
