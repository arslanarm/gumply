/**
 * Encrypted live-editing frames (`plan/sync` §15.2.4, §15.3 L-C1).
 *
 * A live frame is a phase-1 frame (the same `[magic][epoch][nonce][cipher+tag]`
 * layout, `frames.ts`) encrypted with the vault's derived frame key (`Kframe`).
 * What changes is the AAD: instead of a generic object id and version, it binds
 * the vault, the file, the live session, the sending device, a per-device frame
 * counter and the payload kind, all under the key epoch. So a relay cannot move
 * an update to another file or session, replay it as another device or counter,
 * or relabel an awareness frame as a document update.
 *
 * The counter is the sender's own monotonic per-session counter; it is not a
 * secret and may travel next to the frame in the `live.update` envelope. The
 * frame counter that the server charges per vault key is the existing S10
 * counter: a live update is exactly one frame, so it adds one.
 */

import {
  bs,
  concatBytes,
  lengthPrefixed,
  readU32be,
  textEncoder,
  u32be,
} from "./bytes.js";
import { randomBytes, subtle } from "./env.js";
import {
  FRAME_HEADER_BYTES,
  FRAME_MAGIC,
  KEY_EPOCH_BYTES,
  MAX_KEY_EPOCH,
  NONCE_BYTES,
  TAG_BYTES,
} from "./frames.js";

/** Payload kinds (`plan/sync` §15.3 L-C1). Stored updates are 0 and 3; 1 and 2 are relayed. */
export const LIVE_KIND_Y_UPDATE = 0;
export const LIVE_KIND_STATE_VECTOR = 1;
export const LIVE_KIND_AWARENESS = 2;
export const LIVE_KIND_SNAPSHOT = 3;
export type LiveFrameKind = 0 | 1 | 2 | 3;

const MAX_U32 = 0xffffffff;
const LIVE_AAD_PREFIX = "gumply-sync/live-frame-aad/v1";

/** Apex of the plaintext: who sent the update, then the opaque bytes (§15.2.5). */
export interface LiveAuthor {
  /** Account id (phase 5: another person; today the owner). */
  account: string;
  /** Device id, the same id commits carry. */
  device: string;
  /** Human device name, for the "Live with …" line and remote carets. */
  deviceName: string;
}

/** Everything a live frame is bound to. */
export interface LiveFrameContext {
  vaultId: string;
  fileId: string;
  sessionId: string;
  device: string;
  /** The sender's monotonic frame counter; a replayed or renumbered frame fails. */
  counter: number;
  kind: LiveFrameKind;
}

export interface LiveFrameParams extends LiveFrameContext {
  /** The derived frame key (`deriveFrameKey`, Kframe); never the raw vault key. */
  vaultKey: CryptoKey;
  epoch: number;
}

export interface EncryptLiveFrameParams extends LiveFrameParams {
  payload: Uint8Array;
}

export interface DecryptLiveFrameParams extends LiveFrameParams {
  frame: Uint8Array;
}

function assertEpoch(epoch: number): void {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_KEY_EPOCH) {
    throw new Error(`invalid key epoch: ${String(epoch)}`);
  }
}

function assertKind(kind: number): asserts kind is LiveFrameKind {
  if (!Number.isInteger(kind) || kind < LIVE_KIND_Y_UPDATE || kind > LIVE_KIND_SNAPSHOT) {
    throw new Error(`invalid live frame kind: ${String(kind)}`);
  }
}

function assertCounter(counter: number): void {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > MAX_U32) {
    throw new Error(`invalid live frame counter: ${String(counter)}`);
  }
}

function assertText(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`live frame ${name} must be a non-empty string`);
  }
}

function assertContext(context: LiveFrameContext): void {
  assertText("vaultId", context.vaultId);
  assertText("fileId", context.fileId);
  assertText("sessionId", context.sessionId);
  assertText("device", context.device);
  assertCounter(context.counter);
  assertKind(context.kind);
}

/**
 * Canonical, unambiguous AAD for one live frame. Every variable-length field is
 * length-prefixed (as in `frameAad`), so splicing two fields is impossible; the
 * counter, kind and epoch are fixed-width and last.
 */
export function liveFrameAad(epoch: number, context: LiveFrameContext): Uint8Array {
  assertEpoch(epoch);
  assertContext(context);
  return concatBytes([
    textEncoder.encode(`${LIVE_AAD_PREFIX}\n`),
    lengthPrefixed(context.vaultId),
    lengthPrefixed(context.fileId),
    lengthPrefixed(context.sessionId),
    lengthPrefixed(context.device),
    u32be(context.counter),
    new Uint8Array([context.kind]),
    u32be(epoch),
  ]);
}

