/**
 * Device-link client state machine (spec/sync-device-link). Pure: no Electron,
 * fs, network or logging. The caller supplies the transport and key operations;
 * only public state (phase, code, device name) is ever emitted to the UI.
 */
import {
  accountPublicKeyFromPrivateKey,
  constantTimeEqual,
  linkCommitment,
  linkCode,
  linkSharedKey,
  linkTranscript,
  openLinkPayload,
  sealLinkPayload,
} from "@gumply/sync-crypto";
import { codeMatches, formatLinkCode } from "./messages.js";

export type LinkStep = "started" | "committed" | "nonce" | "revealed" | "payload";

export interface LinkView {
  step: LinkStep;
  /** N's device id: E binds T and the payload AAD to it. */
  newDeviceId?: string | null;
  pkN: string | null;
  pkE: string | null;
  commitment: string | null;
  nN: string | null;
  nE: string | null;
  ct: string | null;
  expiresAt: string;
}

export class LinkStepError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export interface LinkTransport {
  start(pkN: string): Promise<{ rid: string }>;
  view(rid: string): Promise<LinkView>;
  commit(rid: string, pkE: string, commitment: string): Promise<void>;
  nonce(rid: string, nN: string): Promise<void>;
  reveal(rid: string, nE: string): Promise<void>;
  payload(rid: string, ct: string): Promise<void>;
  done(rid: string): Promise<void>;
  cancel(rid: string, reason: "mismatch" | "cancelled"): Promise<void>;
}

export type LinkFailure =
  | "timeout"
  | "cancelled"
  | "mismatch"
  | "bad_commitment"
  | "bad_payload"
  | "key_mismatch"
  | "step_conflict"
  | "request_failed";

export type LinkPhase =
  | "starting"
  | "waiting"
  | "commit"
  | "code"
  | "payload"
  | "linked"
  | "failed";

export interface DeviceLinkPublicState {
  phase: LinkPhase;
  /** The six digits, for display. Never keys, nonces or ciphertext. */
  code?: string;
  deviceName?: string;
  /** When the request arrived (ISO), for the approval prompt. */
  requestedAt?: string;
  failure?: LinkFailure;
}

export type LinkResult = { ok: true } | { ok: false; failure: LinkFailure };

interface CommonDeps {
  transport: LinkTransport;
  accountId: string;
  deviceId: string;
  deadlineMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onState?: (state: DeviceLinkPublicState) => void;
}

type WebKey = Parameters<typeof crypto.subtle.exportKey>[1];

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

async function ephemeral(): Promise<{ publicKey: Uint8Array; privateKey: WebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as { publicKey: WebKey; privateKey: WebKey };
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: pair.privateKey,
  };
}

async function waitFor(
  deps: CommonDeps & { rid: string },
  predicate: (view: LinkView) => boolean,
): Promise<LinkView> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (deps.deadlineMs ?? 5 * 60_000);
  for (;;) {
    const view = await deps.transport.view(deps.rid);
    if (predicate(view)) return view;
    if (now() > deadline) throw Object.assign(new Error("timeout"), { linkFailure: "timeout" as const });
    await sleep(200);
  }
}

function failure(error: unknown): LinkFailure {
  if (error && typeof error === "object" && "linkFailure" in error) {
    return (error as { linkFailure: LinkFailure }).linkFailure;
  }
  if (error instanceof LinkStepError) return error.status === 409 ? "step_conflict" : "request_failed";
  return "request_failed";
}

async function abort(deps: CommonDeps, rid: string | null, reason: "mismatch" | "cancelled") {
  if (!rid) return;
  await deps.transport.cancel(rid, reason).catch(() => undefined);
}

export interface NewDeviceDeps extends CommonDeps {
  accountPublicKey: Uint8Array;
  /** Called with the request id as soon as the server creates it. */
  onStarted?: (rid: string) => void;
  /** Proves the account key and uploads this device's wrapping. */
  proveAndWrap(accountPrivatePkcs8: Uint8Array): Promise<void>;
}

