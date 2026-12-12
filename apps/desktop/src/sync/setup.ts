/**
 * First-device setup and Settings → Devices (C3).
 *
 * The exact order agreed in #ebsw2smg: register the device (X25519 + Ed25519)
 * → device session → account X25519 pair → PUT account public key → establish
 * proof → PUT this device's wrapping of the account private key → recovery key
 * and its wrapping. The recovery words are shown once and are never persisted;
 * the recovery wrapping is only PUT after the user confirms two words.
 *
 * All key material lives in the safeStorage envelope (`SyncKeysStore`); tokens
 * and words never reach the renderer except the one-time recovery display.
 */

import { randomBytes } from "node:crypto";
import {
  computeEstablishmentProof,
  exportAccountPrivateKey,
  exportAccountPublicKey,
  fromBase64,
  generateAccountKeyPair,
  generateRecoveryKey,
  importAccountPrivateKey,
  importAccountPublicKey,
  recoveryAesKeyFromWords,
  RECOVERY_WORD_COUNT,
  splitRecoveryWords,
  toBase64,
  unwrapAccountPrivateKey,
  wrapAccountPrivateKey,
  wrapPrivateKey,
  type AccountBinding,
} from "@gumply/sync-crypto";
import type { SetupResult, SyncDeviceView, SyncRecovery, SyncState } from "./types.js";
import { SyncRequestError } from "./types.js";
import type { SyncStatus } from "../sync-auth.js";
import { SyncApiClient, SyncApiError, deviceSessionMessage, type SyncApiDeps, type SyncDevice } from "./client.js";
import type { SyncKeyMaterial } from "./keys-store.js";
import { SyncKeysStore } from "./keys-store.js";

const textEncoder = new TextEncoder();
const buf = (value: Uint8Array) => value as unknown as BufferSource;
const DEVICE_WRAP_SALT = textEncoder.encode("gumply-sync/device-wrap/v1/salt");
const SESSION_SLACK_MS = 5 * 60 * 1000;

export interface SyncAuthLike {
  signIn(): Promise<SyncStatus>;
  signOut(): Promise<void>;
  status(): Promise<SyncStatus>;
  getAccessToken(): Promise<string | null>;
  /** A user Retry bypasses the deferral backoff. */
  retry(): void;
}

export interface SyncSetupOptions {
  auth: SyncAuthLike;
  keys: SyncKeysStore;
  /** The OS device name shown in Settings → Devices. */
  deviceName: string;
  baseUrl: () => string;
  now?: () => number;
  log?: (code: string) => void;
  /** Test seam; production builds the real client from the auth deps. */
  clientFactory?: (deps: SyncApiDeps) => SyncApiClient;
  /** #pqr5yrq9: the HTTP the sync uses (requests that can be given up when the network is gone). */
  fetch?: typeof fetch;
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

function pickConfirmIndices(): number[] {
  const first = 1 + (randomBytes(1)[0]! % 12);
  let second = 1 + (randomBytes(1)[0]! % 12);
  while (second === first) second = 1 + (randomBytes(1)[0]! % 12);
  return [first, second];
}

async function generateEd25519(): Promise<{ publicKey: Uint8Array; privatePkcs8: Uint8Array }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privatePkcs8: new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
  };
}

async function signEd25519(privatePkcs8: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("pkcs8", buf(privatePkcs8), { name: "Ed25519" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, buf(message)));
}

/**
 * A local symmetric key for this device's wrapping (not ECDH). New devices
 * store 32 random bytes for it; a device stored before this field existed
 * falls back to the high-entropy X25519 PKCS#8 bytes as HKDF input.
 */
