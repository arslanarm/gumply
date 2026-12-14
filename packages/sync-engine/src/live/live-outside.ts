/**
 * L-E3b: which changes of a live page's file are outside writes.
 *
 * The vault's watcher reports every write of the file, Gumply's own autosaves included, sometimes
 * twice, and sometimes while another program is still writing. Only settled bytes that Gumply
 * didn't write are an outside write. This is decided by content, never by a time window, so a
 * real outside write right after an autosave still counts.
 *
 * `base` is what the next outside write is compared with: the last bytes of the file the session
 * has accounted for (Gumply's own write, or an outside write already mapped or copied).
 */
import { errorCode } from "../log-place.js";

export interface LiveFileRead {
  bytes: Uint8Array;
  hash: string;
  /** Hash of the last bytes Gumply itself wrote to this file, if any. */
  ownHash: string | undefined;
}

export interface LiveOutsideDeps {
  /** The file now, read once Gumply's own writes in progress have finished; null when missing. */
  read(path: string): Promise<LiveFileRead | null>;
  /** Map the write into the session or keep a copy. Rejects when it did neither. */
  deliver(path: string, bytes: Uint8Array): Promise<void>;
  log?: (code: string) => void;
  /** Two reads this far apart must agree: another program may still be writing. */
  settleMs?: number;
  /** A file that never settles is taken as it is after this long. */
  maxWaitMs?: number;
}

export interface LiveOutside {
  open(path: string): void;
  close(path: string): void;
  /**
   * #kzkvfbg7: the page's file moved. What was accounted for goes with it, and Gumply's own bytes
   * at the new name (a rename rewrites the title) are the base from then on.
   */
  moved(from: string, to: string): void;
  /** The watcher saw this file change. */
  changed(path: string): void;
  /** Null until the session has accounted for any bytes: the manifest version is the base then. */
  base(path: string): Uint8Array | null;
}

interface PageState {
  base: LiveFileRead | null;
  /** `base` came from another program, not from Gumply. */
  baseIsOutside: boolean;
  running: boolean;
  again: boolean;
}

export function createLiveOutside(deps: LiveOutsideDeps): LiveOutside {
  const pages = new Map<string, PageState>();
  const settleMs = deps.settleMs ?? 100;
  const maxWaitMs = deps.maxWaitMs ?? 2000;

  const isOwn = (state: PageState, read: LiveFileRead): boolean =>
    read.hash === read.ownHash &&
    // Another program put Gumply's earlier bytes back: no write of ours came after the outside one.
    !(state.baseIsOutside && state.base?.ownHash === read.ownHash);

  const handle = async (path: string, state: PageState): Promise<void> => {
    let read = await deps.read(path);
    const giveUpAt = Date.now() + maxWaitMs;
    for (;;) {
      if (read && read.hash === state.base?.hash) return;
      if (read && isOwn(state, read)) {
        state.base = read;
        state.baseIsOutside = false;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      const next = await deps.read(path);
      const settled = next?.hash === read?.hash;
      read = next;
      if (settled || Date.now() >= giveUpAt) break;
    }
    // Missing: deleted or moved outside, which the app follows itself. Closed: sync takes it.
    if (!read || pages.get(path) !== state) return;
    if (read.hash === state.base?.hash || isOwn(state, read)) return handle(path, state);
    await deps.deliver(path, read.bytes);
    state.base = read;
    state.baseIsOutside = true;
  };

  return {
    open(path) {
      const state: PageState = { base: null, baseIsOutside: false, running: false, again: false };
      pages.set(path, state);
      // Gumply may have saved the page since the manifest version: its own bytes are the newer base.
      void deps.read(path).then((read) => {
        if (read && read.hash === read.ownHash) state.base ??= read;
      }, () => undefined);
    },
    close(path) {
      pages.delete(path);
    },
    moved(from, to) {
      const state = pages.get(from);
      if (!state) return;
      pages.delete(from);
      pages.set(to, state);
      void deps.read(to).then((read) => {
        if (read && read.hash === read.ownHash) {
          state.base = read;
          state.baseIsOutside = false;
        }
      }, () => undefined);
    },
    base(path) {
      return pages.get(path)?.base?.bytes ?? null;
    },
    changed(path) {
      const state = pages.get(path);
      if (!state) return;
      state.again = true;
      if (state.running) return;
      state.running = true;
      void (async () => {
        while (state.again && pages.get(path) === state) {
          state.again = false;
          await handle(path, state).catch((error) =>
            deps.log?.(`live_outside_failed:${errorCode(error)}`),
          );
        }
        state.running = false;
      })();
    },
  };
}
