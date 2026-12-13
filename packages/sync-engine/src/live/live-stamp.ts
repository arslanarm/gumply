/**
 * #2cfkvgw7: a page committed from a live room says which room state its text is.
 *
 * When an editor leaves a live page, it reports the state vector of its room doc and the hash of the
 * page text it serialized from that doc (the text its last save wrote). Main keeps that as the page's
 * left room. The round then:
 * - **stamps** this device's next commit of the page with `{ v, room, sv, text }`, but only when the
 *   file's text still hashes to what the room wrote. A file changed in any other way (offline, by
 *   another app, a History restore, an outside edit the room didn't take) goes out unstamped;
 * - **uses** a stamp on a version it put off while the page was held here: if this device's room doc
 *   (same room) includes the stamp's state vector, and its own file is still the room's text, the
 *   stamped version is an earlier state of what this device has, so it is the merge base, not a side.
 *
 * Identity is CRDT ids (the state vector) and whole-content hashes, never a comparison of text parts
 * (guidelines §1.1). The stamp rides in the commit's encrypted `put`; older versions ignore the field.
 */
import * as Y from "yjs";
import { parseFrontmatter } from "@gumply/core";
import { base64ToBytes, bytesToBase64, utf8Decode, utf8Encode } from "../encoding.js";
import { createHash } from "../platform-crypto.js";

/** The stamp's format version. */
export const LIVE_STAMP_VERSION = 1;

/** A state vector longer than this (base64 characters) is neither sent nor kept. */
export const MAX_STATE_VECTOR_CHARS = 16_384;

/** A room id longer than this is neither sent nor kept. */
export const MAX_ROOM_ID_CHARS = 128;

/** Pages whose left room is kept at once; the page left longest ago goes first. */
export const MAX_LEFT_ROOMS = 16;

const HASH = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** What an editor reported when it left a page's room, with the room's id. */
export interface LeftRoom {
  room: string;
  /** The editor's room doc state vector (`Y.encodeStateVector`). */
  sv: Uint8Array;
  /** SHA-256 hex of the page text the editor serialized from that doc (`roomTextKey`). */
  hash: string;
}

/** On a commit's `put` of a page: the room state its text is. */
export interface LiveStamp {
  v: typeof LIVE_STAMP_VERSION;
  room: string;
  /** Base64 of the state vector. */
  sv: string;
  /** SHA-256 hex of the page text (`pageTextKey`). */
  text: string;
}

/** Why a stamp on a put-off version wasn't used (logged as a code). */
export type StampIgnored = "unknown_version" | "malformed";

/** The page text both sides hash: line ends as `\n`, without the blank lines around it. */
export function roomTextKey(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** A page file's text (its properties left out), as `roomTextKey` gives it. */
export function pageTextKey(file: string): string {
  return roomTextKey(parseFrontmatter(file).content);
}

/** #5tuxvscu: SHA-256 hex of a page file's text, as an editor's left report hashes its room text. */
export function pageTextHash(file: Uint8Array): string {
  return createHash("sha256").update(utf8Encode(pageTextKey(utf8Decode(file)))).digest("hex");
}

/** A well-formed left room report from an editor (`{ v, sv, hash }`), or null. */
export function parseLeftReport(value: unknown): { sv: Uint8Array; hash: string } | null {
  if (!value || typeof value !== "object") return null;
  const report = value as { v?: unknown; sv?: unknown; hash?: unknown };
  if (report.v !== LIVE_STAMP_VERSION || typeof report.hash !== "string" || !HASH.test(report.hash)) return null;
  const sv = stateVectorOf(report.sv);
  return sv ? { sv, hash: report.hash } : null;
}

/** Each page's left room, as the last leave of that page reported it. */
export class LeftRooms {
  private readonly byPath = new Map<string, LeftRoom>();

  set(path: string, room: LeftRoom | null): void {
    this.byPath.delete(path);
    if (!room) return;
    this.byPath.set(path, room);
    while (this.byPath.size > MAX_LEFT_ROOMS) this.byPath.delete(this.byPath.keys().next().value!);
  }

  get(path: string): LeftRoom | undefined {
    return this.byPath.get(path);
  }

  /** The page's left room, gone from here: one commit of the page uses it, at most. */
  take(path: string): LeftRoom | undefined {
    const room = this.byPath.get(path);
    this.byPath.delete(path);
    return room;
  }
}

/** The stamp for a commit of a page whose text hashes to `textHash`, if it is the room's text. */
export function stampFor(room: LeftRoom | undefined, textHash: string): LiveStamp | undefined {
  if (!room || room.hash !== textHash) return undefined;
  const sv = bytesToBase64(room.sv);
  if (sv.length > MAX_STATE_VECTOR_CHARS || room.room.length > MAX_ROOM_ID_CHARS) return undefined;
  return { v: LIVE_STAMP_VERSION, room: room.room, sv, text: textHash };
}

/**
 * A `live` field as it arrived on a put. Kept on the manifest entry only as a small object, so a
 * newer version's stamp can be told apart (and logged) from none; read with `readStamp`.
 */
export function keptStamp(value: unknown): object | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  let size: number;
  try {
    size = JSON.stringify(value).length;
  } catch {
    return undefined;
  }
  return size <= MAX_STATE_VECTOR_CHARS + 512 ? value : undefined;
}

/** A kept `live` field: the stamp, why it can't be used, or nothing. */
export function readStamp(value: unknown): { stamp: LiveStamp } | { ignored: StampIgnored } | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object") return { ignored: "malformed" };
  const stamp = value as Partial<LiveStamp>;
  if (stamp.v !== LIVE_STAMP_VERSION) return { ignored: typeof stamp.v === "number" ? "unknown_version" : "malformed" };
  if (
    typeof stamp.room !== "string" || stamp.room.length === 0 || stamp.room.length > MAX_ROOM_ID_CHARS ||
    typeof stamp.text !== "string" || !HASH.test(stamp.text) ||
    !stateVectorOf(stamp.sv)
  ) {
    return { ignored: "malformed" };
  }
  return { stamp: { v: LIVE_STAMP_VERSION, room: stamp.room, sv: stamp.sv as string, text: stamp.text } };
}

/** Whether a doc with state vector `have` has everything one with `want` had (each client's clock). */
export function includesState(have: Uint8Array, want: string): boolean {
  const mine = Y.decodeStateVector(have);
  const theirs = Y.decodeStateVector(stateVectorOf(want)!);
  for (const [client, clock] of theirs) if ((mine.get(client) ?? 0) < clock) return false;
  return true;
}

/** A base64 state vector Yjs can read, as bytes, or null. */
function stateVectorOf(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length > MAX_STATE_VECTOR_CHARS || !BASE64.test(value)) return null;
  try {
    const bytes = base64ToBytes(value);
    Y.decodeStateVector(bytes);
    return bytes;
  } catch {
    return null;
  }
}
