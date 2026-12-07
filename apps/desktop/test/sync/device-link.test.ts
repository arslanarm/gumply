import { describe, expect, it, vi } from "vitest";
import {
  linkCommitment,
  linkSharedKey,
  linkTranscript,
  sealLinkPayload,
} from "@gumply/sync-crypto";
import {
  LinkStepError,
  runExistingDeviceLink,
  runNewDeviceLink,
  type LinkTransport,
  type LinkView,
} from "../../src/sync/device-link.js";
import { codeMatches, formatLinkCode, linkMessages } from "../../src/sync/messages.js";

type WebKey = Parameters<typeof crypto.subtle.exportKey>[1];

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));
const accountPrivate = new Uint8Array(Buffer.from("MC4CAQAwBQYDK2VuBCIEIOjZ4r+IelKCfOTkpEZyo9hTJ2poscAlFgNdSOKxAMpR", "base64"));
const accountPublic = fromB64("c3Ip8hg49zLK8syffBFrJE1+l0lNAXINwWLbK8iKglk=");

async function ephemeral() {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as { publicKey: WebKey; privateKey: WebKey };
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: pair.privateKey,
  };
}

interface FakeState {
  rid: string;
  pkN?: string;
  pkE?: string;
  nE?: Uint8Array;
  nN?: string;
  view: LinkView;
  afterNonce: number;
  calls: string[];
  commitments: Uint8Array[];
  ePrivate?: WebKey;
  ct?: string;
}

function fakeNewTransport(expectCode?: (code: string) => void): { transport: LinkTransport; state: FakeState } {
  const state: FakeState = {
    rid: "11111111-2222-3333-4444-555555555555",
    view: { step: "started", pkN: null, pkE: null, commitment: null, nN: null, nE: null, ct: null, expiresAt: "" },
    afterNonce: 0,
    calls: [],
    commitments: [],
  };
  const transport: LinkTransport = {
    async start(pkN) {
      state.calls.push("start");
      state.pkN = pkN;
      const e = await ephemeral();
      state.ePrivate = e.privateKey;
      state.pkE = b64(e.publicKey);
      state.nE = crypto.getRandomValues(new Uint8Array(32));
      const commitment = await linkCommitment({ rid: state.rid, pkN: fromB64(pkN), pkE: e.publicKey, nE: state.nE });
      state.commitments.push(commitment);
      state.view = {
        step: "committed",
        pkN,
        pkE: state.pkE,
        commitment: b64(commitment),
        nN: null,
        nE: null,
        ct: null,
        expiresAt: "",
      };
      return { rid: state.rid };
    },
    async view() {
      if (state.nN && state.afterNonce >= 2) {
        return { ...state.view, step: "payload", nN: state.nN, nE: b64(state.nE!), ct: state.ct ?? null };
      }
      if (state.nN) {
        state.afterNonce += 1;
        return { ...state.view, step: "revealed", nN: state.nN, nE: b64(state.nE!) };
      }
      return state.view;
    },
    async commit() {},
    async nonce(_rid, nN) {
      state.calls.push("nonce");
      state.nN = nN;
      state.ct = await payloadFor(state, state.ePrivate!, "account-ada", "device-c");
    },
    async reveal() {},
    async payload() {},
    async done() {
      state.calls.push("done");
    },
    async cancel(_rid, reason) {
      state.calls.push(`cancel:${reason}`);
    },
  };
  void expectCode;
  return { transport, state };
}

async function payloadFor(state: FakeState, ePrivate: WebKey, accountId: string, deviceId: string): Promise<string> {
  const transcript = await linkTranscript({
    rid: state.rid,
    accountId,
    deviceId,
    pkN: fromB64(state.pkN!),
    pkE: fromB64(state.pkE!),
    nN: fromB64(state.nN!),
    nE: state.nE!,
  });
  const key = await linkSharedKey({ privateKey: ePrivate, peerPublicKey: fromB64(state.pkN!), transcript });
  const ct = await sealLinkPayload({ key, accountPrivatePkcs8: accountPrivate, rid: state.rid, accountId, deviceId });
  return b64(ct);
}