function assertFrameShape(frame: Uint8Array): void {
  if (!(frame instanceof Uint8Array)) throw new Error("frame must be a Uint8Array");
  if (frame.length < FRAME_HEADER_BYTES + TAG_BYTES) throw new Error("frame is too short");
  if (frame[0] !== FRAME_MAGIC) throw new Error("bad frame magic");
}

/** Encrypt one live payload into a single phase-1 frame. */
export async function encryptLiveFrame(params: EncryptLiveFrameParams): Promise<Uint8Array> {
  return encryptLiveFrameWithNonceForTest(params, randomBytes(NONCE_BYTES));
}

/**
 * Fixed-nonce hook for the test vector only. Deliberately not exported from
 * `index.ts`: a production caller that reuses a GCM nonce breaks the key.
 */
export async function encryptLiveFrameWithNonceForTest(
  params: EncryptLiveFrameParams,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  const { vaultKey, epoch, payload } = params;
  assertEpoch(epoch);
  assertContext(params);
  if (!(payload instanceof Uint8Array)) throw new Error("payload must be a Uint8Array");
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_BYTES) {
    throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  }

  const cipher = new Uint8Array(
    await subtle().encrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params)),
        tagLength: 128,
      },
      vaultKey,
      bs(payload),
    ),
  );

  const frame = new Uint8Array(FRAME_HEADER_BYTES + cipher.length);
  frame[0] = FRAME_MAGIC;
  frame.set(u32be(epoch), 1);
  frame.set(nonce, 1 + KEY_EPOCH_BYTES);
  frame.set(cipher, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Decrypt one live frame. Refuses a frame whose magic or header epoch differs
 * from the caller's expectation, and any tampering with the header, nonce,
 * ciphertext or the bound context (vault, file, session, device, counter, kind).
 */
export async function decryptLiveFrame(params: DecryptLiveFrameParams): Promise<Uint8Array> {
  const { vaultKey, epoch, frame } = params;
  assertEpoch(epoch);
  assertContext(params);
  assertFrameShape(frame);

  const headerEpoch = readU32be(frame, 1);
  if (headerEpoch !== epoch) {
    throw new Error(`key epoch mismatch: frame ${headerEpoch}, expected ${epoch}`);
  }

  const nonce = frame.slice(1 + KEY_EPOCH_BYTES, FRAME_HEADER_BYTES);
  const cipher = frame.slice(FRAME_HEADER_BYTES);
  return new Uint8Array(
    await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params)),
        tagLength: 128,
      },
      vaultKey,
      bs(cipher),
    ),
  );
}

/** Payload format version; additive changes bump it. */
export const LIVE_PAYLOAD_VERSION = 1;

/**
 * The plaintext of a live message: the author, then the opaque body (a Yjs
 * update, a state vector, awareness, or a snapshot). The author rides inside
 * the encrypted payload, so the relay never learns who sent what (§15.2.5).
 */
export function encodeLivePayload(author: LiveAuthor, body: Uint8Array): Uint8Array {
  assertText("author.account", author?.account);
  assertText("author.device", author?.device);
  assertText("author.deviceName", author?.deviceName);
  if (!(body instanceof Uint8Array)) throw new Error("payload body must be a Uint8Array");
  return concatBytes([
    new Uint8Array([LIVE_PAYLOAD_VERSION]),
    lengthPrefixed(author.account),
    lengthPrefixed(author.device),
    lengthPrefixed(author.deviceName),
    body,
  ]);
}

export interface DecodedLivePayload {
  author: LiveAuthor;
  body: Uint8Array;
}

function readLengthPrefixed(bytes: Uint8Array, offset: number, name: string): { value: string; next: number } {
  if (offset + 4 > bytes.length) throw new Error("short live payload");
  const length = readU32be(bytes, offset);
  offset += 4;
  if (offset + length > bytes.length) throw new Error("short live payload");
  const value = new TextDecoder().decode(bytes.slice(offset, offset + length));
  assertText(name, value);
  return { value, next: offset + length };
}

/** Inverse of `encodeLivePayload`; rejects a wrong version or a malformed body. */
export function decodeLivePayload(payload: Uint8Array): DecodedLivePayload {
  if (!(payload instanceof Uint8Array) || payload.length < 1) throw new Error("short live payload");
  if (payload[0] !== LIVE_PAYLOAD_VERSION) throw new Error("bad live payload version");
  let offset = 1;
  const account = readLengthPrefixed(payload, offset, "author.account");
  offset = account.next;
  const device = readLengthPrefixed(payload, offset, "author.device");
  offset = device.next;
  const deviceName = readLengthPrefixed(payload, offset, "author.deviceName");
  offset = deviceName.next;
  return {
    author: { account: account.value, device: device.value, deviceName: deviceName.value },
    body: payload.slice(offset),
  };
}
