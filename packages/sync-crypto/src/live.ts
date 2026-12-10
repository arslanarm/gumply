/**
 * Encrypted live-editing frames (`plan/sync-live` §15.3 L-C1 / L-C1b).
 *
 * A live frame reuses the phase-1 frame primitives — the key epoch, a fresh
 * random 96-bit nonce, AES-256-GCM with a 128-bit tag, and the vault's derived
 * frame key (`Kframe`) — with its own magic (2) and layout:
 *
 *   [magic:u8 = 3][epoch:u32 big-endian][counter:u32 big-endian]
 *   [sender: lp(account) lp(device)]
 *   [nonce:12][AES-256-GCM ciphertext+tag:16]
 *
 * `lp(x)` is a u32 big-endian length followed by the UTF-8 bytes. The sender's
 * account id, device id and per-device frame counter are cleartext: the server
 * needs the sender for its role check (`plan/sync` §15.6), and a receiver needs
 * the counter to rebuild the AAD. All three are **bound in the AAD**, so any
 * change (including the counter) fails the GCM tag. The human device name
 * ("Anna's laptop") is personal: it rides inside the encrypted payload
 * (`encodeLivePayload`).
 *
 * The AAD also binds the vault, file, session, payload kind and epoch. The
 * per-device counter lets a receiver refuse a replayed or renumbered frame. The
 * counter is not secret and is repeated in the header so the receiver (and the
 * server) can read it without a key.
 *
 * The server counts frames per vault key with the existing S10 counter: a live
 * update is exactly one frame, so it adds one.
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
import { KEY_EPOCH_BYTES, MAX_KEY_EPOCH, NONCE_BYTES, TAG_BYTES } from "./frames.js";

/** Live-frame magic. 3 (not 2) so a server still on the old parser refuses it cleanly. */
export const LIVE_FRAME_MAGIC = 3;

/** Payload kinds (`plan/sync-live` §15.3 L-C1). Kinds are implied by the message type on the wire. */
export const LIVE_KIND_Y_UPDATE = 0;
export const LIVE_KIND_STATE_VECTOR = 1;
export const LIVE_KIND_AWARENESS = 2;
export const LIVE_KIND_SNAPSHOT = 3;
export type LiveFrameKind = 0 | 1 | 2 | 3;

/** Offset of the epoch in every live frame header (right after the magic). */
export const LIVE_FRAME_EPOCH_OFFSET = 1;
/** The smallest live frame: magic + epoch + two length fields + counter + nonce + tag. */
export const LIVE_FRAME_MIN_BYTES = 1 + KEY_EPOCH_BYTES + 2 * 4 + 4 + NONCE_BYTES + TAG_BYTES;
/** Cap on a cleartext header id (sender account, device) and on the AAD context ids. */
export const LIVE_ID_MAX_BYTES = 128;
/** Device names are hostnames cut at 100 characters; 100 code points are at most 400 UTF-8 bytes. */
export const LIVE_DEVICE_NAME_MAX_BYTES = 400;

/** Payload format version; additive changes bump it. */
export const LIVE_PAYLOAD_VERSION = 1;

const MAX_U32 = 0xffffffff;
const LIVE_AAD_PREFIX = "gumply-sync/live-frame-aad/v1";
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8(bytes: Uint8Array, name: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(`live frame ${name} is not valid UTF-8`);
  }
}

/** The cleartext sender of a live message. */
export interface LiveSender {
  /** Account id (phase 5: another person; today the owner). */
  account: string;
  /** Device id, the same id commits carry. */
  device: string;
}

/** What a live message is bound to, besides the sender, counter and epoch. */
export interface LiveFrameContext {
  vaultId: string;
  fileId: string;
  sessionId: string;
  kind: LiveFrameKind;
}

export interface EncryptLiveFrameParams extends LiveFrameContext {
  /** The derived frame key (`deriveFrameKey`, Kframe); never the raw vault key. */
  frameKey: CryptoKey;
  epoch: number;
  sender: LiveSender;
  /** The sender's monotonic per-session frame counter: any u32, 0..2^32−1. */
  counter: number;
  payload: Uint8Array;
}

export interface DecryptLiveFrameParams extends LiveFrameContext {
  /** The derived frame key (`deriveFrameKey`, Kframe); never the raw vault key. */
  frameKey: CryptoKey;
  epoch: number;
  frame: Uint8Array;
  /**
   * The sender the caller expects from the session peer list. When set it must
   * equal the cleartext header sender; the AAD check alone already makes a
   * tampered header fail.
   */
  sender?: LiveSender;
}

