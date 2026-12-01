/**
 * Spoilers (format v1.5, D50): `||hidden text||`, an editable inline mark.
 *
 * The form is Discord/Reddit's. It is a **cosmetic hide, not encryption**:
 * the words stay in the plain `.md`, so search, `cat` and any other reader
 * sees them. The rules are exact-form, so ordinary prose is not captured:
 * the opener is not followed by whitespace, the closer is not preceded by it
 * (`a || b` stays text), the pair is on one line, and code, math and an
 * escaped `\||` are left alone. Inside a GFM table cell the table serializer
 * already escapes every bare pipe, so the file gets `\|\|text\|\|` and reads
 * back as the same spoiler (the D40 convention).
 *
 * No nesting in v1: the first closer ends the spoiler; an outer pair that
 * would wrap another spoiler stays literal text.
 */
import { Mark, mergeAttributes } from "@tiptap/core";

/* markdown-it is untyped here (see the wikilink plugin). */
/* eslint-disable @typescript-eslint/no-explicit-any */

const PIPE = 0x7c;

/**
 * markdown-it's `text` rule does not stop at `|` (it is not a terminator), so an inline rule is
 * never reached at a pipe. This is the same rule with `|` added to the terminators (the char loop
 * from markdown-it's own `text`, same cost as the original).
 */
function isTerminatorChar(ch: number): boolean {
  switch (ch) {
    case 0x0a: case 0x21: case 0x23: case 0x24: case 0x25: case 0x26: case 0x2a: case 0x2b:
    case 0x2d: case 0x3a: case 0x3c: case 0x3d: case 0x3e: case 0x40: case 0x5b: case 0x5c:
    case 0x5d: case 0x5e: case 0x5f: case 0x60: case 0x7b: case 0x7d: case 0x7e:
      return true;
    default:
      return false;
  }
}

function textWithPipes(state: any, silent: boolean): boolean {
  let pos = state.pos;
  while (pos < state.posMax) {
    const ch = state.src.charCodeAt(pos);
    if (ch === PIPE) {
      // Only a `||` run can start/end a spoiler; a lone `|` stays in the text run.
      if (state.src.charCodeAt(pos + 1) === PIPE) break;
      pos += 1;
      continue;
    }
    if (isTerminatorChar(ch)) break;
    pos += 1;
  }
  if (pos === state.pos) return false;
  if (!silent) state.pending += state.src.slice(state.pos, pos);
  state.pos = pos;
  return true;
}
textWithPipes.__gumplyPipes = true;

function reservePipes(md: any): void {
  const index = md.inline.ruler.__find__("text");
  const rule = md.inline.ruler.__rules__[index];
  if (!rule || rule.fn.__gumplyPipes) return;
  md.inline.ruler.at("text", textWithPipes as never);
}

function tokenize(state: any, silent: boolean): boolean {
  const start = state.pos;
  if (silent || state.src.charCodeAt(start) !== PIPE) return false;

  const scanned = state.scanDelims(state.pos, true);
  let length = scanned.length;
  if (length < 2) return false;

  // An odd run: the first `|` is plain text (`|||a|||`).
  if (length % 2) {
    const token = state.push("text", "", 0);
    token.content = "|";
    length -= 1;
  }
  for (let i = 0; i < length; i += 2) {
    const token = state.push("text", "", 0);
    token.content = "||";
    state.delimiters.push({
      marker: PIPE,
      length: 0,
      token: state.tokens.length - 1,
      end: -1,
      open: scanned.can_open,
      close: scanned.can_close,
    });
  }
  state.pos += scanned.length;
  return true;
}

function markTokens(open: any, close: any): void {
  open.type = "mark_open";
  open.tag = "span";
  open.nesting = 1;
  open.markup = "||";
  open.content = "";
  open.meta = "spoiler";
  close.type = "mark_close";
  close.tag = "span";
  close.nesting = -1;
  close.markup = "||";
  close.content = "";
  close.meta = "spoiler";
}

function postProcessList(state: any, delimiters: any[]): void {
  const pairs: Array<[any, any]> = [];
  for (const startDelim of delimiters) {
    if (startDelim.marker !== PIPE || startDelim.end === -1) continue;
    const endDelim = delimiters[startDelim.end];
    const open = state.tokens[startDelim.token];
    const close = state.tokens[endDelim.token];
    if (!open || !close) continue;
    // One line only: a soft/hard break inside means the two `||` are separate text.
    let broken = false;
    for (let j = startDelim.token + 1; j < endDelim.token; j += 1) {
      const token = state.tokens[j];
      if (token.type === "softbreak" || token.type === "hardbreak") {
        broken = true;
        break;
      }
    }
    if (!broken) pairs.push([open, close]);
  }
  for (const [open, close] of pairs) markTokens(open, close);
  // No nesting in v1: an outer pair around another spoiler stays literal text.
  for (const [open, close] of pairs) {
    const from = state.tokens.indexOf(open);
    const to = state.tokens.indexOf(close);
    let nested = false;
    for (let j = from + 1; j < to; j += 1) {
      if (state.tokens[j].type === "mark_open" && state.tokens[j].meta === "spoiler") {
        nested = true;
        break;
      }
    }
    if (!nested) continue;
    for (const token of [open, close]) {
      token.type = "text";
      token.tag = "";
      token.nesting = 0;
      token.markup = "";
      token.content = "||";
      delete token.meta;
    }
  }
}

function postProcess(state: any): void {
  postProcessList(state, state.delimiters);
  for (const meta of state.tokens_meta ?? []) {
    if (meta?.delimiters) postProcessList(state, meta.delimiters);
  }
}

/** markdown-it: `||text||` → `<span class="md-spoiler">text</span>`. */
export function spoilerMarkdownPlugin(md: any): void {
  reservePipes(md);
  md.inline.ruler.before("link", "spoiler", tokenize);
  md.inline.ruler2.before("emphasis", "spoiler", postProcess);
}

export const Spoiler = Mark.create({
  name: "spoiler",
  // Enter (and Shift+Enter) starts the new line plain, as with highlight.
  keepOnSplit: false,

  parseHTML() {
    return [{ tag: "span.md-spoiler" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { class: "md-spoiler" }), 0];
  },

  addStorage() {
    return {
      markdown: {
        serialize: { open: "||", close: "||", mixable: true, expelEnclosingWhitespace: true },
        parse: {
          setup(md: any) {
            spoilerMarkdownPlugin(md);
          },
        },
      },
    };
  },
});
