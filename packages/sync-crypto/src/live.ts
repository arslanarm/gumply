/**
 * Encrypted live-editing frames (`plan/sync` §15.2.4, §15.3 L-C1).
 *
 * A live frame reuses the phase-1 frame primitives — the key epoch, a fresh
 * random 96-bit nonce, AES-256-GCM with a 128-bit tag, and the vault's derived
 * frame key (`Kframe`) — but has its **own magic byte and its own layout**. The
 * distinct magic (`LIVE_FRAME_MAGIC = 2`, next to phase-1's `FRAME_MAGIC = 1`)
 * means a phase-1 parser (`parseContainer`, a keyless commit check) refuses a
 * live frame instead of reading its header as a phase-1 nonce. The layout:
 *
 *   [magic:u8 = 2][epoch:u32 big-endian]
 *   [sender: lp(account) lp(device)]
 *   [nonce:12][AES-256-GCM ciphertext+tag:16]
 *
 * `lp(x)` is a u32 big-endian length followed by the UTF-8 bytes. Only the
 * sender's account id and device id are cleartext: they are all the server needs
 * to enforce per-message roles (a `read` member may not send) and to check
 * header sender = the socket's authenticated account, without decrypting
 * (`plan/sync` §15.6). The human device name ("Anna's laptop") is personal and
 * private: it rides **inside the encrypted payload** (`encodeLivePayload`), and
 * receivers read it after decrypting, or fall back to their own device list.
 *
 * The AAD binds the sender block together with the vault, file, session, a
 * per-device frame counter, the payload kind and the epoch, so neither a relay
 * nor a malicious server can change the sender, move a frame to another file or
 * session, replay it as another device or counter, or relabel an awareness frame
 * as a document update: any such change fails the GCM tag. The device name is
 * protected by the same tag because it is in the encrypted payload.
 *
 * The counter is the sender's own monotonic per-session counter; it is not a
 * secret and may travel next to the frame in the `live.update` envelope. Its
 * replay check (a counter ≤ the last seen per session and device) belongs to the
 * receiver's session layer (L-W1). The server counts frames per vault key with
 * the existing S10 counter: a live update is exactly one frame, so it adds one.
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

/** Live-frame magic, distinct from phase-1 `FRAME_MAGIC = 1` so the layouts cannot be confused. */
export const LIVE_FRAME_MAGIC = 2;

/** Payload kinds (`plan/sync` §15.3 L-C1). Stored updates are 0 and 3; 1 and 2 are relayed. */
export const LIVE_KIND_Y_UPDATE = 0;
export const LIVE_KIND_STATE_VECTOR = 1;
export const LIVE_KIND_AWARENESS = 2;
export const LIVE_KIND_SNAPSHOT = 3;
export type LiveFrameKind = 0 | 1 | 2 | 3;

/** Offset of the epoch in every live frame header (right after the magic). */
export const LIVE_FRAME_EPOCH_OFFSET = 1;
/** The smallest live frame: magic + epoch + two length fields + nonce + tag. */
export const LIVE_FRAME_MIN_BYTES = 1 + KEY_EPOCH_BYTES + 2 * 4 + NONCE_BYTES + TAG_BYTES;
/**
 * Cap on a cleartext header id (sender account, device) and on the context ids
 * bound in the AAD (vault, file, session). Those are UUIDs or 22-char base64url
 * ids, so 128 UTF-8 bytes is generous. The human device name in the payload is
 * *not* an id and has its own, larger cap below.
 */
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

/** The cleartext identity of a live message: the account and device that sent it. */
export interface LiveSender {
  /** Account id (phase 5: another person; today the owner). */
  account: string;
  /** Device id, the same id commits carry. */
  device: string;
}

/** The encrypted half of a live message: everything bound but sent under the tag. */
export interface LiveFrameContext {
  vaultId: string;
  fileId: string;
  sessionId: string;
  /** The sender's monotonic frame counter; a replayed or renumbered frame fails. */
  counter: number;
  kind: LiveFrameKind;
}

export interface EncryptLiveFrameParams extends LiveFrameContext {
  /** The derived frame key (`deriveFrameKey`, Kframe); never the raw vault key. */
  frameKey: CryptoKey;
  epoch: number;
  sender: LiveSender;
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
  assertCounter(context.counter);
  assertKind(context.kind);
}

/**
 * Canonical, unambiguous AAD for one live frame. Every variable-length field,
 * the cleartext sender included, is length-prefixed (as in `frameAad`), so
 * splicing two fields is impossible; the counter, kind and epoch are
 * fixed-width and last.
 */
