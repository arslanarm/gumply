/**
 * B8: the browser as a sync device.
 *
 * Reuses the existing phase-1 flows: register (X25519 + Ed25519), device
 * session, establishment proof, device wrapping, first-device setup with the
 * 12-word recovery key, adding this browser by desktop approval (the 6-digit
 * device-link code) or by typing the recovery key. All private keys stay
 * non-extractable; only public keys and opaque wrapped blobs leave the tab.
 */
import {
  computeEstablishmentProof,
  constantTimeEqual,
  fromBase64,
  generateAccountKeyPair,
  generateRecoveryKey,
  importAccountPrivateKey,
  linkCommitment,
  linkCode,
  linkSharedKey,
  linkTranscript,
  openLinkPayload,
  accountPublicKeyFromPrivateKey as publicFromPkcs8,
  recoveryAesKeyFromWords,
  toBase64,
  unwrapAccountPrivateKey,
  wrapAccountPrivateKey,
  wrapPrivateKey,
  type AccountBinding,
} from "@gumply/sync-crypto";
import { SyncApiClient, SyncApiError, type SyncApiDeps, type SyncDevice } from "@gumply/sync-engine/client";
import type { BrowserAuth, BrowserSession } from "./browser-auth.js";
import {
  createDeviceMaterial,
  deriveDeviceWrapKey,
  type BrowserKeyMaterial,
  type BrowserKeyStore,
} from "./browser-keys.js";

const textEncoder = new TextEncoder();
const SESSION_SLACK_MS = 5 * 60 * 1000;

export function deviceSessionMessage(challenge: string, accountId: string, deviceId: string): Uint8Array {
  return textEncoder.encode(`gumply-device-session/v1\n${challenge}\n${accountId}\n${deviceId}`);
}

export type BrowserDeviceState = "signed_out" | "needs_setup" | "needs_recovery" | "ready" | "device_removed";

export interface BrowserDeviceStatus {
  state: BrowserDeviceState;
  accountId?: string;
  deviceId?: string;
  deviceName?: string;
}

export interface FirstDeviceSetup {
  words: string[];
  confirmIndices: number[];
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

export interface LinkPublicState {
  phase: "starting" | "waiting" | "code" | "payload" | "linked" | "failed";
  code?: string;
  failure?: LinkFailure;
}

interface LinkView {
  step: "started" | "committed" | "nonce" | "revealed" | "payload";
  newDeviceId?: string | null;
  pkN: string | null;
  pkE: string | null;
  commitment: string | null;
  nN: string | null;
  nE: string | null;
  ct: string | null;
  expiresAt: string;
}

interface PendingRecovery {
  accountId: string;
  words: string[];
  indices: number[];
  wrapped: string;
}

function normalizeWord(word: string): string {
  return word.normalize("NFKD").toLowerCase().trim();
}

/** Two distinct words (1-based), without a rejection loop. Exported for its test. */
export function pickConfirmIndices(random: () => number = () => crypto.getRandomValues(new Uint8Array(1))[0]! % 12): number[] {
  const pick = () => Math.abs(Math.trunc(random())) % 12;
  const first = 1 + pick();
  // Offset in 1..11, so the second word is always different.
  const second = 1 + ((first - 1 + 1 + (random() % 11)) % 12);
  return [first, second];
}

function formatLinkCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export interface BrowserDeviceOptions {
  auth: BrowserAuth;
  keys: BrowserKeyStore;
  deviceName: string;
  baseUrl: () => string;
  now?: () => number;
  /** Test seam; defaults to the global fetch. */
  fetch?: typeof fetch;
}

export class BrowserDevice {
  readonly client: SyncApiClient;
  private readonly now: () => number;
  private pending: PendingRecovery | null = null;
  private sessionInFlight: Promise<string> | null = null;
  private removed = false;

  constructor(private readonly options: BrowserDeviceOptions) {
    this.now = options.now ?? Date.now;
    this.client = new SyncApiClient({
      baseUrl: options.baseUrl,
      getAccessToken: () => this.accessToken(),
      getDeviceSession: (force) => this.getDeviceSession(force),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    } satisfies SyncApiDeps);
  }

  private async accessToken(): Promise<string | null> {
    const session: BrowserSession | null = await this.options.auth.current();
    return session?.accessToken ?? null;
  }