export async function deriveDeviceWrapKey(material: SyncKeyMaterial): Promise<CryptoKey> {
  const ikmBytes = fromBase64(material.deviceWrapSecret ?? material.devicePrivatePkcs8);
  const ikm = await crypto.subtle.importKey("raw", buf(ikmBytes), "HKDF", false, ["deriveKey"]);
  const info = textEncoder.encode(`gumply-sync/device-wrap/v1\n${material.accountId}\n${material.deviceId}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: buf(DEVICE_WRAP_SALT), info: buf(info) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export class SyncSetup {
  readonly client: SyncApiClient;
  readonly keys: SyncKeysStore;
  private readonly now: () => number;
  private readonly log: (code: string) => void;
  private pending: PendingRecovery | null = null;
  /** #4zy8whbt: new words shown on a ready device, until they are checked (then PUT) or cancelled. */
  private replacing: PendingRecovery | null = null;
  private sessionInFlight: Promise<string> | null = null;

  constructor(private readonly options: SyncSetupOptions) {
    this.keys = options.keys;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
    this.client = (options.clientFactory ?? ((deps) => new SyncApiClient(deps)))({
      baseUrl: options.baseUrl,
      getAccessToken: () => options.auth.getAccessToken(),
      getDeviceSession: (force) => this.getDeviceSession(force),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  /**
   * The server account id, not the OIDC subject: server-side bindings and the
   * device session message use this id, and so must every client-side wrap.
   */
  private async signedIn(): Promise<{ accountId: string }> {
    const status = await this.options.auth.status();
    if (!status.signedIn || !status.accountId) throw new SyncRequestError(401, "not_signed_in");
    const { accountId } = await this.client.me();
    if (!accountId) throw new SyncRequestError(401, "not_signed_in");
    return { accountId };
  }

  private async materialFor(accountId: string): Promise<SyncKeyMaterial | null> {
    const material = await this.options.keys.load();
    return material && material.accountId === accountId ? material : null;
  }

  private stateOf(material: SyncKeyMaterial | null, accountId: string | null, signedIn: boolean): SyncState {
    const base = {
      ...(accountId ? { accountId } : {}),
      ...(material ? { deviceId: material.deviceId, deviceName: material.deviceName } : {}),
    };
    if (!signedIn) return { phase: "signed-out", ...base };
    if (this.pending) return { phase: "awaiting-recovery-confirm", ...base };
    if (!material) return { phase: "needs-setup", ...base };
    return { phase: material.setupConfirmed ? "ready" : "needs-setup", ...base };
  }

  /** Bypass the refresh backoff, then re-read the state (the Retry button). */
  async retry(): Promise<SyncState> {
    this.options.auth.retry?.();
    return this.state();
  }

  async state(): Promise<SyncState> {
    const status = await this.options.auth.status();
    if (!status.signedIn) {
      return { phase: "signed-out", ...(status.signOutReason ? { reason: status.signOutReason } : {}) };
    }
    const material = await this.options.keys.load();
    if (status.needsRenewal) {
      // The issuer kept refusing refreshes: keep the device and ask for a
      // fresh sign-in instead of pretending the device is not set up.
      if (!material) return { phase: "needs-setup" };
      return {
        phase: "renew",
        accountId: material.accountId,
        deviceId: material.deviceId,
        deviceName: material.deviceName,
      };
    }
    // "ready" must be backed by the server's account id; never fall back to
    // the OIDC subject, and never trust stored material if me() is unavailable.
    let serverAccountId: string | null = null;
    let meFailed = false;
    try {
      serverAccountId = (await this.client.me()).accountId;
    } catch (error) {
      serverAccountId = null;
      // Only network/timeout, 5xx and the 401 not_signed_in from a deferred
      // refresh are transient; a real server refusal keeps the old path.
      meFailed = error instanceof SyncApiError
        ? error.status >= 500 || (error.status === 401 && error.code === "not_signed_in")
        : true;
    }
    // A transient me() failure is not "not set up": keep the device and ask
    // the dialog to show the unreachable/retrying phase instead of Set up.
    if (material && meFailed) {
      return {
        phase: "unreachable",
        accountId: material.accountId,
        deviceId: material.deviceId,
        deviceName: material.deviceName,
      };
    }
    if (!material || !serverAccountId || material.accountId !== serverAccountId) {
      return {
        phase: serverAccountId && (await this.accountExists()) ? "needs-recovery" : "needs-setup",
        ...(material?.deviceId ? { deviceId: material.deviceId } : {}),
        ...(material?.deviceName ? { deviceName: material.deviceName } : {}),
      };
    }
    const state = this.stateOf(material, serverAccountId, true);
    // #4zy8whbt: a device without the account key, on an account another device set up, is added
    // with the recovery words or a device code; "Set up" would only be refused.
    if (state.phase === "needs-setup" && !material.accountPrivatePkcs8 && (await this.accountExists())) {
      return { ...state, phase: "needs-recovery" };
    }
    return state;
  }

  /** Whether another device already set up this account (its public key is on the server). */
  private async accountExists(): Promise<boolean> {
    try {
      return Boolean((await this.client.getAccountPublic()).publicKey);
    } catch {
      return false;
    }
  }

  /**
   * #4zy8whbt: add this device with the 12 recovery words. The words only derive the key that
   * unwraps the account key from the server's recovery wrapping; they are never stored or logged.
   * Wrong words fail before anything is registered or saved, so they leave no partial state.
   */
  async recoverWithWords(input: readonly string[] | string): Promise<SyncState> {
    const { accountId } = await this.signedIn();
    const current = await this.materialFor(accountId);
    if (current?.setupConfirmed && current.accountPrivatePkcs8) return this.state();
    if (splitRecoveryWords(input).length !== RECOVERY_WORD_COUNT) throw new SyncRequestError(400, "recovery_words_count");
    const serverKey = await this.client.getAccountPublic();
    if (!serverKey.publicKey) throw new SyncRequestError(409, "needs_setup");
    const binding: AccountBinding = { accountId, accountPublicKey: fromBase64(serverKey.publicKey) };
    let recoveryKey: CryptoKey;
    try {
      recoveryKey = await recoveryAesKeyFromWords(input, binding);
    } catch {
      // An unknown word or a bad checksum. The crypto error names the word, so it is dropped here.
      throw new SyncRequestError(400, "recovery_words_invalid");
    }
    const { blob } = await this.client.getRecovery();
    if (!blob) throw new SyncRequestError(409, "no_recovery_key");
    let privatePkcs8: Uint8Array;
    try {
      // Also checks that the key is this account's: its public half must be the server's.
      privatePkcs8 = await unwrapAccountPrivateKey(recoveryKey, fromBase64(blob), binding);
    } catch {
      throw new SyncRequestError(400, "recovery_mismatch");
    }
    try {
      await this.ensureDevice(accountId);
      await this.storeLinkedKeys(privatePkcs8);
    } finally {
      privatePkcs8.fill(0);
    }
    this.pending = null;
    this.log("recovery_used");
    return this.state();
  }

  async signIn(): Promise<SyncState> {
    const status = await this.options.auth.signIn();
    if (status.accountId) {
      // Compare against the server account id (the OIDC subject differs).
      let serverAccountId: string | null = null;
      try {
        serverAccountId = (await this.client.me()).accountId;
      } catch {
        serverAccountId = null;
      }
      const material = await this.options.keys.load();
      if (material && serverAccountId && material.accountId !== serverAccountId) {
        // A different account: its keys do not apply here.
        await this.options.keys.clear();
        this.pending = null;
        this.replacing = null;
      }
    }
    return this.state();
  }

  async signOut(): Promise<SyncState> {
    await this.options.auth.signOut();
    this.pending = null;
    this.replacing = null;
    return { phase: "signed-out" };
  }

  /** Bridge helper: register this device for the link flow (server account id resolved). */
  async ensureDeviceForAccount(): Promise<SyncState> {
    const { accountId } = await this.signedIn();
    await this.ensureDevice(accountId);
    return this.state();
  }

  /** A device-only material for the link flow: register the device before any account key exists. */
  async ensureDevice(accountId: string, deviceName = this.options.deviceName): Promise<SyncKeyMaterial> {
    const existing = await this.options.keys.load();
    if (existing && existing.accountId === accountId && existing.deviceId) return existing;
    if (existing && existing.accountId !== accountId) await this.options.keys.clear();
    const device = await generateAccountKeyPair();
    const auth = await generateEd25519();
    let material: SyncKeyMaterial = {
      version: 1,
      accountId,
      deviceId: "",
      deviceName,
      devicePublicKey: toBase64(await exportAccountPublicKey(device)),
      devicePrivatePkcs8: toBase64(await exportAccountPrivateKey(device)),
      deviceWrapSecret: toBase64(randomBytes(32)),
      deviceAuthPublicKey: toBase64(auth.publicKey),
      deviceAuthPrivatePkcs8: toBase64(auth.privatePkcs8),
      setupConfirmed: false,
    };
    const registered = await this.client.registerDevice(
      material.deviceName,
      material.devicePublicKey,
      material.deviceAuthPublicKey,
    );
    material = { ...material, deviceId: registered.id, deviceName: registered.name };
    await this.options.keys.save(material);
    return material;
  }

  /**
   * After a link, store the received account key, prove possession and upload
   * this device's wrapping. The account public key comes from the server.
   */
  async storeLinkedKeys(accountPrivatePkcs8: Uint8Array): Promise<void> {
    const { accountId } = await this.signedIn();
    let material = await this.materialFor(accountId);
    if (!material) throw new SyncRequestError(409, "needs_setup");
    const serverKey = await this.client.getAccountPublic();
    if (!serverKey.publicKey) throw new SyncRequestError(409, "needs_recovery");
    const serverPublicKey = serverKey.publicKey;
    material = await this.options.keys.update((latest) => ({
      ...latest,
      accountPublicKey: serverPublicKey,
      accountPrivatePkcs8: toBase64(accountPrivatePkcs8),
    }));
    await this.getDeviceSession(true);
    await this.establish(material!);
    await this.putDeviceWrapping(material!);
    material = await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
  }

  private async createMaterial(accountId: string): Promise<SyncKeyMaterial> {
    const account = await generateAccountKeyPair();
    const device = await generateAccountKeyPair();
    const auth = await generateEd25519();
    return {
      version: 1,
      accountId,
      deviceId: "",
      deviceName: this.options.deviceName,
      accountPublicKey: toBase64(await exportAccountPublicKey(account)),
      accountPrivatePkcs8: toBase64(await exportAccountPrivateKey(account)),
      devicePublicKey: toBase64(await exportAccountPublicKey(device)),
      devicePrivatePkcs8: toBase64(await exportAccountPrivateKey(device)),
      deviceWrapSecret: toBase64(randomBytes(32)),
      deviceAuthPublicKey: toBase64(auth.publicKey),
      deviceAuthPrivatePkcs8: toBase64(auth.privatePkcs8),
      setupConfirmed: false,
    };
  }

  /** Log the failing setup step and rethrow (codes only, never secrets). */
  private async step<T>(name: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "failed";
      this.log(`setup_failed:${name}:${code}`);
      throw error;
    }
  }

  async setup(): Promise<SetupResult> {
    const { accountId } = await this.step("me", () => this.signedIn());
    let material = await this.materialFor(accountId);
    if (this.pending && this.pending.accountId === accountId) {
      // Reopening the setup screen must not regenerate the words.
      return {
        state: this.stateOf(material, accountId, true),
        recovery: { words: this.pending.words, confirmIndices: this.pending.indices },
      };
    }
    if (!material) {
      // A fresh device only. An account public key already on the server means
      // this is the recovery/link flow, not first-device setup.
      const existing = await this.step("account_public", () => this.client.getAccountPublic());
      if (existing.publicKey) throw new SyncRequestError(409, "needs_recovery");
      material = await this.createMaterial(accountId);
      const device = await this.step("register", () => this.client.registerDevice(
        material!.deviceName,
        material!.devicePublicKey,
        material!.deviceAuthPublicKey,
      ));
      material = { ...material, deviceId: device.id, deviceName: device.name, session: undefined };
      await this.step("save", () => this.options.keys.save(material!));
    } else if (!material.accountPublicKey || !material.accountPrivatePkcs8) {
      // "Add a device…" created device-only material. If the account has no
      // public key yet, this is still first-device setup: keep the device id
      // and add account keys. If it does, this is the recovery/link flow.
      const existing = await this.step("account_public", () => this.client.getAccountPublic());
      if (existing.publicKey) throw new SyncRequestError(409, "needs_recovery");
      const account = await generateAccountKeyPair();
      const accountPublicKey = toBase64(await exportAccountPublicKey(account));
      const accountPrivatePkcs8 = toBase64(await exportAccountPrivateKey(account));
      material = await this.step("save", () => this.options.keys.update((latest) => ({
        ...latest,
        accountPublicKey,
        accountPrivatePkcs8,
      })));
    }

    const accountKeys = this.requireAccountKeys(material);
    await this.step("session", () => this.getDeviceSession(true));
    await this.step("put_public", async () => {
      const serverKey = await this.client.getAccountPublic();
      if (!serverKey.publicKey) {
        await this.client.putAccountPublic(accountKeys.publicKey);
      } else if (serverKey.publicKey !== accountKeys.publicKey) {
        throw new SyncRequestError(409, "account_key_mismatch");
      }
    });

    await this.step("establish", () => this.establish(material!));
    await this.step("wrapping", () => this.putDeviceWrapping(material!));

    const recovery = await this.step("recovery", () => this.client.getRecovery());
    if (recovery.blob) {
      // A previous run already stored it (and so the words were confirmed).
      material = await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
      return { state: this.stateOf(material, accountId, true) };
    }

    const binding: AccountBinding = { accountId, accountPublicKey: fromBase64(accountKeys.publicKey) };
    const recoveryKey = await this.step("recovery", () => generateRecoveryKey(binding));
    const wrapped = await this.step("recovery", () => wrapAccountPrivateKey(
      recoveryKey.aesKey,
      fromBase64(accountKeys.privatePkcs8),
      binding,
    ));
    const indices = pickConfirmIndices();
    this.pending = { accountId, words: recoveryKey.words, indices, wrapped: toBase64(wrapped) };
    const recoveryView: SyncRecovery = { words: recoveryKey.words, confirmIndices: indices };
    return { state: this.stateOf(material, accountId, true), recovery: recoveryView };
  }

  async confirmRecovery(words: string[]): Promise<SyncState> {
    const pending = this.pending;
    if (!pending) throw new SyncRequestError(409, "recovery_not_pending");
    if (words.length !== 2) throw new SyncRequestError(400, "bad_request");
    const [a, b] = pending.indices;
    if (
      normalizeWord(words[0]!) !== normalizeWord(pending.words[a! - 1]!) ||
      normalizeWord(words[1]!) !== normalizeWord(pending.words[b! - 1]!)
    ) {
      throw new SyncRequestError(400, "recovery_mismatch");
    }
    const material = await this.materialFor(pending.accountId);
    if (!material) throw new SyncRequestError(409, "needs_setup");
    await this.getDeviceSession(true);
    await this.client.putRecovery(pending.wrapped);
    const next = await this.options.keys.update((latest) => ({ ...latest, setupConfirmed: true }));
    this.pending = null;
    this.log("recovery_confirmed");
    return this.stateOf(next, pending.accountId, true);
  }

  /**
   * #4zy8whbt: new recovery words, replacing the old ones once two of them are typed back. Only a
   * device that holds the account key and finished setup may do this (the unlock gate). Nothing
   * changes on the server until `confirmNewRecovery`, so cancelling keeps the old words working.
   * The words are returned once, for the screen, and never stored.
   */
  async newRecovery(): Promise<SyncRecovery> {
    const { accountId } = await this.signedIn();
    const material = await this.materialFor(accountId);
    if (!material?.setupConfirmed || !material.accountPublicKey || !material.accountPrivatePkcs8) {
      throw new SyncRequestError(409, "needs_setup");
    }
    const serverKey = await this.client.getAccountPublic();
    if (serverKey.publicKey !== material.accountPublicKey) throw new SyncRequestError(409, "account_key_mismatch");
    const binding: AccountBinding = { accountId, accountPublicKey: fromBase64(material.accountPublicKey) };
    const recoveryKey = await generateRecoveryKey(binding);
    const privatePkcs8 = fromBase64(material.accountPrivatePkcs8);
    let wrapped: Uint8Array;
    try {
      wrapped = await wrapAccountPrivateKey(recoveryKey.aesKey, privatePkcs8, binding);
    } finally {
      privatePkcs8.fill(0);
      recoveryKey.entropy.fill(0);
    }
    const indices = pickConfirmIndices();
    this.replacing = { accountId, words: recoveryKey.words, indices, wrapped: toBase64(wrapped) };
    return { words: recoveryKey.words, confirmIndices: indices };
  }

  /** Two of the new words typed back: only then the server's recovery wrapping is replaced. */
  async confirmNewRecovery(words: string[]): Promise<SyncState> {
    const replacing = this.replacing;
    if (!replacing) throw new SyncRequestError(409, "recovery_not_pending");
    if (words.length !== 2) throw new SyncRequestError(400, "bad_request");
    const [a, b] = replacing.indices;
    if (
      normalizeWord(words[0]!) !== normalizeWord(replacing.words[a! - 1]!) ||
      normalizeWord(words[1]!) !== normalizeWord(replacing.words[b! - 1]!)
    ) {
      throw new SyncRequestError(400, "recovery_mismatch");
    }
    const { accountId } = await this.signedIn();
    if (accountId !== replacing.accountId) {
      this.replacing = null;
      throw new SyncRequestError(409, "recovery_not_pending");
    }
    await this.getDeviceSession(true);
    await this.client.putRecovery(replacing.wrapped);
    this.replacing = null;
    this.log("recovery_replaced");
    return this.state();
  }

  /** Forget the new words: the old ones stay as they were. */
  cancelNewRecovery(): void {
    this.replacing = null;
  }

  async accountKeyPair(): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }> {
    const material = await this.keys.load();
    if (!material?.accountPublicKey || !material.accountPrivatePkcs8) {
      throw new SyncRequestError(409, "needs_setup");
    }
    return {
      publicKey: await importAccountPublicKey(fromBase64(material.accountPublicKey)),
      privateKey: await importAccountPrivateKey(fromBase64(material.accountPrivatePkcs8)),
    };
  }

  async devices(): Promise<SyncDeviceView[]> {
    const { accountId } = await this.signedIn();
    const material = await this.materialFor(accountId);
    if (!material || !material.setupConfirmed) throw new SyncRequestError(409, "needs_setup");
    await this.getDeviceSession(false);
    const { devices } = await this.client.listDevices();
    return devices.map((device: SyncDevice) => ({
      id: device.id,
      name: device.name,
      current: device.id === material.deviceId,
      createdAt: device.createdAt,
    }));
  }

  async revoke(deviceId: string): Promise<void> {
    const { accountId } = await this.signedIn();
    const material = await this.materialFor(accountId);
    if (!material) throw new SyncRequestError(409, "needs_setup");
    if (deviceId === material.deviceId) throw new SyncRequestError(400, "cannot_revoke_self");
    await this.getDeviceSession(false);
    await this.client.revokeDevice(deviceId);
    this.log("device_revoked");
  }

  private requireAccountKeys(material: SyncKeyMaterial): { publicKey: string; privatePkcs8: string } {
    if (!material.accountPublicKey || !material.accountPrivatePkcs8) {
      throw new SyncRequestError(409, "needs_setup");
    }
    return { publicKey: material.accountPublicKey, privatePkcs8: material.accountPrivatePkcs8 };
  }

  private async establish(material: SyncKeyMaterial): Promise<void> {
    const accountKeys = this.requireAccountKeys(material);
    const challenge = await this.client.establishChallenge(material.deviceId);
    const proof = await computeEstablishmentProof({
      accountPrivateKey: await importAccountPrivateKey(fromBase64(accountKeys.privatePkcs8)),
      accountPublicKey: fromBase64(accountKeys.publicKey),
      serverPublicKey: fromBase64(challenge.serverEphemeralPub),
      accountId: material.accountId,
      deviceId: material.deviceId,
      nonce: fromBase64(challenge.nonce),
      challengeId: challenge.challengeId,
    });
    await this.client.establishProof(material.deviceId, challenge.challengeId, toBase64(proof));
  }

  private async putDeviceWrapping(material: SyncKeyMaterial): Promise<void> {
    const accountKeys = this.requireAccountKeys(material);
    const binding: AccountBinding = {
      accountId: material.accountId,
      accountPublicKey: fromBase64(accountKeys.publicKey),
    };
    const wrappingKey = await deriveDeviceWrapKey(material);
    const wrapped = await wrapPrivateKey({
      wrappingKey,
      privateKeyPkcs8: fromBase64(accountKeys.privatePkcs8),
      purpose: { kind: "device", deviceId: material.deviceId },
      account: binding,
    });
    await this.client.putDeviceWrapping(material.deviceId, toBase64(wrapped));
  }

  /** C5: transport details for the relay event subscription. */
  linkConnection(): { baseUrl: () => string; getAccessToken: () => Promise<string | null>; getDeviceSession: (force?: boolean) => Promise<string>; fetch?: typeof fetch } {
    return {
      baseUrl: () => this.options.baseUrl(),
      getAccessToken: () => this.options.auth.getAccessToken(),
      getDeviceSession: (force = false) => this.getDeviceSession(force),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    };
  }

  private getDeviceSession(force: boolean): Promise<string> {
    this.sessionInFlight ??= this.openSession(force).finally(() => {
      this.sessionInFlight = null;
    });
    return this.sessionInFlight;
  }

  private async openSession(force: boolean): Promise<string> {
    const material = await this.options.keys.load();
    if (!material) throw new SyncRequestError(401, "not_set_up");
    if (!force && material.session && material.session.expiresAt > this.now() + SESSION_SLACK_MS) {
      return material.session.token;
    }
    const challenge = await this.client.challenge(material.deviceId);
    const signature = await signEd25519(
      fromBase64(material.deviceAuthPrivatePkcs8),
      deviceSessionMessage(challenge.challenge, material.accountId, material.deviceId),
    );
    const session = await this.client.openSession(material.deviceId, challenge.challenge, toBase64(signature));
    await this.options.keys.update((latest) => ({
      ...latest,
      session: { token: session.token, expiresAt: Date.parse(session.expiresAt) },
    }));
    return session.token;
  }
}
