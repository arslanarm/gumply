/**
 * Page cover and page background (v0.7 F, #385sexd6), read from frontmatter.
 *
 * - `cover:`: `"[[vault/path.png]]"` (or a bare `[[name.png]]`), an
 *   `https://` URL (read only; Gumply saves pasted URLs to the vault first),
 *   `color:<name>`, `gradient:<name>`, or `none` (a Banners cover hidden in
 *   Gumply).
 * - `cover-position:` the vertical focus, 0–100 (default 50).
 * - `background:` a palette name.
 *
 * Notes made with the Obsidian Banners plugin are read too (verified against
 * its source by @opus-hunter): `banner:` when there is no `cover:` (as
 * `[[file]]`, the legacy `![[file]]`, a path or a URL), `banner_y` (0–1,
 * clamped) as the position, and `banner_icon` as the page icon when the page
 * has none. Gumply never writes or deletes `banner*` keys. The plugin's field
 * name is configurable; only its default, `banner`, is read.
 *
 * These keys are written through the property patch (only their own lines
 * change) and are hidden from the properties block.
 */
import type { Property, PropertyValue } from "./properties.js";
import { WIKILINK_INNER, WIKILINK_TARGET } from "./wikilink-syntax.js";

export const PAGE_LOOK_KEYS: readonly string[] = ["cover", "cover-position", "background"];

/** The text/background palette (#h368c8ni) names. */
export const PAGE_COLORS = ["gray", "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"] as const;
export type PageColor = (typeof PAGE_COLORS)[number];

export const PAGE_GRADIENTS = ["sunrise", "ocean", "forest", "dusk", "peach", "slate"] as const;
export type PageGradient = (typeof PAGE_GRADIENTS)[number];

/** The page-background gradient presets (#6vgk9krn): the six cover names plus two more. */
export const PAGE_BACKGROUND_GRADIENTS = ["sunrise", "ocean", "forest", "dusk", "peach", "slate", "aurora", "meadow"] as const;
export type PageBackgroundGradient = (typeof PAGE_BACKGROUND_GRADIENTS)[number];

/**
 * A page background (#6vgk9krn): a palette colour, a preset gradient wash, or
 * a custom 2–3 stop gradient. `stops` are lowercase `#rrggbb`.
 */
export type PageBackground =
  | { kind: "color"; name: PageColor }
  | { kind: "preset"; name: PageBackgroundGradient }
  | { kind: "custom"; angle: number; stops: string[] };

export type PageCover =
  | { kind: "image"; /** The link target as written (a vault path or a bare name). */ link: string }
  | { kind: "url"; url: string }
  | { kind: "color"; name: PageColor }
  | { kind: "gradient"; name: PageGradient };

export interface PageLook {
  cover: PageCover | null;
  /** 0–100. */
  position: number;
  background: PageBackground | null;
  /** Where the cover came from: Gumply's key, or the Banners plugin's. */
  coverSource: "cover" | "banner" | null;
  /** The Banners plugin's `banner_icon` (first character), shown read-only when the page has no icon. */
  bannerIcon: string | null;
}

const isColor = (value: string): value is PageColor => (PAGE_COLORS as readonly string[]).includes(value);
const isGradient = (value: string): value is PageGradient => (PAGE_GRADIENTS as readonly string[]).includes(value);
const isBackgroundGradient = (value: string): value is PageBackgroundGradient =>
  (PAGE_BACKGROUND_GRADIENTS as readonly string[]).includes(value);

const STOP = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A gradient stop as lowercase `#rrggbb` (`#abc` expands), or null. */
function gradientStop(value: string): string | null {
  if (!STOP.test(value)) return null;
  const digits = value.slice(1).toLowerCase();
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
  return `#${full}`;
}

/**
 * Parse `background:`. Accepted: a palette name, `gradient:<preset>`, or
 * `gradient:<angle>,#rrggbb,#rrggbb[,#rrggbb]`. Anything else is ignored, so
 * an unknown value is never reinterpreted or rewritten.
 */