describe("new-device link state machine", () => {
  it("succeeds: shows the code, opens the key, proves and wraps", async () => {
    const { transport, state } = fakeNewTransport();
    let code = "";
    const result = await runNewDeviceLink({
      transport,
      accountId: "account-ada",
      deviceId: "device-c",
      accountPublicKey: accountPublic,
      proveAndWrap: async (pkcs8) => {
        expect(Buffer.from(pkcs8)).toEqual(Buffer.from(accountPrivate));
        state.calls.push("prove");
      },
      onState: (s) => {
        if (s.code) code = s.code;
      },
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: true });
    expect(state.calls).toContain("nonce");
    expect(code).toMatch(/^\d{3} \d{3}$/);
    expect(state.calls).toContain("prove");
    expect(state.calls).toContain("done");
  });

  it("refuses a recovered key whose public half is not the local account key", async () => {
    const { transport, state } = fakeNewTransport();
    const result = await runNewDeviceLink({
      transport,
      accountId: "account-ada",
      deviceId: "device-c",
      accountPublicKey: new Uint8Array(32).fill(9),
      proveAndWrap: async () => {
        state.calls.push("prove");
      },
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: false, failure: "key_mismatch" });
    expect(state.calls).not.toContain("prove");
    expect(state.calls).toContain("cancel:cancelled");
  });

  it("aborts on a bad commitment without sending a nonce", async () => {
    const { transport, state } = fakeNewTransport();
    transport.start = async (pkN) => {
      state.pkN = pkN;
      state.view = { ...state.view, step: "committed", pkN, pkE: b64(accountPublic), commitment: b64(new Uint8Array(32)), nE: null };
      return { rid: state.rid };
    };
    transport.nonce = async (_rid, nN) => {
      state.nN = nN;
    };
    transport.view = async () =>
      ({
        ...state.view,
        step: state.nN ? "revealed" : "committed",
        nN: state.nN ?? null,
        nE: b64(new Uint8Array(32)),
      }) as LinkView;
    const result = await runNewDeviceLink({
      transport,
      accountId: "account-ada",
      deviceId: "device-c",
      accountPublicKey: accountPublic,
      proveAndWrap: async () => undefined,
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: false, failure: "bad_commitment" });
    expect(state.calls).not.toContain("nonce");
    expect(state.calls).toContain("cancel:cancelled");
  });

  it("fails with bad_commitment when the revealed nE is substituted", async () => {
    const { transport, state } = fakeNewTransport();
    const originalView = transport.view.bind(transport);
    transport.view = async () => {
      const view = await originalView(state.rid);
      if (view.step === "revealed" && view.nE) {
        return { ...view, nE: b64(new Uint8Array(32).fill(42)) };
      }
      return view;
    };
    const result = await runNewDeviceLink({
      transport,
      accountId: "account-ada",
      deviceId: "device-c",
      accountPublicKey: accountPublic,
      proveAndWrap: async () => undefined,
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: false, failure: "bad_commitment" });
    expect(state.calls).toContain("nonce");
    expect(state.calls).toContain("cancel:cancelled");
  });

  it("times out while waiting for the other device", async () => {
    let now = 0;
    const transport = fakeNewTransport().transport;
    transport.start = async () => ({ rid: "r" });
    transport.view = async () => ({ step: "started", pkN: null, pkE: null, commitment: null, nN: null, nE: null, ct: null, expiresAt: "" });
    const result = await runNewDeviceLink({
      transport,
      accountId: "a",
      deviceId: "d",
      accountPublicKey: accountPublic,
      proveAndWrap: async () => undefined,
      deadlineMs: 100,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result).toEqual({ ok: false, failure: "timeout" });
  });
});

interface FakeExisting {
  transport: LinkTransport;
  commits: number;
  reveals: number;
  payloads: number;
  cancellations: string[];
  revealed?: boolean;
}

function fakeExistingTransport(): FakeExisting {
  const fake: FakeExisting = { transport: {} as LinkTransport, commits: 0, reveals: 0, payloads: 0, cancellations: [] };
  const nPair = { publicKey: "2PFxt32UNxm+0i9bE0By5tq0+waOUeEQDOvhlBEfqgA=" };
  const nN = b64(new Uint8Array(32).fill(7));
  const view = (step: string): LinkView => ({
    step: step as LinkView["step"],
    pkN: nPair.publicKey,
    pkE: null,
    commitment: null,
    nN: step === "nonce" ? nN : null,
    nE: null,
    ct: null,
    expiresAt: "",
  });
  fake.transport = {
    async start() {
      return { rid: "r" };
    },
    async view() {
      if (fake.revealed) return view("payload");
      if (fake.commits > 0) return view("nonce");
      return view("started");
    },
    async commit() {
      fake.commits += 1;
    },
    async nonce() {},
    async reveal() {
      fake.reveals += 1;
      fake.revealed = true;
    },
    async payload() {
      fake.payloads += 1;
    },
    async done() {},
    async cancel(_rid, reason) {
      fake.cancellations.push(reason);
    },
  };
  return fake;
}

async function existingDeps(fake: FakeExisting, typed: string) {
  let code = "";
  const result = await runExistingDeviceLink({
    transport: fake.transport,
    rid: "r",
    accountId: "account-ada",
    deviceId: "device-a",
    newDeviceId: "device-c",
    accountPrivatePkcs8: accountPrivate,
    deviceName: "new phone",
    requestedAt: "12:00",
    approve: async () => true,
    readCode: async () => typed,
    onState: (state) => {
      if (state.code) code = state.code;
    },
    sleep: async () => undefined,
  });
  return { result, code };
}

describe("existing-device approval state machine", () => {
  it("refuses before commit when the person rejects", async () => {
    const fake = fakeExistingTransport();
    const result = await runExistingDeviceLink({
      transport: fake.transport,
      rid: "r",
      accountId: "a",
      deviceId: "a",
      accountPrivatePkcs8: accountPrivate,
      newDeviceId: "device-c",
      deviceName: "x",
      requestedAt: "",
      approve: async () => false,
      readCode: async () => "",
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: false, failure: "cancelled" });
    expect(fake.commits).toBe(0);
    expect(fake.cancellations).toEqual(["cancelled"]);
  });

  it("cancels with mismatch, sends no payload, and shows the mismatch wording", async () => {
    const fake = fakeExistingTransport();
    const { result } = await existingDeps(fake, "000000");
    expect(result).toEqual({ ok: false, failure: "mismatch" });
    expect(fake.cancellations).toEqual(["mismatch"]);
    expect(fake.reveals).toBe(1); // E reveals nE before the person types the code
    expect(fake.payloads).toBe(0);
    expect(linkMessages.en.mismatch).toContain("Nothing was shared");
    expect(linkMessages.ru.mismatch).toContain("Ничего не передано");
  });

});

describe("code helpers and wording", () => {
  it("formats and compares the six digits", () => {
    expect(formatLinkCode("123456")).toBe("123 456");
    expect(codeMatches("123 456", "123456")).toBe(true);
    expect(codeMatches("123 457", "123456")).toBe(false);
  });

  it("has en and ru abort wording", () => {
    for (const language of ["en", "ru"] as const) {
      expect(linkMessages[language].failed.length).toBeGreaterThan(10);
      expect(linkMessages[language].mismatch.length).toBeGreaterThan(10);
      expect(linkMessages[language].waiting.length).toBeGreaterThan(5);
    }
  });
});

describe("transport conflicts", () => {
  it("maps a 409 to step_conflict and cancels", async () => {
    const fake = fakeExistingTransport();
    fake.transport.commit = async () => {
      throw new LinkStepError(409, "link_step_conflict");
    };
    const result = await runExistingDeviceLink({
      transport: fake.transport,
      rid: "r",
      accountId: "a",
      deviceId: "a",
      accountPrivatePkcs8: accountPrivate,
      newDeviceId: "device-c",
      deviceName: "x",
      requestedAt: "",
      approve: async () => true,
      readCode: async () => "",
      sleep: async () => undefined,
    });
    expect(result).toEqual({ ok: false, failure: "step_conflict" });
    expect(fake.cancellations).toEqual(["cancelled"]);
  });
});
