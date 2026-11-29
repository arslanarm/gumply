/**
 * Keyboard-layout fallback for Ctrl+K (#ekrg6ns6): a query typed with the
 * wrong layout ("ыщгз" for "soup") is mapped through the physical keys and
 * searched again. Only used when the query as typed finds nothing.
 */

/** US QWERTY key → the character the same key makes on the standard ЙЦУКЕН layout. */
const LATIN_TO_RUSSIAN: Readonly<Record<string, string>> = {
  "`": "ё",
  q: "й",
  w: "ц",
  e: "у",
  r: "к",
  t: "е",
  y: "н",
  u: "г",
  i: "ш",
  o: "щ",
  p: "з",
  "[": "х",
  "]": "ъ",
  a: "ф",
  s: "ы",
  d: "в",
  f: "а",
  g: "п",
  h: "р",
  j: "о",
  k: "л",
  l: "д",
  ";": "ж",
  "'": "э",
  z: "я",
  x: "ч",
  c: "с",
  v: "м",
  b: "и",
  n: "т",
  m: "ь",
  ",": "б",
  ".": "ю",
  "/": ".",
};

const RUSSIAN_TO_LATIN: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(LATIN_TO_RUSSIAN).map(([latin, russian]) => [russian, latin]),
);

/**
 * Map a query through the other layout's keys, both directions: "ыщгз" →
 * "soup" and "ghbdtn" → "привет". Case, spaces, digits and unknown characters
 * are kept.
 */
export function mapKeyboardLayout(value: string): string {
  let mapped = "";
  for (const char of value) {
    const lower = char.toLowerCase();
    const other = LATIN_TO_RUSSIAN[lower] ?? RUSSIAN_TO_LATIN[lower];
    if (other === undefined) {
      mapped += char;
      continue;
    }
    mapped += char === lower ? other : other.toUpperCase();
  }
  return mapped;
}

/**
 * The other-layout version to try when `query` found nothing, or null.
 * `#tag` and `>` commands are never remapped, and a query with results never
 * gets a second guess (#ekrg6ns6).
 */
export function alternateLayoutQuery(query: string, hasResults: boolean): string | null {
  if (hasResults) return null;
  const trimmed = query.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(">")) return null;
  const mapped = mapKeyboardLayout(trimmed);
  return mapped === trimmed ? null : mapped;
}
