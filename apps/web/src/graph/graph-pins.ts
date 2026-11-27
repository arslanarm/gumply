/**
 * #9ig2rdw5 (prototype): pages the user dragged into place on the global graph stay there (pinned). A pin is the
 * page's id and its graph-space position. The prototype keeps pins in this browser, per vault; the agreed version
 * moves them into the vault.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { vaultPath } from "./GraphList.js";

export type PinPosition = readonly [number, number];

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
}

const SAVE_DELAY_MS = 400;
const storageKey = (vault: string) => `gumply:graph-pins:${vault}`;

/** Parses stored pins; anything malformed is skipped, never thrown. */
export function parsePins(raw: string | null): Map<string, PinPosition> {
  const pins = new Map<string, PinPosition>();
  if (!raw) return pins;
  try {
    const data = JSON.parse(raw) as { pins?: Record<string, unknown> };
    for (const [id, value] of Object.entries(data.pins ?? {})) {
      if (Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === "number" && Number.isFinite(n))) {
        pins.set(id, [value[0] as number, value[1] as number]);
      }
    }
  } catch {
    // A broken entry starts empty.
  }
  return pins;
}

export function serializePins(pins: ReadonlyMap<string, PinPosition>): string {
  const out: Record<string, [number, number]> = {};
  for (const [id, [x, y]] of pins) out[id] = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  return JSON.stringify({ version: 1, pins: out });
}

/** The global graph's pins, loaded once per view (null until the vault is known, so the first layout has them). */
export function useGraphPins(): GraphPins | null {
  const positions = useRef(new Map<string, PinPosition>());
  const vault = useRef<string | null>(null);
  const timer = useRef<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let live = true;
    void vaultPath().then((path) => {
      if (!live) return;
      vault.current = path;
      try {
        positions.current = parsePins(window.localStorage.getItem(storageKey(path)));
      } catch {
        positions.current = new Map();
      }
      setLoaded(true);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      save();
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  function save(): void {
    timer.current = null;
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
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, SAVE_DELAY_MS);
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
          }
        : null,
    [loaded, version], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