export function liveFrameAad(epoch: number, context: LiveFrameContext, sender: LiveSender): Uint8Array {
  assertEpoch(epoch);
  assertContext(context);
  assertSender(sender);
  return concatBytes([
    textEncoder.encode(`${LIVE_AAD_PREFIX}\n`),
    lengthPrefixed(context.vaultId),
    lengthPrefixed(context.fileId),
    lengthPrefixed(context.sessionId),
    lengthPrefixed(sender.account),
    lengthPrefixed(sender.device),
    u32be(context.counter),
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

interface LiveFrameHeader {
  epoch: number;
  sender: LiveSender;
  /** Offset of the nonce, i.e. the end of the cleartext header. */
  nonceOffset: number;
}

function parseLiveHeader(frame: Uint8Array): LiveFrameHeader {
  assertFrameShape(frame);
  const epoch = readU32be(frame, LIVE_FRAME_EPOCH_OFFSET);
  let offset = LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES;
  const account = readHeaderString(frame, offset, "sender.account");
  offset = account.next;
  const device = readHeaderString(frame, offset, "sender.device");
  offset = device.next;
  if (offset + NONCE_BYTES + TAG_BYTES > frame.length) throw new Error("frame is too short");
  return {
    epoch,
    sender: { account: account.value, device: device.value },
    nonceOffset: offset,
  };
}

/** Read the epoch without a key. The server may route on it; it may not change it. */
export function liveFrameEpoch(frame: Uint8Array): number {
  return parseLiveHeader(frame).epoch;
}

/**
 * Read the cleartext sender without a key. The server uses it to check the
 * sender's role and that it matches the socket's authenticated account; the
 * receiver can compare it to the session peer list. It is authenticated by the
 * AAD, so a changed sender fails decryption (`decryptLiveFrame`). The device
 * name is not here; read it from the decrypted payload.
 */
export function liveFrameSender(frame: Uint8Array): LiveSender {
  return parseLiveHeader(frame).sender;
}

function encodeSenderHeader(sender: LiveSender): Uint8Array {
  return concatBytes([lengthPrefixed(sender.account), lengthPrefixed(sender.device)]);
}

function withHeader(epoch: number, sender: LiveSender, nonce: Uint8Array, cipher: Uint8Array): Uint8Array {
  const senderBytes = encodeSenderHeader(sender);
  const frame = new Uint8Array(1 + KEY_EPOCH_BYTES + senderBytes.length + nonce.length + cipher.length);
  frame[0] = LIVE_FRAME_MAGIC;
  frame.set(u32be(epoch), LIVE_FRAME_EPOCH_OFFSET);
  frame.set(senderBytes, LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES);
  frame.set(nonce, LIVE_FRAME_EPOCH_OFFSET + KEY_EPOCH_BYTES + senderBytes.length);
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
  const { frameKey, epoch, sender, payload } = params;
  assertEpoch(epoch);
  assertContext(params);
  assertSender(sender);
  if (!(payload instanceof Uint8Array)) throw new Error("payload must be a Uint8Array");
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_BYTES) {
    throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  }

  const cipher = new Uint8Array(
    await subtle().encrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params, sender)),
        tagLength: 128,
      },
      frameKey,
      bs(payload),
    ),
  );
  return withHeader(epoch, sender, nonce, cipher);
}

/**
 * Decrypt one live frame. The sender is taken from the cleartext header, bound
 * into the AAD and therefore authenticated by the tag; `params.sender`, when
 * given, must equal it. Refuses a frame whose magic or header epoch differs
 * from the caller's expectation, and any tampering with the header (including
 * the sender), nonce, ciphertext or the rest of the bound context.
 */
export async function decryptLiveFrame(params: DecryptLiveFrameParams): Promise<Uint8Array> {
  const { frameKey, epoch, frame } = params;
  assertEpoch(epoch);
  assertContext(params);

  const header = parseLiveHeader(frame);
  if (header.epoch !== epoch) {
    throw new Error(`key epoch mismatch: frame ${header.epoch}, expected ${epoch}`);
  }
  if (params.sender) {
    assertSender(params.sender);
    if (params.sender.account !== header.sender.account || params.sender.device !== header.sender.device) {
      throw new Error("live frame sender mismatch");
    }
  }

  const nonce = frame.slice(header.nonceOffset, header.nonceOffset + NONCE_BYTES);
  const cipher = frame.slice(header.nonceOffset + NONCE_BYTES);
  return new Uint8Array(
    await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: bs(nonce),
        additionalData: bs(liveFrameAad(epoch, params, header.sender)),
        tagLength: 128,
      },
      frameKey,
      bs(cipher),
    ),
  );
}

/**
 * The encrypted body of a live message: the personal device name, then the
 * opaque bytes (a Yjs update, a state vector, awareness, or a snapshot). Both
 * are under the GCM tag, so a relay never learns the device name, and the
 * receiver can show it without asking the server.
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
