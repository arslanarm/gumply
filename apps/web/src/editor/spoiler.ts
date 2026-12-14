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
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { t } from "../i18n/index.js";
import { changedBlocks } from "./changed-blocks.js";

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
  // The editor parses markdown-it's HTML, and `parseHTML` matches `span.md-spoiler`;
  // without the class the mark is dropped on load and an edit loses the `||` (#4vfadeem).
  open.attrSet("class", "md-spoiler");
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

const INSTALLED = Symbol.for("gumply.spoiler");

/** markdown-it: `||text||` → `<span class="md-spoiler">text</span>`. Idempotent: setup runs per parse. */
export function spoilerMarkdownPlugin(md: any): void {
  if (md[INSTALLED]) return;
  md[INSTALLED] = true;
  reservePipes(md);
  md.inline.ruler.before("link", "spoiler", tokenize);
  md.inline.ruler2.before("emphasis", "spoiler", postProcess);
}

/* The reveal state: the spoiler ranges in the doc, and the ones the user opened this session. */
interface RevealState {
  ranges: Array<[number, number]>;
  revealed: Array<[number, number]>;
}

const revealKey = new PluginKey<RevealState>("spoilerReveal");

/** Every inline range carrying the spoiler mark, in `from..to` (the whole doc by default). */
function spoilerRanges(doc: PMNode, from = 0, to = doc.content.size): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.marks.some((mark) => mark.type.name === "spoiler")) return;
    const last = ranges[ranges.length - 1];
    // One range per mark: adjacent text nodes (a spoiler holding `**bold**`) reveal together.
    if (last && last[1] === pos) last[1] = pos + node.nodeSize;
    else ranges.push([pos, pos + node.nodeSize]);
  });
  return ranges;
}

/**
 * #eps9wgvi: the ranges after an edit, rescanning only the top-level blocks it changed (found by
 * comparing the documents, so a remote edit's whole-document step doesn't rescan everything).
 * A spoiler never crosses a block, so the ones before stay and the ones after shift.
 */
function rangesAfter(previous: Array<[number, number]>, oldDoc: PMNode, newDoc: PMNode): Array<[number, number]> {
  const change = changedBlocks(oldDoc, newDoc);
  if (!change) return previous;
  const shift = change.toNew - change.toOld;
  const before = previous.filter(([, to]) => to <= change.from);
  const after = previous.filter(([from]) => from >= change.toOld).map(([from, to]) => [from + shift, to + shift] as [number, number]);
  return [...before, ...spoilerRanges(newDoc, change.from, change.toNew), ...after];
}

function spoilerRangeAt(state: { doc: PMNode }, pos: number): [number, number] | null {
  const mark = state.doc.resolve(pos).marks().find((candidate) => candidate.type.name === "spoiler");
  if (!mark) return null;
  const ranges = spoilerRanges(state.doc);
  return ranges.find(([from, to]) => from <= pos && pos <= to) ?? null;
}

/**
 * Reveal a spoiler by clicking it, or while the caret is inside it. The state is per session and
 * never written to the file; the DOM gets `is-revealed` + `aria-expanded` so CSS and screen
 * readers agree. Reload or reopening the page hides it again.
 */
function spoilerRevealPlugin(): Plugin<RevealState> {
  return new Plugin<RevealState>({
    key: revealKey,
    state: {
      init: (_config, state) => ({ ranges: spoilerRanges(state.doc), revealed: [] }),
      apply: (tr, value, old, next) => {
        const ranges = tr.docChanged ? rangesAfter(value.ranges, old.doc, next.doc) : value.ranges;
        const revealed = value.revealed
          .map(([from, to]) => [tr.mapping.map(from, 1), tr.mapping.map(to, -1)] as [number, number])
          .filter(([from, to]) => to > from);
        const toggle = tr.getMeta(revealKey) as [number, number] | undefined;
        if (!toggle) return { ranges, revealed: revealed.filter(([from, to]) => ranges.some(([a, b]) => a < to && b > from)) };
        const [from, to] = toggle;
        const at = revealed.findIndex(([a, b]) => a < to && b > from);
        if (at >= 0) revealed.splice(at, 1);
        else revealed.push([from, to]);
        return { ranges, revealed };
      },
    },
    props: {
      decorations(state) {
        const value = revealKey.getState(state);
        if (!value) return null;
        const { from: start, to: end } = state.selection;
        const decorations = value.ranges.flatMap(([from, to]) => {
          const revealed =
            (end > from && start < to) || value.revealed.some(([a, b]) => from < b && to > a);
          // The decoration wraps the text inside the mark's span. Revealed: words are read normally.
          if (revealed) return [Decoration.inline(from, to, { class: "is-revealed" })];
          // Hidden: the words are not exposed, and ONE visually hidden label before the spoiler
          // announces it; there is no focusable/button role (the reveal is by click or caret).
          const label = document.createElement("span");
          label.className = "md-spoiler-label";
          label.textContent = t("format.spoilerHiddenShort");
          return [
            Decoration.widget(from, () => label, { side: -1, key: `spoiler-label-${from}` }),
            Decoration.inline(from, to, { "aria-hidden": "true" }),
          ];
        });
        return DecorationSet.create(state.doc, decorations);
      },
      handleClick(view, pos) {
        const range = spoilerRangeAt(view.state, pos);
        if (!range) return false;
        view.dispatch(view.state.tr.setMeta(revealKey, range));
        return true;
      },
    },
  });
}

export const Spoiler = Mark.create({
  name: "spoiler",
  // Enter (and Shift+Enter) starts the new line plain, as with highlight.
  keepOnSplit: false,
  // #tzw8mjnd: typing at the end of a spoiler starts plain text, like a link.
  inclusive: false,

  parseHTML() {
    return [{ tag: "span.md-spoiler" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { class: "md-spoiler" }), 0];
  },

  addProseMirrorPlugins() {
    return [spoilerRevealPlugin()];
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Alt-s": () => this.editor.commands.toggleMark(this.name),
    };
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
