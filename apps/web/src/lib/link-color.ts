/**
 * The "Link colour" setting (#dssv5666): the colour of every link that has no
 * colour of its own. The default is the theme's accent; the other choices are
 * the text-colour palette (`COLOR_NAMES`). Stored per device under a `gumply:*`
 * key like the other appearance settings, and applied through `--link-color`,
 * so the palette variables follow light and dark themes.
 */
import { COLOR_NAMES, type ColorName } from "../editor/color.js";
import { browserStorage, type ThemeStorage } from "./theme.js";

/** null: the accent (no choice made). */
export type LinkColor = ColorName | null;

const LINK_COLOR_KEY = "gumply:link-color";

function read(storage: ThemeStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(storage: ThemeStorage | null, key: string, value: string | null): void {
  try {
    if (!storage) return;
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    // Private mode / blocked storage: the choice still applies for this session.
  }
}

export function loadLinkColor(storage: ThemeStorage | null = browserStorage()): LinkColor {
  const value = read(storage, LINK_COLOR_KEY);
  return value && (COLOR_NAMES as readonly string[]).includes(value) ? (value as ColorName) : null;
}

export function saveLinkColor(color: LinkColor, storage: ThemeStorage | null = browserStorage()): void {
  write(storage, LINK_COLOR_KEY, color);
}

/** Write the choice onto the document root; CSS turns it into `--link-color`. */
export function applyLinkColor(
  color: LinkColor = loadLinkColor(),
  root: { dataset: DOMStringMap } = document.documentElement,
): void {
  if (color) root.dataset.linkColor = color;
  else delete root.dataset.linkColor;
}

/** Save and apply a link colour (Settings). */
export function chooseLinkColor(color: LinkColor): void {
  saveLinkColor(color);
  applyLinkColor(color);
}
