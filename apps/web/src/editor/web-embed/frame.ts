/** Shared parts of the two web-embed frames (in-page block and website page). */
let counter = 0;

/** A fresh per-window token; set as the iframe `name` before insertion (§2.6). */
export function nextEmbedToken(): string {
  counter += 1;
  return `gumply-embed-${counter}`;
}

/** Gumply's own frame attributes (§2.1); the file's are never copied. */
export const EMBED_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms";
export const EMBED_FRAME_ALLOW = "fullscreen";
export const EMBED_FRAME_REFERRER = "strict-origin";

/** A link a card or the toolbar may open: http(s) only, never javascript: et al. */
export function safeHref(src: string): string | null {
  try {
    const url = new URL(src);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function hostOf(src: string): string {
  try {
    return new URL(src).hostname;
  } catch {
    return src;
  }
}

/** The refusal card's text key for an address (§3.4). */
export function refusalKey(refused: string): "webEmbed.localRefused" | "webEmbed.httpsOnly" | "webEmbed.refused" {
  if (refused === "local") return "webEmbed.localRefused";
  if (refused === "https") return "webEmbed.httpsOnly";
  return "webEmbed.refused";
}
