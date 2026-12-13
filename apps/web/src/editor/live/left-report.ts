/**
 * #2cfkvgw7: what a live page's editor reports when it leaves the room, for the sync round.
 *
 * The state vector of its room doc, and the hash of the page text it serializes from that doc (the
 * text its last save writes). Main adds the room's id. The round stamps this device's next commit of
 * the page with it only while the file is still that text, and takes another device's stamped
 * version as the merge base only when this doc had all of that version's state
 * (`@gumply/sync-engine/live/live-stamp`).
 */
import * as Y from "yjs";
import { LIVE_STAMP_VERSION, roomTextKey } from "@gumply/sync-engine/live/live-stamp";
import { sha256Hex } from "../raw-markdown/sha256.js";

export interface LeftReport {
  v: typeof LIVE_STAMP_VERSION;
  /** Base64 of `Y.encodeStateVector(doc)`. */
  sv: string;
  /** SHA-256 hex of the page text `serialize` gives for the doc. */
  hash: string;
}

/**
 * The report for `doc`. A text the editor can't write gives none, logged as a code: leaving the page
 * must not fail for it, and the round then merges as without a stamp.
 */
export function leftReportOf(doc: Y.Doc, serialize: (doc: Y.Doc) => string, toBase64: (bytes: Uint8Array) => string): LeftReport | undefined {
  try {
    return { v: LIVE_STAMP_VERSION, sv: toBase64(Y.encodeStateVector(doc)), hash: sha256Hex(roomTextKey(serialize(doc))) };
  } catch (error) {
    // A code only (docs/engineering.md §1.3).
    console.warn(`[live] live_left_report_failed:${error instanceof Error ? error.name : "unknown"}`);
    return undefined;
  }
}
