import type { SaveState } from "../editor/autosave.js";

/** Longer than main takes to let an outside write settle and then map or copy it. */
export const LIVE_CONFLICT_GRACE_MS = 5000;

/**
 * L-E3b: on a live page an outside write is mapped or copied within moments, and the refused save
 * then goes through by itself. Asking "Reload / Keep mine" meanwhile would offer to drop text the
 * session still holds, so a conflict is reported only if it lasts. Display only: the save itself
 * stays refused until the editor has the new version.
 */
export function liveSaveState(
  report: (state: SaveState) => void,
  isLive: () => boolean,
  graceMs = LIVE_CONFLICT_GRACE_MS,
): { onState: (state: SaveState) => void; cancel: () => void } {
  let held: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (held !== null) clearTimeout(held);
    held = null;
  };
  return {
    cancel,
    onState(state) {
      cancel();
      if (state !== "conflict" || !isLive()) return report(state);
      held = setTimeout(() => {
        held = null;
        report(state);
      }, graceMs);
    },
  };
}
