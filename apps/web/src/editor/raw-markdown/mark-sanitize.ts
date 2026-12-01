/**
 * #tzw8mjnd (P2): never write a lone delimiter for a mark that cannot be a valid pair.
 *
 * tiptap-markdown's `trimInline` collapses a mark covering one character when its delimiters
 * can't flank it, and the collapse takes the character too: bold on the `?` of `word?` was
 * written `word?**`. CommonMark cannot open `**` between a word and punctuation anyway, so the
 * honest result is to drop that mark and keep the text bytes as typed.
 *
 * The sanitized document is a throwaway copy used only for serialization. Nodes are reused when
 * unchanged, so the block-source slices (keyed by node identity) still apply to untouched blocks;
 * only the path to an affected paragraph is rebuilt.
 */
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";

/** Marks whose delimiting rule is flanking-sensitive; a code span's backticks are not. */
const FLANKED_MARKS = new Set(["bold", "italic", "strike", "highlight", "spoiler"]);

/** markdown-it's punctuation class, plus symbols (which includes emoji) and pictographs. */
const NON_WORD = /[\p{P}\p{S}\p{Extended_Pictographic}]/u;

/**
 * markdown-it's own whitespace set (NOT JS `\s`, which also counts U+FEFF; markdown-it treats
 * U+FEFF as word-like). Copied from markdown-it's `isWhiteSpace` at the version the editor uses
 * (tiptap-markdown's nested 14.3.3); recheck it when that dependency is bumped. The set is copied
 * because the package's `exports` block the private `lib/common/utils` path.
 */
const MD_WHITESPACE = new Set<number>();
for (const [from, to] of [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
] as const) {
  for (let code = from; code <= to; code += 1) MD_WHITESPACE.add(code);
}

/**
 * "Word-like" as markdown-it's flanking sees it: anything that is neither its whitespace nor
 * punctuation/symbol. That includes letters, digits, combining marks (\p{M}), format characters
 * (ZWJ, U+FEFF) and other scripts' vowels signs, which a `\p{L}\p{N}` or `\s` test would miss.
 */
const isWordLike = (char: string): boolean => {
  if (char === "") return false;
  const code = char.codePointAt(0)!;
  return !MD_WHITESPACE.has(code) && !NON_WORD.test(char);
};

/** The first/last code point of a string (surrogate pairs stay whole). */
const codepoints = (text: string) => [...text];

/**
 * Marks to drop on each text child: a mark whose run begins right after a word with a
 * punctuation/symbol character cannot be opened by CommonMark (`word?`, `word😀`, `word?!`). The
 * trim also shifts delimiters by UTF-16 code units, which splits an astral character, so any such
 * run drops the mark and keeps the text. Marks at a line start or after a space are valid and stay.
 */
function dropPlan(children: readonly PMNode[]): Map<number, Set<string>> {
  const drops = new Map<number, Set<string>>();
  const drop = (index: number, name: string) => {
    const set = drops.get(index) ?? new Set<string>();
    set.add(name);
    drops.set(index, set);
  };
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    if (!child.isText) continue;
    for (const mark of child.marks) {
      if (!FLANKED_MARKS.has(mark.type.name)) continue;
      let start = index;
      while (start > 0) {
        const previous = children[start - 1]!;
        if (!previous.isText || !previous.marks.some((other) => other.eq(mark))) break;
        start -= 1;
      }
      let end = start;
      while (end < children.length) {
        const current = children[end]!;
        if (!current.isText || !current.marks.some((other) => other.eq(mark))) break;
        end += 1;
      }
      // `end` is exclusive; the last marked child is end-1.
      const previous = start > 0 ? children[start - 1] : null;
      const before = previous?.isText ? codepoints(previous.text!).at(-1) ?? "" : "";
      const next = end < children.length ? children[end] : null;
      const after = next?.isText ? codepoints(next.text!)[0] ?? "" : "";
      const first = codepoints(children[start]!.text ?? "")[0] ?? "";
      const last = codepoints(children[end - 1]!.text ?? "").at(-1) ?? "";
      // The opener can't flank when it starts right after a word with punctuation/symbol;
      // the closer can't flank when it ends on one with a word character right after. Either
      // way markdown-it's trim would shift a delimiter (and split astral characters), so the
      // whole run drops the mark and every character stays as typed.
      const cannotOpen = isWordLike(before) && NON_WORD.test(first);
      const cannotClose = NON_WORD.test(last) && isWordLike(after);
      if (!cannotOpen && !cannotClose) continue;
      for (let index = start; index < end; index += 1) drop(index, mark.type.name);
    }
  }
  return drops;
}

