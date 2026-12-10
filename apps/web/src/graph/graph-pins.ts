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
  baselineAfterPin,
  clearMovesCursor,
  movePinIds,
  movesQuery,
  onPinsCarried,
  parsePins,
  pinsStorageKey as storageKey,
  pruneMissingPins,
  readMovesCursor,
  serializePins,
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
  /** One moves request at a time; the page-list poll can be faster than a slow request. */
  const movesInFlight = useRef(false);
  /** The pin count the view last saw, and whether the next poll must take a fresh baseline. */
  const shownPins = useRef(0);
  const baselineNext = useRef(false);

  useEffect(() => {
    let live = true;
    // #h6pzsd34: on the page-list cadence and only while there are pins, ask for
    // renames the app did not make itself and carry their pins (a menu, menu-updated names).
    const refreshMoves = () => {
      const folder = vault.current;
      if (!live || folder === null || positions.current.size === 0 || movesInFlight.current) return;
      movesInFlight.current = true;
      const baseline = baselineNext.current;
      baselineNext.current = false;
      // Pins came back after a gap: drop the cursor so the poll takes a fresh
      // baseline; nothing from the gap can be carried onto a reused id.
      if (baseline) clearMovesCursor(folder);
      const query = movesQuery(baseline ? null : readMovesCursor(folder), baseline);
      void api.moves(query).then(
        (feed) => {
          if (live && vault.current !== null) applyMovesFeed(feed, vault.current);
        },
        () => undefined,
      ).finally(() => {
        movesInFlight.current = false;
      });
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
      shownPins.current = positions.current.size;
      setLoaded(true);
      refreshMoves();
    });
    // A rename or move while the graph is open: the pins follow the page.
    const stop = onPinsCarried((from, to) => {
      if (movePinIds(positions.current, from, to)) changed();
    });
    return () => {
      live = false;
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
  const changed = (): void => {
    setVersion((v) => v + 1);
    save();
    // #h6pzsd34: polling stops with 0 pins, so the cursor could grow stale while
    // "Untitled" is renamed and recreated. Re-baseline when pins come back.
    const count = positions.current.size;
    if (baselineAfterPin(shownPins.current, count)) baselineNext.current = true;
    shownPins.current = count;
  };

  return useMemo(
    () =>
      loaded
        ? {
            positions: positions.current,
            version,
            pin: (id, x, y) => {
              positions.current.set(id, [x, y]);
              changed();
            },
            unpin: (id) => {
              if (positions.current.delete(id)) changed();
            },
            clear: () => {
              if (positions.current.size === 0) return;
              positions.current.clear();
              changed();
            },
            restore: (pins) => {
              for (const [id, at] of pins) positions.current.set(id, at);
              changed();
            },
            prune: (exists) => {
              if (pruneMissingPins(positions.current, exists) > 0) changed();
            },
          }
        : null,
    [loaded, version], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