export function parseBackground(raw: PropertyValue | undefined): PageBackground | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (isColor(lower)) return { kind: "color", name: lower };
  if (!lower.startsWith("gradient:")) return null;
  const rest = value.slice("gradient:".length).trim();
  const preset = rest.toLowerCase();
  if (isBackgroundGradient(preset)) return { kind: "preset", name: preset };
  const parts = rest.split(",").map((part) => part.trim());
  if (parts.length < 3 || parts.length > 4) return null;
  if (!/^\d{1,3}$/.test(parts[0]!)) return null;
  const angleNumber = Number(parts[0]);
  // An out-of-range angle is an unknown value, not something to reinterpret (D37, D50).
  if (angleNumber > 360) return null;
  const angle = Math.round(angleNumber);
  const stops: string[] = [];
  for (const part of parts.slice(1)) {
    const stop = gradientStop(part);
    if (!stop) return null;
    stops.push(stop);
  }
  return { kind: "custom", angle, stops };
}

/** The `background:` value Gumply writes for a background. */
export function backgroundValue(background: PageBackground): string {
  if (background.kind === "color") return background.name;
  if (background.kind === "preset") return `gradient:${background.name}`;
  return `gradient:${background.angle},${background.stops.join(",")}`;
}

/** `[[target|alias]]` → `target`; a plain vault path stays as is. */
function linkTarget(value: string): string | null {
  const wiki = new RegExp(String.raw`^!?\[\[(${WIKILINK_TARGET}+)(?:[#|]${WIKILINK_INNER}*)?\]\]$`).exec(value);
  const target = (wiki ? wiki[1]! : value).trim();
  if (target.length === 0 || target.includes("..") || target.startsWith("/")) return null;
  return target;
}

/** Parse one `cover:` / `banner:` value. `none` is returned as `"none"`. */
export function parseCover(raw: PropertyValue | undefined): PageCover | "none" | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  if (value === "none") return "none";
  const lower = value.toLowerCase();
  if (lower.startsWith("color:")) {
    const name = lower.slice(6).trim();
    return isColor(name) ? { kind: "color", name } : null;
  }
  if (lower.startsWith("gradient:")) {
    const name = lower.slice(9).trim();
    return isGradient(name) ? { kind: "gradient", name } : null;
  }
  if (/^https:\/\//i.test(value)) return { kind: "url", url: value };
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null; // other schemes (http:, data:, javascript:…)
  const link = linkTarget(value);
  return link ? { kind: "image", link } : null;
}

function number(raw: PropertyValue | undefined): number | null {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(value) ? value : null;
}

const clamp = (value: number) => Math.min(100, Math.max(0, Math.round(value * 10) / 10));

/** The page's look from its properties (`Page.properties`; key and value are all it reads). */
export function pageLook(properties: readonly Pick<Property, "key" | "value">[] | undefined): PageLook {
  const value = (key: string) => properties?.find((property) => property.key === key)?.value;
  let cover: PageCover | null = null;
  let coverSource: PageLook["coverSource"] = null;
  let position = 50;

  const own = parseCover(value("cover"));
  if (own === "none") {
    coverSource = "cover";
  } else if (own) {
    cover = own;
    coverSource = "cover";
    position = clamp(number(value("cover-position")) ?? 50);
  } else if (value("cover") === undefined) {
    const banner = parseCover(value("banner"));
    if (banner && banner !== "none") {
      cover = banner;
      coverSource = "banner";
      const y = number(value("banner_y"));
      position = y === null ? 50 : clamp(y * 100);
    }
  }

  const background = parseBackground(value("background"));
  const icon = value("banner_icon");
  // An emoji, or the first character (as the plugin shows it).
  const bannerIcon = typeof icon === "string" && icon.trim() ? (Array.from(new Intl.Segmenter().segment(icon.trim()))[0]?.segment ?? null) : null;
  return { cover, position, background, coverSource, bannerIcon };
}

/** The `cover:` value Gumply writes. Images always carry their full vault path. */
export function coverValue(cover: PageCover): string {
  switch (cover.kind) {
    case "image":
      return `[[${cover.link}]]`;
    case "url":
      return cover.url;
    case "color":
      return `color:${cover.name}`;
    case "gradient":
      return `gradient:${cover.name}`;
  }
}
