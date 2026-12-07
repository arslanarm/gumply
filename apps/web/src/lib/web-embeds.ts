/**
 * "Show web pages inside notes" (spec/web-embeds §2.8): a per-device switch,
 * in the UI state (`gumply:*`), never in the vault. On by default.
 */
import { useEffect, useState } from "react";

const KEY = "gumply:webEmbeds";
const EVENT = "gumply:web-embeds";

export function webEmbedsShown(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setWebEmbedsShown(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    // Storage unavailable (private mode): the switch only affects this render.
  }
  window.dispatchEvent(new Event(EVENT));
}

/** Follows the switch in this tab (and another tab's change). */
export function useWebEmbedsShown(): boolean {
  const [shown, setShown] = useState(webEmbedsShown);
  useEffect(() => {
    const update = () => setShown(webEmbedsShown());
    window.addEventListener(EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, []);
  return shown;
}
