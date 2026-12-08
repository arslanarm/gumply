/**
 * Website pages (format v1.7, D51, spec/web-embeds §1.2/§3.5): a normal page
 * whose `gumply-web:` key is one https URL on a public host.
 */
import { webPageUrl } from "@gumply/core";
import { useEffect, useState } from "react";

const KEY = "gumply:web-page-mode:";
const EVENT = "gumply:web-page-mode";

export type WebPageMode = "website" | "notes";

interface PageLike {
  properties?: ReadonlyArray<{ key: string; value: unknown }>;
}

/** The page's website address, or null for an ordinary page. */
export function webPageAddress(page: PageLike | null | undefined): URL | null {
  const property = page?.properties?.find((item) => item.key === "gumply-web");
  return property ? webPageUrl({ "gumply-web": property.value }) : null;
}

export function webPageMode(pageId: string): WebPageMode {
  try {
    return localStorage.getItem(KEY + pageId) === "notes" ? "notes" : "website";
  } catch {
    return "website";
  }
}

export function setWebPageMode(pageId: string, mode: WebPageMode): void {
  try {
    localStorage.setItem(KEY + pageId, mode);
  } catch {
    // Storage unavailable: only this render changes.
  }
  window.dispatchEvent(new Event(EVENT));
}

/**
 * The per-page Website | Notes switch (UI state, never in the vault).
 * Accepted: the key is the page id, so a rename/move starts again at Website.
 */
/** Carry the switch across a rename/move (the id changes with the title). */
export function moveWebPageMode(fromId: string, toId: string): void {
  if (fromId === toId) return;
  try {
    const value = localStorage.getItem(KEY + fromId);
    if (value !== null) {
      localStorage.setItem(KEY + toId, value);
      localStorage.removeItem(KEY + fromId);
    }
  } catch {
    // Storage unavailable: nothing to carry.
  }
  window.dispatchEvent(new Event(EVENT));
}

export function useWebPageMode(pageId: string): [WebPageMode, (mode: WebPageMode) => void] {
  const [mode, setMode] = useState<WebPageMode>(() => webPageMode(pageId));
  useEffect(() => {
    setMode(webPageMode(pageId));
    const update = () => setMode(webPageMode(pageId));
    window.addEventListener(EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, [pageId]);
  return [mode, (next) => setWebPageMode(pageId, next)];
}
