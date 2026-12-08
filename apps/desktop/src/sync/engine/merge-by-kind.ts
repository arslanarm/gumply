/** The §7.3 dispatcher: `kind` chooses the merge; E5 writes the result. */
import type { FileKind } from "./types.js";
import type { MergeResult } from "./merge-page.js";
import { mergePage } from "./merge-page.js";
import { mergeBoard } from "./merge-board.js";
import { mergeBase } from "./merge-base.js";
import { mergeInk } from "./merge-ink.js";
import { mergeSettings } from "./merge-settings.js";

export type { MergeResult } from "./merge-page.js";

/** `file` and `obsidian` are never merged (the caller keeps a copy); `page` is E3. */
export function mergeByKind(
  kind: FileKind,
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
  path?: string,
): MergeResult {
  switch (kind) {
    case "page":
      return mergePage(base, local, remote);
    case "board":
      return mergeBoard(base, local, remote);
    case "base":
      return mergeBase(base, local, remote);
    case "ink":
      return mergeInk(base, local, remote);
    case "settings":
      return path === undefined ? { ok: false } : mergeSettings(path, base, local, remote);
    case "file":
    case "obsidian":
      return { ok: false };
  }
}