/** The keyless header of a live frame. */
export interface LiveFrameHeader {
  epoch: number;
  sender: LiveSender;
  counter: number;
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

function assertText(name: string, value: unknown, maxBytes = LIVE_ID_MAX_BYTES): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`live frame ${name} must be a non-empty string`);
  }
  if (textEncoder.encode(value).length > maxBytes) {
    throw new Error(`live frame ${name} is too long (max ${maxBytes} UTF-8 bytes)`);
  }
}

function assertSender(sender: LiveSender | undefined): asserts sender is LiveSender {
  if (!sender || typeof sender !== "object") throw new Error("live frame sender is required");
  assertText("sender.account", sender.account);
  assertText("sender.device", sender.device);
}

function assertContext(context: LiveFrameContext): void {
  assertText("vaultId", context.vaultId);
  assertText("fileId", context.fileId);
  assertText("sessionId", context.sessionId);
  assertKind(context.kind);
}

/**
 * Canonical, unambiguous AAD for one live frame. Every variable-length field,
 * the cleartext sender included, is length-prefixed; the counter, kind and epoch
 * are fixed-width and last.
 */
export function liveFrameAad(
  epoch: number,
  context: LiveFrameContext,
  sender: LiveSender,
  counter: number,
): Uint8Array {
  assertEpoch(epoch);
  assertContext(context);
  assertSender(sender);
  assertCounter(counter);
  return concatBytes([
    textEncoder.encode(`${LIVE_AAD_PREFIX}\n`),
    lengthPrefixed(context.vaultId),
    lengthPrefixed(context.fileId),
    lengthPrefixed(context.sessionId),
    lengthPrefixed(sender.account),
    lengthPrefixed(sender.device),
    u32be(counter),
    new Uint8Array([context.kind]),
    u32be(epoch),
  ]);
}

function assertFrameShape(frame: Uint8Array): void {
  if (!(frame instanceof Uint8Array)) throw new Error("frame must be a Uint8Array");
  if (frame.length < LIVE_FRAME_MIN_BYTES) throw new Error("frame is too short");
  if (frame[0] !== LIVE_FRAME_MAGIC) throw new Error("bad live frame magic");
}

function readHeaderString(frame: Uint8Array, offset: number, name: string): { value: string; next: number } {
  if (offset + 4 > frame.length) throw new Error("frame is too short");
  const length = readU32be(frame, offset);
  offset += 4;
  if (length > LIVE_ID_MAX_BYTES) throw new Error(`live frame ${name} is too long`);
  if (offset + length > frame.length) throw new Error("frame is too short");
  const value = decodeUtf8(frame.slice(offset, offset + length), name);
  assertText(name, value);
  return { value, next: offset + length };
}

interface ParsedLiveHeader {
  header: LiveFrameHeader;
  /** Offset of the nonce, i.e. the end of the cleartext header. */
  nonceOffset: number;
}

function parseLiveHeaderDetailed(frame: Uint8Array): ParsedLiveHeader {
  assertFrameShape(frame);
  const epoch = readU32be(frame, LIVE_FRAME_EPOCH_OFFSET);
  let offset = LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES;
  if (offset + 4 + NONCE_BYTES + TAG_BYTES > frame.length) throw new Error("frame is too short");
  const counter = readU32be(frame, offset);
  offset += 4;
  const account = readHeaderString(frame, offset, "sender.account");
  offset = account.next;
  const device = readHeaderString(frame, offset, "sender.device");
  offset = device.next;
  if (offset + NONCE_BYTES + TAG_BYTES > frame.length) throw new Error("frame is too short");
  return {
    header: { epoch, sender: { account: account.value, device: device.value }, counter },
    nonceOffset: offset,
  };
}

/**
 * Read `{epoch, sender, counter}` without a key. The server uses it for its
 * sender/role check. These bytes are **unauthenticated until `decryptLiveFrame`
 * succeeds**; a receiver must use the header that `decryptLiveFrame` returns,
 * or one it read from the same bytes only after the decrypt succeeded.
 */
export function liveFrameHeader(frame: Uint8Array): LiveFrameHeader {
  return parseLiveHeaderDetailed(frame).header;
}

/** Read the epoch without a key. The relay may route on it; it may not change it. */
export function liveFrameEpoch(frame: Uint8Array): number {
  return liveFrameHeader(frame).epoch;
}

/** Read the cleartext sender without a key. The device name is in the payload. */
export function liveFrameSender(frame: Uint8Array): LiveSender {
  return liveFrameHeader(frame).sender;
}

/** Read the cleartext per-device counter without a key. */
export function liveFrameCounter(frame: Uint8Array): number {
  return liveFrameHeader(frame).counter;
}

function encodeSenderHeader(sender: LiveSender): Uint8Array {
  return concatBytes([lengthPrefixed(sender.account), lengthPrefixed(sender.device)]);
}