  async status(): Promise<BrowserDeviceStatus> {
    const session = await this.options.auth.current();
    if (!session) return { state: "signed_out" };
    let accountId: string;
    try {
      accountId = (await this.client.me()).accountId;
    } catch (error) {
      if (error instanceof SyncApiError && error.status === 401) return { state: "signed_out" };
      throw error;
    }
    if (this.removed) return { state: "device_removed", accountId };
    const material = await this.options.keys.load();
    if (material && material.accountId !== accountId) await this.options.keys.clear();
    const current = await this.options.keys.load();
    if (!current) {
      const { publicKey } = await this.client.getAccountPublic();
      return { state: publicKey ? "needs_recovery" : "needs_setup", accountId };
    }
    if (!current.accountPrivateKey || !current.setupConfirmed) {
      const { publicKey } = await this.client.getAccountPublic();
      return {
        state: publicKey ? "needs_recovery" : "needs_setup",
        accountId,
        deviceId: current.deviceId || undefined,
        deviceName: current.deviceName,
      };
    }
    return { state: "ready", accountId, deviceId: current.deviceId, deviceName: current.deviceName };
  }

  private async ensureDevice(accountId: string): Promise<BrowserKeyMaterial> {
    if (this.removed) {
      // A revoked device row is gone on the server; start with a fresh device.
      await this.options.keys.clear();
      this.removed = false;
    }
    const existing = await this.options.keys.load();
    if (existing && existing.accountId === accountId && existing.deviceId) return existing;
    if (existing && existing.accountId !== accountId) await this.options.keys.clear();
    const material = await createDeviceMaterial(accountId, this.options.deviceName, "");
    const registered = await this.client.registerDevice(
      material.deviceName,
      toBase64(material.devicePublicKey),
      toBase64(material.deviceAuthPublicKey),
    );
    const next = { ...material, deviceId: registered.id, deviceName: registered.name };
    await this.options.keys.save(next);
    return next;
  }