/** N: waits for E, shows the code, opens the key, proves, wraps and reports done. */
export async function runNewDeviceLink(deps: NewDeviceDeps): Promise<LinkResult> {
  let rid: string | null = null;
  const state = (phase: LinkPhase, extra: Partial<DeviceLinkPublicState> = {}) =>
    deps.onState?.({ phase, ...extra });
  try {
    state("starting");
    const pair = await ephemeral();
    rid = (await deps.transport.start(b64(pair.publicKey))).rid;
    deps.onStarted?.(rid);

    state("waiting");
    const committed = await waitFor({ ...deps, rid }, (view) => view.step === "committed");
    // At commit the server has pkE and C, but nE is only revealed after our nonce.
    if (!committed.pkE || !committed.commitment) return fail(deps, rid, "bad_commitment");

    const nN = crypto.getRandomValues(new Uint8Array(32));
    await deps.transport.nonce(rid, b64(nN));
    const revealed = await waitFor({ ...deps, rid }, (view) => view.step === "revealed");
    if (!revealed.pkE || !revealed.nN || !revealed.nE) return fail(deps, rid, "bad_commitment");

    const expected = await linkCommitment({
      rid,
      pkN: pair.publicKey,
      pkE: fromB64(revealed.pkE),
      nE: fromB64(revealed.nE),
    });
    if (!constantTimeEqual(expected, fromB64(committed.commitment))) return fail(deps, rid, "bad_commitment");

    const transcript = await linkTranscript({
      rid,
      accountId: deps.accountId,
      deviceId: deps.deviceId,
      pkN: pair.publicKey,
      pkE: fromB64(revealed.pkE),
      nN: fromB64(revealed.nN),
      nE: fromB64(revealed.nE),
    });
    const code = await linkCode(transcript);
    state("code", { code: formatLinkCode(code) });
    const key = await linkSharedKey({ privateKey: pair.privateKey, peerPublicKey: fromB64(revealed.pkE), transcript });

    const withPayload = await waitFor({ ...deps, rid }, (view) => view.step === "payload");
    if (!withPayload.ct) return fail(deps, rid, "bad_payload");
    const accountPrivatePkcs8 = await openLinkPayload({
      key,
      accountPrivatePkcs8: new Uint8Array(),
      rid,
      accountId: deps.accountId,
      deviceId: deps.deviceId,
      ct: fromB64(withPayload.ct),
    });
    state("payload");
    // The payload is encrypted to the ephemeral ECDH key, not to the account key:
    // pin it by checking the recovered key's public half against the local account key.
    const recoveredPublic = await accountPublicKeyFromPrivateKey(accountPrivatePkcs8);
    if (!constantTimeEqual(recoveredPublic, deps.accountPublicKey)) return fail(deps, rid, "key_mismatch");
    await deps.proveAndWrap(accountPrivatePkcs8);
    await deps.transport.done(rid);
    state("linked");
    return { ok: true };
  } catch (error) {
    const reason = failure(error);
    await abort(deps, rid, "cancelled");
    deps.onState?.({ phase: "failed", failure: reason });
    return { ok: false, failure: reason };
  }
}

async function fail(deps: CommonDeps, rid: string, reason: LinkFailure): Promise<LinkResult> {
  await abort(deps, rid, "cancelled");
  deps.onState?.({ phase: "failed", failure: reason });
  return { ok: false, failure: reason };
}

export interface ExistingDeviceDeps extends CommonDeps {
  /** The request id from the incoming prompt. */
  rid: string;
  accountPrivatePkcs8: Uint8Array;
  /** N's device id, from the request view (never E's own id). */
  newDeviceId: string;
  deviceName: string;
  requestedAt: string;
  /** The person saw the prompt and chose Continue. */
  approve(): Promise<boolean>;
  /** The person typed the code shown on N. */
  readCode(): Promise<string>;
}

/** E: prompts, commits, shows the code to type, then sends the sealed key. */
export async function runExistingDeviceLink(deps: ExistingDeviceDeps): Promise<LinkResult> {
  const rid: string = deps.rid;
  const state = (phase: LinkPhase, extra: Partial<DeviceLinkPublicState> = {}) =>
    deps.onState?.({ phase, deviceName: deps.deviceName, ...extra });
  try {
    state("commit", { requestedAt: deps.requestedAt });
    if (!(await deps.approve())) {
      await abort(deps, rid, "cancelled");
      deps.onState?.({ phase: "failed", failure: "cancelled", deviceName: deps.deviceName });
      return { ok: false, failure: "cancelled" };
    }

    const pair = await ephemeral();
    const nE = crypto.getRandomValues(new Uint8Array(32));
    const view = await deps.transport.view(rid);
    if (!view.pkN) return { ok: false, failure: "request_failed" };
    const commitment = await linkCommitment({
      rid,
      pkN: fromB64(view.pkN),
      pkE: pair.publicKey,
      nE,
    });
    await deps.transport.commit(rid, b64(pair.publicKey), b64(commitment));

    const withNonce = await waitFor({ ...deps, rid }, (next) => next.step === "nonce");
    if (!withNonce.nN || !withNonce.pkN) return { ok: false, failure: "request_failed" };
    const transcript = await linkTranscript({
      rid,
      accountId: deps.accountId,
      deviceId: deps.newDeviceId,
      pkN: fromB64(withNonce.pkN),
      pkE: pair.publicKey,
      nN: fromB64(withNonce.nN),
      nE,
    });
    const expected = await linkCode(transcript);
    // Reveal first: N needs nE to compute the code the person will type on E.
    await deps.transport.reveal(rid, b64(nE));
    // E must NOT see the code: the person types it from N.
    state("code");
    if (!codeMatches(await deps.readCode(), expected)) {
      await deps.transport.cancel(rid, "mismatch").catch(() => undefined);
      deps.onState?.({ phase: "failed", failure: "mismatch", deviceName: deps.deviceName });
      return { ok: false, failure: "mismatch" };
    }
    const key = await linkSharedKey({ privateKey: pair.privateKey, peerPublicKey: fromB64(withNonce.pkN), transcript });
    const ct = await sealLinkPayload({
      key,
      accountPrivatePkcs8: deps.accountPrivatePkcs8,
      rid,
      accountId: deps.accountId,
      deviceId: deps.newDeviceId,
    });
    await deps.transport.payload(rid, b64(ct));
    state("linked");
    return { ok: true };
  } catch (error) {
    const reason = failure(error);
    if (rid) await deps.transport.cancel(rid, "cancelled").catch(() => undefined);
    deps.onState?.({ phase: "failed", failure: reason, deviceName: deps.deviceName });
    return { ok: false, failure: reason };
  }
}