function withHeader(
  epoch: number,
  sender: LiveSender,
  counter: number,
  nonce: Uint8Array,
  cipher: Uint8Array,
): Uint8Array {
  const senderBytes = encodeSenderHeader(sender);
  const frame = new Uint8Array(1 + KEY_EPOCH_BYTES + senderBytes.length + 4 + nonce.length + cipher.length);
  frame[0] = LIVE_FRAME_MAGIC;
  frame.set(u32be(epoch), LIVE_FRAME_EPOCH_OFFSET);
  frame.set(u32be(counter), LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES);
  frame.set(senderBytes, LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES + 4);
  frame.set(nonce, LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES + 4 + senderBytes.length);
  frame.set(cipher, frame.length - cipher.length);
  return frame;
}

/** Encrypt one live payload into a single live frame. */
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
  const { frameKey, epoch, sender, counter, payload } = params;
  assertEpoch(epoch);
  assertContext(params);
  assertSender(sender);
  assertCounter(counter);
  if (!(payload instanceof Uint8Array)) throw new Error("payload must be a Uint8Array");
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_BYTES) {
    throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  }

  const cipher = new Uint8Array(
    await subtle().encrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params, sender, counter)),
        tagLength: 128,
      },
      frameKey,
      bs(payload),
    ),
  );
  return withHeader(epoch, sender, counter, nonce, cipher);
}

export interface DecryptLiveFrameResult {
  /** The decrypted payload (see `decodeLivePayload`). */
  payload: Uint8Array;
  /** The header read from the frame, now authenticated by the tag. */
  header: LiveFrameHeader;
}

/**
 * Decrypt one live frame. The sender and counter are taken from the cleartext
 * header, bound into the AAD and therefore authenticated by the tag, and the
 * authenticated header is returned next to the payload (so a replay check never
 * re-reads unauthenticated bytes). `params.sender`, when given, must equal the
 * header sender. Refuses a frame whose magic or header epoch differs from the
 * caller's expectation, and any tampering with the header (sender or counter),
 * nonce, ciphertext or the rest of the bound context.
 */
export async function decryptLiveFrame(params: DecryptLiveFrameParams): Promise<DecryptLiveFrameResult> {
  const { frameKey, epoch, frame } = params;
  assertEpoch(epoch);
  assertContext(params);

  const { header, nonceOffset } = parseLiveHeaderDetailed(frame);
  if (header.epoch !== epoch) {
    throw new Error(`key epoch mismatch: frame ${header.epoch}, expected ${epoch}`);
  }
  if (params.sender) {
    assertSender(params.sender);
    if (params.sender.account !== header.sender.account || params.sender.device !== header.sender.device) {
      throw new Error("live frame sender mismatch");
    }
  }

  const nonce = frame.slice(nonceOffset, nonceOffset + NONCE_BYTES);
  const cipher = frame.slice(nonceOffset + NONCE_BYTES);
  const payload = new Uint8Array(
    await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params, header.sender, header.counter)),
        tagLength: 128,
      },
      frameKey,
      bs(cipher),
    ),
  );
  return { payload, header };
}

/**
 * The encrypted body of a live message: the personal device name, then the
 * opaque bytes (a Yjs update, awareness, or a snapshot). Both are under the GCM
 * tag, so a relay never learns the device name.
 */
export function encodeLivePayload(deviceName: string, body: Uint8Array): Uint8Array {
  assertText("payload.deviceName", deviceName, LIVE_DEVICE_NAME_MAX_BYTES);
  if (!(body instanceof Uint8Array)) throw new Error("payload body must be a Uint8Array");
  return concatBytes([
    new Uint8Array([LIVE_PAYLOAD_VERSION]),
    lengthPrefixed(deviceName),
    body,
  ]);
}

export interface DecodedLivePayload {
  deviceName: string;
  body: Uint8Array;
}

/** Inverse of `encodeLivePayload`; rejects a wrong version or a malformed body. */
export function decodeLivePayload(payload: Uint8Array): DecodedLivePayload {
  if (!(payload instanceof Uint8Array) || payload.length < 1 + 4) throw new Error("short live payload");
  if (payload[0] !== LIVE_PAYLOAD_VERSION) throw new Error("bad live payload version");
  const length = readU32be(payload, 1);
  if (length > LIVE_DEVICE_NAME_MAX_BYTES) throw new Error("live frame payload.deviceName is too long");
  const start = 5;
  if (start + length > payload.length) throw new Error("short live payload");
  const deviceName = decodeUtf8(payload.slice(start, start + length), "payload.deviceName");
  assertText("payload.deviceName", deviceName, LIVE_DEVICE_NAME_MAX_BYTES);
  return { deviceName, body: payload.slice(start + length) };
}
