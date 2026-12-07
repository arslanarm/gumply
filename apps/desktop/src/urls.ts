/**
 * Navigation policy for the desktop window (D26). Pure, unit-tested.
 *
 * - The window only ever shows the app's own origin (the in-process server).
 * - `http:`, `https:` and `mailto:` links leave the app: they open in the
 *   system browser / mail client.
 * - A vault file the app links to (`/api/files/<path>`, e.g. a PDF card) opens
 *   in the system's default app for that file.
 * - "Show in file manager" for a trash entry (`/api/trash/<id>/reveal`,
 *   #ppag3ugh) only ever reveals the trashed file, never opens it.
 * - Everything else (`file:`, `javascript:`, `data:`, custom schemes) is
 *   ignored.
 */
import { webEmbedUrl } from "@gumply/core";

export type NavigationAction =
  | { kind: "app" }
  | { kind: "external"; url: string }
  | { kind: "vault-file"; path: string }
  | { kind: "trash-reveal"; trashId: string }
  | { kind: "ignore" };

export function classifyNavigation(target: string, appOrigin: string): NavigationAction {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { kind: "ignore" };
  }
  if (url.origin === appOrigin) {
    if (url.pathname.startsWith("/api/files/")) {
      let path: string;
      try {
        path = decodeURIComponent(url.pathname.slice("/api/files/".length));
      } catch {
        return { kind: "ignore" };
      }
      // Never outside the vault: no absolute paths, no `..`, no dot folders.
      const parts = path.split("/");
      if (!path || path.startsWith("/") || parts.some((part) => part === "" || part === ".." || part.startsWith("."))) {
        return { kind: "ignore" };
      }
      return { kind: "vault-file", path };
    }
    const reveal = /^\/api\/trash\/([A-Za-z0-9-]+)\/reveal$/.exec(url.pathname);
    if (reveal) return { kind: "trash-reveal", trashId: reveal[1]! };
    if (url.pathname.startsWith("/api/trash/") && url.pathname.endsWith("/reveal")) return { kind: "ignore" };
    return { kind: "app" };
  }
  if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") {
    return { kind: "external", url: url.toString() };
  }
  return { kind: "ignore" };
}

/**
 * The embed frame itself may navigate only where `webEmbedUrl` allows
 * (spec/web-embeds §2.4.1): `https:` on a public host, no credentials, never
 * the app's origin.
 */
export function embedFrameUrl(target: string, appOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (appOrigin && url.origin === appOrigin) return false;
  return webEmbedUrl(target) instanceof URL;
}

/**
 * A direct child of the app's main frame is an embed frame only when the name
 * we set at creation is `gumply-embed-<n>` (spec/web-embeds §2.4.1). Any other
 * direct child (e.g. the print srcdoc frame) is the app's own frame.
 */
export const EMBED_FRAME_NAME = /^gumply-embed-\d+$/;

/** Whether this frame name is one of our embed tokens. */
export function isEmbedFrameName(name: string): boolean {
  return EMBED_FRAME_NAME.test(name);
}

/**
 * A direct child that is not an embed: the app's own frames (the print
 * preview's srcdoc). They may only be `about:blank`/`about:srcdoc`, never the app or a
 * site.
 */
export function appFrameUrl(target: string, appOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (appOrigin && url.origin === appOrigin) return false;
  return url.protocol === "about:" && (url.href === "about:blank" || url.href === "about:srcdoc");
}

/**
 * A subframe load failure as the page's card kind (spec/web-embeds §2.6):
 * `refused` for XFO/frame-ancestors, `network` for name/connection/certificate
 * failures (and the 30 s timeout, which the page handles), null when ignored.
 * ERR_ABORTED is our own reloads and the user's navigations, so it never flips
 * a card.
 */
export function webEmbedFailureKind(code: number): "refused" | "network" | null {
  if (code === -27 || code === -30) return "refused"; // ERR_BLOCKED_BY_RESPONSE, ERR_BLOCKED_BY_CSP
  if ([-105, -106, -102, -101, -118, -7, -21].includes(code)) return "network"; // name/connection/network
  if (code <= -200 && code >= -219) return "network"; // certificate errors
  return null; // including -3 ERR_ABORTED
}

/**
 * A nested frame (the framed site's own players, editors, captchas) may also
 * use `about:blank`, `about:srcdoc`, `data:`, and a `blob:` whose inner origin
 * passes `webEmbedUrl` (spec/web-embeds §2.4.1). Everything else is refused:
 * the app's origin, loopback/private hosts, `http:`, `file:`, `javascript:`
 * and any custom protocol.
 */
export function nestedFrameUrl(target: string, appOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (appOrigin && url.origin === appOrigin) return false;
  if (url.protocol === "about:") return url.href === "about:blank" || url.href === "about:srcdoc";
  if (url.protocol === "data:") return true;
  if (url.protocol === "blob:") {
    // `URL.origin` of `blob:https://host/id` is the inner origin.
    if (!url.origin || url.origin === "null" || (appOrigin && url.origin === appOrigin)) return false;
    return webEmbedUrl(url.origin) instanceof URL;
  }
  return webEmbedUrl(target) instanceof URL;
}

/**
 * #vhdp68sm (N8): an in-app `window.open` that should become a new Gumply window: the app's own
 * page (`/`, with an optional `#/<page id>` route) on its own origin. Anything else (files, the API,
 * a blob, another site) never opens a window.
 */
export function newWindowUrl(target: string, appOrigin: string): string | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (!appOrigin || url.origin !== appOrigin || url.protocol === "blob:") return null;
  if (url.pathname !== "/" || url.search !== "") return null;
  if (url.hash !== "" && !url.hash.startsWith("#/")) return null;
  return url.toString();
}

/**
 * Vault files open with the system's default app only when they are plain
 * documents (#utq9azsq review). Opening a script or program (`.exe`, `.bat`,
 * `.desktop`, `.AppImage`, `.sh`, `.js`…) would run it, so everything not on
 * this list is only revealed in the file manager, never executed.
 */
export const OPENABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  // Documents and text
  "pdf", "txt", "md", "markdown", "csv", "tsv", "rtf", "epub",
  "doc", "docx", "odt", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "pages", "numbers", "key",
  // Images
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic", "ico",
  // Audio and video
  "mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "mp4", "m4v", "mov", "webm", "mkv", "avi",
  // Archives (opened by an archive manager, not extracted or run)
  "zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz",
]);

export type VaultFileAction = "open" | "reveal";

/** `open` with the default app, or only `reveal` it in the file manager. */
export function vaultFileAction(path: string): VaultFileAction {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "reveal"; // no extension, or a dot file
  return OPENABLE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? "open" : "reveal";
}

/**
 * #vwvxk35x: the editor's context-menu Paste reads the clipboard through
 * `navigator.clipboard`. Allow it only from the app's own main frame — never
 * the `data:` crash page, an embed frame or any other origin.
 */
export function mayReadClipboard(requestingUrl: string | undefined, isMainFrame: boolean, appOrigin: string): boolean {
  if (!isMainFrame || !appOrigin) return false;
  let origin: string;
  try {
    origin = new URL(requestingUrl ?? "").origin;
  } catch {
    return false;
  }
  return origin === appOrigin;
}

/** The user guide on GitHub (#6ka8s7mf): `docs/guide/<en|ru>/README.md`, by the app's language. */
export const USER_GUIDE_BASE = "https://github.com/arslanarm/gumply/blob/main/docs/guide";

export function userGuideUrl(language: string): string {
  const folder = language === "ru" ? "ru" : "en";
  return `${USER_GUIDE_BASE}/${folder}/README.md`;
}