  private async openSession(force: boolean): Promise<string> {
    const material = await this.options.keys.load();
    if (!material?.deviceId) throw new SyncApiError(401, "not_set_up");
    if (!force && material.session && material.session.expiresAt > this.now() + SESSION_SLACK_MS) {
      return material.session.token;
    }
    const challenge = await this.client.challenge(material.deviceId);
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        material.deviceAuthPrivateKey,
        deviceSessionMessage(challenge.challenge, material.accountId, material.deviceId) as unknown as BufferSource,
      ),
    );
    const session = await this.client.openSession(material.deviceId, challenge.challenge, toBase64(signature));
    await this.options.keys.update((latest) => ({
      ...latest,
      session: { token: session.token, expiresAt: Date.parse(session.expiresAt) },
    }));
    return session.token;
  }

  private getDeviceSession(force: boolean): Promise<string> {
    this.sessionInFlight ??= this.openSession(force).finally(() => {
      this.sessionInFlight = null;
    });
    return this.sessionInFlight;
  }

  private async establish(material: BrowserKeyMaterial, accountPrivateKey: CryptoKey): Promise<void> {
    const challenge = await this.client.establishChallenge(material.deviceId);
    const proof = await computeEstablishmentProof({
      accountPrivateKey,
      accountPublicKey: material.accountPublicKey,
      serverPublicKey: fromBase64(challenge.serverEphemeralPub),
      accountId: material.accountId,
      deviceId: material.deviceId,
      nonce: fromBase64(challenge.nonce),
      challengeId: challenge.challengeId,
    });
    await this.client.establishProof(material.deviceId, challenge.challengeId, toBase64(proof));
  }

  private async putDeviceWrapping(material: BrowserKeyMaterial, privateKeyPkcs8: Uint8Array): Promise<void> {
    const binding: AccountBinding = { accountId: material.accountId, accountPublicKey: material.accountPublicKey };
    const wrappingKey = await deriveDeviceWrapKey(material);
    const wrapped = await wrapPrivateKey({
      wrappingKey,
      privateKeyPkcs8,
      purpose: { kind: "device", deviceId: material.deviceId },
      account: binding,
    });
    await this.client.putDeviceWrapping(material.deviceId, toBase64(wrapped));
  }

  /**
   * First device: account keys, registration, establishment, device wrapping,
   * then a recovery key whose words are returned once and never stored.
   */
  async setupFirstDevice(): Promise<FirstDeviceSetup> {
    const { accountId } = await this.client.me();
    let material = await this.ensureDevice(accountId);
    if (this.pending?.accountId === accountId) {
      return { words: this.pending.words, confirmIndices: this.pending.indices };
    }
    const existingPublic = await this.client.getAccountPublic();
    if (existingPublic.publicKey) throw new SyncApiError(409, "needs_recovery");

    const account = await generateAccountKeyPair();
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", account.publicKey));
    const privatePkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", account.privateKey));
    const accountPrivateKey = await importAccountPrivateKey(privatePkcs8, false);
    material = { ...material, accountPublicKey: publicKey, accountPrivateKey };
    await this.options.keys.save(material);

    await this.getDeviceSession(true);
    await this.client.putAccountPublic(toBase64(publicKey));
    await this.establish(material, accountPrivateKey);
    await this.putDeviceWrapping(material, privatePkcs8);

    const existingRecovery = await this.client.getRecovery();
    if (existingRecovery.blob) {
      privatePkcs8.fill(0);
      await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
      return { words: [], confirmIndices: [] };
    }
    const binding: AccountBinding = { accountId, accountPublicKey: publicKey };
    const recovery = await generateRecoveryKey(binding);
    const wrapped = await wrapAccountPrivateKey(recovery.aesKey, privatePkcs8, binding);
    privatePkcs8.fill(0);
    const indices = pickConfirmIndices();
    this.pending = { accountId, words: recovery.words, indices, wrapped: toBase64(wrapped) };
    return { words: recovery.words, confirmIndices: indices };
  }

  async confirmRecovery(words: string[]): Promise<void> {
    const pending = this.pending;
    if (!pending) throw new SyncApiError(409, "recovery_not_pending");
    if (words.length !== 2) throw new SyncApiError(400, "bad_request");
    const [a, b] = pending.indices;
    if (
      normalizeWord(words[0]!) !== normalizeWord(pending.words[a! - 1]!) ||
      normalizeWord(words[1]!) !== normalizeWord(pending.words[b! - 1]!)
    ) {
      throw new SyncApiError(400, "recovery_mismatch");
    }
    await this.getDeviceSession(true);
    await this.client.putRecovery(pending.wrapped);
    await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
    this.pending = null;
  }

  /** Add this browser with the 12-word recovery key. */
  async recoverWithWords(input: readonly string[] | string): Promise<void> {
    const { accountId } = await this.client.me();
    const { publicKey } = await this.client.getAccountPublic();
    if (!publicKey) throw new SyncApiError(409, "needs_setup");
    const accountPublicKey = fromBase64(publicKey);
    const binding: AccountBinding = { accountId, accountPublicKey };
    const recoveryKey = await recoveryAesKeyFromWords(input, binding);
    const { blob } = await this.client.getRecovery();
    if (!blob) throw new SyncApiError(409, "no_recovery_key");
    const privatePkcs8 = await unwrapAccountPrivateKey(recoveryKey, fromBase64(blob), binding);
    await this.storeLinkedKeys(accountId, accountPublicKey, privatePkcs8);
  }

  private async storeLinkedKeys(
    accountId: string,
    accountPublicKey: Uint8Array,
    privatePkcs8: Uint8Array,
  ): Promise<void> {
    let material = await this.ensureDevice(accountId);
    const accountPrivateKey = await importAccountPrivateKey(privatePkcs8, false);
    material = { ...material, accountPublicKey, accountPrivateKey };
    await this.options.keys.save(material);
    await this.getDeviceSession(true);
    await this.establish(material, accountPrivateKey);
    await this.putDeviceWrapping(material, privatePkcs8);
    privatePkcs8.fill(0);
    await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
    this.removed = false;
  }

  /** Browser = N: wait for a desktop (E) to approve, then show the 6-digit code. */
  async addWithDesktop(onState: (state: LinkPublicState) => void): Promise<{ ok: true } | { ok: false; failure: LinkFailure }> {
    let rid: string | null = null;
    const emit = (phase: LinkPublicState["phase"], extra: Partial<LinkPublicState> = {}) =>
      onState({ phase, ...extra });
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const deadline = this.now() + 5 * 60_000;
    const waitFor = async (predicate: (view: LinkView) => boolean): Promise<LinkView> => {
      for (;;) {
        const view = (await this.client.getLink(rid!)) as LinkView;
        if (predicate(view)) return view;
        if (this.now() > deadline) throw Object.assign(new Error("timeout"), { linkFailure: "timeout" as const });
        await sleep(300);
      }
    };
    try {
      const { accountId } = await this.client.me();
      const material = await this.ensureDevice(accountId);
      const { publicKey } = await this.client.getAccountPublic();
      if (!publicKey) throw new SyncApiError(409, "needs_setup");
      const accountPublicKey = fromBase64(publicKey);
      const accountPublic = accountPublicKey;

      emit("starting");
      const ephemeral = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
      const pkN = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
      rid = (await this.client.startLink(pkN)).rid;

      emit("waiting");
      const committed = await waitFor((view) => view.step === "committed");
      if (!committed.pkE || !committed.commitment) throw Object.assign(new Error("bad_commitment"), { linkFailure: "bad_commitment" as const });
      const nN = crypto.getRandomValues(new Uint8Array(32));
      await this.client.nonceLink(rid, nN);
      const revealed = await waitFor((view) => view.step === "revealed");
      if (!revealed.pkE || !revealed.nN || !revealed.nE) {
        throw Object.assign(new Error("bad_commitment"), { linkFailure: "bad_commitment" as const });
      }
      const expected = await linkCommitment({ rid, pkN, pkE: fromBase64(revealed.pkE), nE: fromBase64(revealed.nE) });
      if (!constantTimeEqual(expected, fromBase64(committed.commitment))) {
        throw Object.assign(new Error("bad_commitment"), { linkFailure: "bad_commitment" as const });
      }
      const transcript = await linkTranscript({
        rid,
        accountId,
        deviceId: material.deviceId,
        pkN,
        pkE: fromBase64(revealed.pkE),
        nN: fromBase64(revealed.nN),
        nE: fromBase64(revealed.nE),
      });
      const code = await linkCode(transcript);
      emit("code", { code: formatLinkCode(code) });
      const key = await linkSharedKey({ privateKey: ephemeral.privateKey, peerPublicKey: fromBase64(revealed.pkE), transcript });

      emit("payload");
      const withPayload = await waitFor((view) => view.step === "payload");
      if (!withPayload.ct) throw Object.assign(new Error("bad_payload"), { linkFailure: "bad_payload" as const });
      const privatePkcs8 = await openLinkPayload({
        key,
        accountPrivatePkcs8: new Uint8Array(),
        rid,
        accountId,
        deviceId: material.deviceId,
        ct: fromBase64(withPayload.ct),
      });
      const recoveredPublic = await publicFromPkcs8(privatePkcs8);
      if (!constantTimeEqual(recoveredPublic, accountPublic)) {
        throw Object.assign(new Error("key_mismatch"), { linkFailure: "key_mismatch" as const });
      }
      await this.storeLinkedKeys(accountId, accountPublicKey, privatePkcs8);
      await this.client.doneLink(rid);
      emit("linked");
      return { ok: true };
    } catch (error) {
      const reason = (error as { linkFailure?: LinkFailure }).linkFailure ?? "request_failed";
      if (rid) await this.client.cancelLink(rid, "cancelled").catch(() => undefined);
      emit("failed", { failure: reason });
      return { ok: false, failure: reason };
    }
  }

  async devices(): Promise<Array<SyncDevice & { current: boolean }>> {
    const material = await this.options.keys.load();
    await this.getDeviceSession(false);
    const { devices } = await this.client.listDevices();
    return devices.map((device) => ({ ...device, current: device.id === material?.deviceId }));
  }

  /** After a revocation, the next session attempt reports `device_removed`. */
  async checkRemoved(): Promise<boolean> {
    const material = await this.options.keys.load();
    if (!material?.deviceId) return false;
    try {
      await this.listDevicesWithFreshSession();
      return false;
    } catch (error) {
      // A revoked device loses its session first, then the device row itself.
      if (
        error instanceof SyncApiError &&
        (error.code === "device_session_required" || error.status === 404 || error.code === "device_not_found")
      ) {
        this.removed = true;
        return true;
      }
      throw error;
    }
  }

  private async listDevicesWithFreshSession(): Promise<void> {
    await this.getDeviceSession(true);
    await this.client.listDevices();
  }

  /** Revoke this browser's own device row (best effort; used by Forget/sign-out). */
  async revokeSelfBestEffort(): Promise<void> {
    const material = await this.options.keys.load();
    if (!material?.deviceId) return;
    try {
      await this.getDeviceSession(false);
      await this.client.revokeDevice(material.deviceId);
    } catch {
      // Offline, expired, or already revoked: local cleanup still proceeds.
    }
  }

  async revoke(deviceId: string): Promise<void> {
    await this.getDeviceSession(false);
    await this.client.revokeDevice(deviceId);
  }
}
