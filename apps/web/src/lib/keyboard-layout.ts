/**
 * Keyboard-layout fallback for Ctrl+K (#ekrg6ns6): a query typed with the
 * wrong layout ("ыщгз" for "soup") is mapped through the physical keys and
 * searched again. Only used when the query as typed finds nothing.
 */

/**
 * US QWERTY key → the character the same key makes on the standard ЙЦУКЕН
 * layout, both the unshifted and the Shift layer (e.g. `?` → `,`, `#` → `№`).
 */
const LATIN_TO_RUSSIAN: Readonly<Record<string, string>> = {
  "`": "ё",
  "~": "Ё",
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
  "{": "Х",
  "}": "Ъ",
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
  ":": "Ж",
  '"': "Э",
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
  "<": "Б",
  ">": "Ю",
  "?": ",",
  Q: "Й",
  W: "Ц",
  E: "У",
  R: "К",
  T: "Е",
  Y: "Н",
  U: "Г",
  I: "Ш",
  O: "Щ",
  P: "З",
  A: "Ф",
  S: "Ы",
  D: "В",
  F: "А",
  G: "П",
  H: "Р",
  J: "О",
  K: "Л",
  L: "Д",
  Z: "Я",
  X: "Ч",
  C: "С",
  V: "М",
  B: "И",
  N: "Т",
  M: "Ь",
  "#": "№",
};

const RUSSIAN_TO_LATIN: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(LATIN_TO_RUSSIAN).map(([latin, russian]) => [russian, latin]),
);

/** Any Cyrillic letter means the query was typed with the Russian layout active. */
const HAS_CYRILLIC = /\p{Script=Cyrillic}/u;

/**
 * Map a query through the other layout's keys, choosing the direction for the
 * whole query: Cyrillic → ru-to-en, anything else → en-to-ru. That keeps `.`
 * and `,` unambiguous: "кусшзуы.ыщгз" → "recipes/soup", not "recipesюsoup".
 */
export function mapKeyboardLayout(value: string): string {
  const table = HAS_CYRILLIC.test(value) ? RUSSIAN_TO_LATIN : LATIN_TO_RUSSIAN;
  let mapped = "";
  for (const char of value) mapped += table[char] ?? char;
  return mapped;
}

/**
 * The other-layout version to try when `query` found nothing, or null. A
 * query with results never gets a second guess; `#tag`, `№…` and `>` commands
 * are never remapped; and very short words are left alone, since common
 * two-letter Russian words map to common English fragments.
 */
export function alternateLayoutQuery(query: string, hasResults: boolean): string | null {
  if (hasResults) return null;
  const trimmed = query.trim();
  if (trimmed.length < 3) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("№") || trimmed.startsWith(">")) return null;
  const mapped = mapKeyboardLayout(trimmed);
  return mapped === trimmed ? null : mapped;
}
