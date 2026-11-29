/**
 * Diacritic folding for search (Ctrl+K, #zme2huzj items 2 and 4).
 *
 * NFD + strip combining marks, so "cafe" finds "Café" and "unicode" finds
 * "Ünïcödé". The Cyrillic breve is kept (and the string recomposed), so "й"
 * stays "й" and never folds into "и"; "ё" does fold to "е" (a plus).
 *
 * Trade-off: keeping U+0306 keeps Romanian "ă" and Turkish "ğ" from folding
 * to "a"/"g" too. That is accepted: making й ≠ и is the hard requirement.
 */

/** Combining breve (U+0306): kept so й/ў stay distinct from и/у. */
const KEEP_MARK = "\u0306";

/** Lowercase and fold diacritics on both sides of a search. */
export function foldAccents(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, (mark) => (mark === KEEP_MARK ? mark : ""))
    .normalize("NFC")
    .toLowerCase();
}

export interface FoldedRange {
  /** Start in the original string. */
  start: number;
  /** End in the original string (exclusive). */
  end: number;
}

/** One original grapheme cluster per folded unit, keeping the source range. */
function foldClusters(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];

  let index = 0;
  while (index < text.length) {
    const first = text.codePointAt(index)!;
    let end = index + (first > 0xffff ? 2 : 1);
    // A base character plus every combining mark that follows it is one cluster.
    while (end < text.length) {
      const next = text.codePointAt(end)!;
      const char = String.fromCodePoint(next);
      if (!/\p{M}/u.test(char)) break;
      end += char.length;
    }
    const part = foldAccents(text.slice(index, end));
    for (let offset = 0; offset < part.length; offset += 1) {
      starts.push(index);
      ends.push(end);
    }
    folded += part;
    index = end;
  }

  return { folded, starts, ends };
}

/**
 * Every occurrence of `query` in `text`, accent-insensitively, as ranges in
 * the original text. Overlaps are skipped.
 */
export function findFoldedRanges(text: string, query: string): FoldedRange[] {
  const needle = foldAccents(query);
  if (needle.length === 0 || text.length === 0) return [];

  const { folded, starts, ends } = foldClusters(text);
  const ranges: FoldedRange[] = [];
  let from = 0;
  while (from + needle.length <= folded.length) {
    const at = folded.indexOf(needle, from);
    if (at < 0) break;
    ranges.push({ start: starts[at]!, end: ends[at + needle.length - 1]! });
    from = at + needle.length;
  }
  return ranges;
}

/** The first occurrence of `query` in `text`, accent-insensitively. */
export function findFolded(text: string, query: string): FoldedRange | null {
  return findFoldedRanges(text, query)[0] ?? null;
}

/** Separators that start a new word in a folder segment or tag. */
const WORD_SEPARATORS = /[\s/_.-]/;

/**
 * Whether `value` has `needle` at the start of a word: the whole string, or
 * after a separator. Used for folder segments and tags, so "recipe" finds
 * "Recipes/" and "food/recipe", but "ipe" and "es/so" match nothing.
 */
export function startsAtWord(value: string, needle: string): boolean {
  if (needle.length === 0) return false;
  const folded = foldAccents(value);
  let at = folded.indexOf(needle);
  while (at !== -1) {
    if (at === 0 || WORD_SEPARATORS.test(folded.charAt(at - 1))) return true;
    at = folded.indexOf(needle, at + 1);
  }
  return false;
}
