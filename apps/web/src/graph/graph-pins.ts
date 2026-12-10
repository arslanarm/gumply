/**
 * #9ig2rdw5 (prototype): pages the user dragged into place on the global graph stay there (pinned). A pin is the
 * page's id and its graph-space position. The prototype keeps pins in this browser, per vault; the agreed version
 * moves them into the vault.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { vaultPath } from "./GraphList.js";
import { api, onPagesPolled } from "../api/client.js";
import {
  applyMovesFeed,
  carryPins,
  createMovesPoller,
  handlePinsMessage,
  movePinIds,
  onPinsCarried,
  parsePins,
  pinsStorageKey as storageKey,
  pruneMissingPins,
  serializePins,
  type MovesPoller,
  type PinsChange,
  type PinPosition,
} from "../lib/graph-pins-store.js";

export { parsePins, serializePins, type PinPosition };

export interface GraphPins {
  /** The pinned pages and where; read it, change it through the methods (they save). */
  readonly positions: ReadonlyMap<string, PinPosition>;
  /** Bumped on every change: a cheap key for redraws. */
  readonly version: number;
  pin: (id: string, x: number, y: number) => void;
  unpin: (id: string) => void;
  clear: () => void;
  /** Puts a set of pins back (Undo after Unpin all or Reset layout). */
  restore: (pins: ReadonlyMap<string, PinPosition>) => void;
  /** Drops pins whose page is gone (a delete, an outside rename): quiet, no toast. */
  prune: (exists: (id: string) => boolean) => void;
}

/** The global graph's pins, loaded once per view (null until the vault is known, so the first layout has them). */
export function useGraphPins(): GraphPins | null {
  const positions = useRef(new Map<string, PinPosition>());
  const vault = useRef<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);
  const poller = useRef<MovesPoller | null>(null);
  /**
   * #h6pzsd34/#kb4dwzxq e2e review: a page-list update can drop a renamed page before the
   * moves feed's carry arrives. Hold the existence prune while a moves request
   * is in flight, then run it (the carry has landed by then).
   */
  const pendingPrune = useRef<((id: string) => boolean) | null>(null);
  /** #kb4dwzxq: this view's id and the cross-tab channel for its vault's pins. */
  const source = useRef(`view-${Math.random().toString(36).slice(2)}`);
  const channel = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    let live = true;
    // #h6pzsd34: on the page-list cadence and only while there are pins, ask for
    // renames the app did not make itself and carry their pins (a menu, menu-updated names).
    poller.current = createMovesPoller({
      vault: () => vault.current,
      fetch: (query) => api.moves(query),
      apply: (feed, folder) => {
        if (live) applyMovesFeed(feed, folder);
      },
      onIdle: () => {
        const pending = pendingPrune.current;
        if (pending) {
          pendingPrune.current = null;
          pruneNow(pending);
        }
      },
    });
    const refreshMoves = () => {
      if (live && vault.current !== null && positions.current.size > 0) poller.current?.poll();
    };
    const stopPoll = onPagesPolled(refreshMoves);
    void vaultPath().then((path) => {
      if (!live) return;
      vault.current = path;
      try {
        positions.current = parsePins(window.localStorage.getItem(storageKey(path)));
      } catch {
        positions.current = new Map();
      }
      poller.current?.pins(positions.current.size);
      setLoaded(true);
      refreshMoves();
      // #kb4dwzxq: another tab or window on this vault pins, unpins or carries a pin:
      // apply it here and save, never rebroadcast (no echo loop).
      if (typeof BroadcastChannel !== "undefined") {
        const sync = new BroadcastChannel(`gumply:graph-pins:${path}`);
        sync.onmessage = (event: MessageEvent) => {
          if (!live) return;
          if (!handlePinsMessage(positions.current, event.data, source.current)) return;
          // A remote carry also tells the view (and the graph model) to catch
          // up, exactly as a local one from the moves feed does; applying it
          // again here is idempotent and does not re-broadcast.
          const change = (event.data as { change?: { op?: string; from?: string; to?: string } }).change;
          if (change?.op === "carry" && typeof change.from === "string" && typeof change.to === "string") {
            carryPins(change.from, change.to);
          }
          changed();
        };
        channel.current = sync;
      }
    });
    // A rename or move while the graph is open: the pins follow the page.
    const stop = onPinsCarried((from, to) => {
      // Broadcast the carry too: the moves cursor is shared, so a tab that skips
      // the feed sequence (another tab carried it) would otherwise drop the pin.
      if (movePinIds(positions.current, from, to)) changed({ op: "carry", from, to });
    });
    return () => {
      live = false;
      poller.current = null;
      channel.current?.close();
      channel.current = null;
      stop();
      stopPoll();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Saved at once: pins change once per drop, and a reload right after a drop must keep it (a debounced save
  // was lost then: a reload doesn't unmount the view).
  function save(): void {
    if (vault.current === null) return;
    try {
      const key = storageKey(vault.current);
      if (positions.current.size === 0) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, serializePins(positions.current));
    } catch {
      // Private mode: the pins last for this visit.
    }
  }
  /** Drop pins whose page is gone, keeping the graph's quiet "no toast" rule. */
  const pruneNow = (exists: (id: string) => boolean): void => {
    const before = new Set(positions.current.keys());
    if (pruneMissingPins(positions.current, exists) > 0) {
      const ids = [...before].filter((id) => !positions.current.has(id));
      changed({ op: "prune", ids });
    }
  };

  /** `change` is this view's own edit: after saving it, tell the other tabs (never on a remote apply). */
  const changed = (change?: PinsChange): void => {
    setVersion((v) => v + 1);
    save();
    // #h6pzsd34: a 0 → 1 pin change takes the moves baseline at once (queued if a request is in flight).
    poller.current?.pins(positions.current.size);
    if (change && channel.current) channel.current.postMessage({ source: source.current, change });
  };

  return useMemo(
    () =>
      loaded
        ? {
            positions: positions.current,
            version,
            pin: (id, x, y) => {
              positions.current.set(id, [x, y]);
              changed({ op: "pin", id, x, y });
            },
            unpin: (id) => {
              if (positions.current.delete(id)) changed({ op: "unpin", id });
            },
            clear: () => {
              if (positions.current.size === 0) return;
              positions.current.clear();
              changed({ op: "clear" });
            },
            restore: (pins) => {
              for (const [id, at] of pins) positions.current.set(id, at);
              changed({ op: "restore", pins: [...pins].map(([id, at]) => [id, [at[0], at[1]]] as [string, [number, number]]) });
            },
            prune: (exists) => {
              if (poller.current?.busy()) {
                pendingPrune.current = exists;
                return;
              }
              pruneNow(exists);
            },
          }
        : null,
    [loaded, version], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
