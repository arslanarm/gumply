/**
 * #be89aezf: close a dialog on Escape from the moment it is on screen.
 *
 * A Cmd+K command runs inside a requestAnimationFrame, so a dialog it opens is committed by a
 * non-discrete update and painted **before** React runs passive effects. An Escape listener
 * attached in `useEffect` doesn't exist yet in that window, and a real Escape pressed then was
 * lost (#tc2swxvv: the export dialog stayed open). This hook attaches in `useLayoutEffect`,
 * during the commit, and always calls the latest `onEscape` without re-attaching.
 *
 * Audit record (#be89aezf, #gei2eg6t): `ConflictCompareDialog` and `ImageViewer` keep their
 * `useEffect` listeners on purpose. They only open from a click or a keydown, which are discrete
 * events, so React runs their effects before the browser paints them.
 */
import { useLayoutEffect, useRef } from "react";

export interface UseEscapeOptions {
  /** Listen only while true (e.g. `!busy`); default true. */
  enabled?: boolean;
  /** Where to listen; default `document`. */
  target?: "document" | "window";
  /** Capture phase; default false. */
  capture?: boolean;
  /** Call `preventDefault()` on the Escape; default true. */
  preventDefault?: boolean;
  /** Call `stopPropagation()` on the Escape; default false. */
  stopPropagation?: boolean;
}

export function useEscape(onEscape: () => void, options: UseEscapeOptions = {}): void {
  const { enabled = true, target = "document", capture = false, preventDefault = true, stopPropagation = false } = options;
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useLayoutEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (preventDefault) event.preventDefault();
      if (stopPropagation) event.stopPropagation();
      latest.current();
    };
    const on: Document | Window = target === "window" ? window : document;
    on.addEventListener("keydown", onKeyDown as EventListener, capture);
    return () => on.removeEventListener("keydown", onKeyDown as EventListener, capture);
  }, [enabled, target, capture, preventDefault, stopPropagation]);
}