function sanitizeNode(node: PMNode): PMNode {
  if (node.isText) return node;
  const children: PMNode[] = [];
  node.forEach((child) => children.push(child));
  const drops = dropPlan(children);
  let changed = false;
  const cleaned = children.map((child, index) => {
    const dropped = drops.get(index);
    if (!child.isText || !dropped || dropped.size === 0) {
      const next = child.isText ? child : sanitizeNode(child);
      if (next !== child) changed = true;
      return next;
    }
    changed = true;
    return node.type.schema.text(
      child.text ?? "",
      child.marks.filter((mark) => !dropped.has(mark.type.name)),
    );
  });
  if (!changed) return node;
  return node.copy(Fragment.fromArray(cleaned));
}

/** A copy of the document for serialization only, with unpairable punctuation marks dropped. */
export function sanitizeMarksForMarkdown(doc: PMNode): PMNode {
  return sanitizeNode(doc);
}

/**
 * Serialize with the mark fix and the lone-surrogate safety net, then **refuse** if a half pair
 * remains: sanitize → serialize → (if needed) per-paragraph astral pass → refuse. Every caller of
 * readMarkdown is covered by the throw, not just autosave.
 */
export function serializeMarkdownRefusingLoneSurrogate(
  doc: PMNode,
  serialize: (doc: PMNode) => string,
): string {
  let markdown = serialize(sanitizeMarksForMarkdown(doc));
  if (hasLoneSurrogate(markdown)) {
    markdown = serialize(stripFlankedMarksForAstral(sanitizeMarksForMarkdown(doc)));
  }
  refuseLoneSurrogate(markdown);
  return markdown;
}

/**
 * Refuse to write text that still carries half a surrogate pair after the two safety passes.
 * The caller shows the normal save-error notice; the last good file stays on disk.
 */
export function refuseLoneSurrogate(text: string): void {
  if (hasLoneSurrogate(text)) throw new Error("Refusing to save a lone surrogate");
}

/**
 * Whether serialized output has half of a surrogate pair (a destroyed astral character). This and
 * `stripFlankedMarksForAstral` are the only astral checks; both compare code points, never UTF-16
 * units, so a pair is recognised and a lone half is caught.
 */
export function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/**
 * Safety net: drop every flanked mark in blocks holding an astral character, so no delimiter trim
 * can split a surrogate pair. Used only when the serialized output already contains a lone
 * surrogate; if it still does after this pass, the save is refused (never strip the whole page).
 */
export function stripFlankedMarksForAstral(doc: PMNode): PMNode {
  const run = (node: PMNode): { node: PMNode; changed: boolean } => {
    if (node.isText) return { node, changed: false };
    const children: PMNode[] = [];
    let changed = false;
    // Astral checks live here and in hasLoneSurrogate; every comparison is by code point.
    const astral = [...(node.textContent ?? "")].some((char) => char.codePointAt(0)! > 0xffff);
    node.forEach((child) => {
      if (child.isText) {
        if (!astral || !child.marks.some((mark) => FLANKED_MARKS.has(mark.type.name))) {
          children.push(child);
          return;
        }
        changed = true;
        children.push(node.type.schema.text(child.text ?? "", child.marks.filter((mark) => !FLANKED_MARKS.has(mark.type.name))));
        return;
      }
      const next = run(child);
      if (next.changed) changed = true;
      children.push(next.node);
    });
    return { node: changed ? node.copy(Fragment.fromArray(children)) : node, changed };
  };
  return run(doc).node;
}
