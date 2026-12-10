/**
 * The live wire format (`plan/sync-live` §15.3.1): one binary WebSocket frame
 * per message, `[u8 type][u32 big-endian headerLen][header JSON UTF-8][body?]`.
 * The body, where present, is one L-C1 live frame (magic 2).
 */

export const LIVE_JOIN = 1;
export const LIVE_UPDATE = 2;
export const LIVE_AWARENESS = 3;
export const LIVE_LEAVE = 4;
export const LIVE_END = 5;
export const LIVE_SNAPSHOT = 6;
export const LIVE_JOINED = 101;
export const LIVE_UPDATE_OUT = 102;
export const LIVE_AWARENESS_OUT = 103;
export const LIVE_PEER = 104;
export const LIVE_ENDED = 105;
export const LIVE_ERROR = 200;

export type LiveMessageType = number;

export interface LiveMessage {
  type: LiveMessageType;
  header: Record<string, unknown>;
  /** Absent for control messages (join, leave, end) and server updates with no body. */
  body?: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function encodeLiveMessage(
  type: LiveMessageType,
  header: Record<string, unknown>,
  body?: Uint8Array,
): Uint8Array {
  if (!Number.isInteger(type) || type < 1 || type > 255) throw new Error(`invalid live message type: ${String(type)}`);
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("live header must be an object");
  const json = textEncoder.encode(JSON.stringify(header));
  const out = new Uint8Array(1 + 4 + json.length + (body?.length ?? 0));
  out[0] = type;
  new DataView(out.buffer).setUint32(1, json.length);
  out.set(json, 5);
  if (body) out.set(body, 5 + json.length);
  return out;
}

export function decodeLiveMessage(data: Uint8Array): LiveMessage {
  if (!(data instanceof Uint8Array) || data.length < 5) throw new Error("short live message");
  const type = data[0]!;
  if (type < 1) throw new Error("invalid live message type");
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1);
  const end = 5 + length;
  if (end > data.length) throw new Error("short live message header");
  let header: unknown;
  try {
    header = JSON.parse(textDecoder.decode(data.slice(5, end)));
  } catch {
    throw new Error("bad live message header");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("bad live message header");
  const body = end < data.length ? data.slice(end) : undefined;
  return { type, header: header as Record<string, unknown>, body };
}
