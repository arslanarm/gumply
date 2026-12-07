/**
 * Sync spike, phase 0, step 1: byte identity on one page.
 *
 * The real editor pipeline (same extensions as apps/web/src/components/Editor.tsx)
 * is instantiated headlessly under jsdom. A page is turned into a Yjs document,
 * edited concurrently on two replicas, synced, and serialized on each replica
 * with the same Markdown serializer the app saves with.
 *
 * This is spike evidence, not production code. See report/sync-spike.
 */
import { JSDOM } from "jsdom";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { describe, expect, it, beforeAll } from "vitest";

import { PlainSplitBold, PlainSplitItalic, PlainSplitStrike } from "../src/editor/plain-new-line.js";
import { InnermostCode } from "../src/editor/highlight.js";
import { NotionCodeBlock } from "../src/editor/code-block.js";
import { MarkdownBulletList, MarkdownTaskList, setListStyle } from "../src/editor/raw-markdown/list-style.js";
import {
  GumplyTable,
  GumplyTableCell,
  GumplyTableHeader,
  GumplyTableRow,
  registerTableSources,
  stampTableSources,
} from "../src/editor/table/table.js";
import {
  MarkdownHeading,
  MarkdownHorizontalRule,
  MarkdownMarkup,
  MarkdownOrderedList,
} from "../src/editor/raw-markdown/markup.js";
import { MarkdownListSource } from "../src/editor/raw-markdown/list-source.js";
import { MarkdownBlockJoins, MarkdownBlockquote } from "../src/editor/raw-markdown/block-joins.js";
import { EmptyLineParagraph } from "../src/editor/empty-lines.js";
import { BreakAwareEnter, MarkdownHardBreak, MarkdownText } from "../src/editor/raw-markdown/text.js";
import { RawBlock, RawInline } from "../src/editor/raw-markdown/nodes.js";
import { Callout, CalloutTitle } from "../src/editor/callout/callout.js";
import { Column, Columns } from "../src/editor/columns/columns.js";
import { Carousel, Gallery } from "../src/editor/image-blocks/nodes.js";
import { MarkdownLink } from "../src/editor/link.js";
import { AccessibleTaskItem } from "../src/editor/task-item.js";
import { ImageBlock, FileAttachment } from "../src/editor/attachments/nodes.js";
import { InlineImage } from "../src/editor/attachments/inline-image.js";
import { BoardEmbed } from "../src/editor/board-embed/node.js";
import { BaseEmbed } from "../src/editor/base-embed/node.js";
import { PageEmbed } from "../src/editor/page-embed/node.js";
import { BlockIdChips } from "../src/editor/page-embed/block-ids.js";
import { TagChips } from "../src/editor/tag-chip.js";
import { SearchReveal } from "../src/editor/search-reveal.js";
import { Highlight } from "../src/editor/highlight.js";
import { Spoiler } from "../src/editor/spoiler.js";
import { ColorMarks } from "../src/editor/color.js";
import { WikiLink } from "../src/editor/wikilink/node.js";
import { MarkdownTaskListFix, TaskListTight } from "../src/editor/markdown-task-list-fix.js";
import { MarkdownBlockSource, nodeFingerprint, registerBlockSources, stampBlockSources } from "../src/editor/raw-markdown/block-source.js";
import { lastParsedTableSources } from "../src/editor/raw-markdown/markdown-plugin.js";
import { normalizeEditorMarkdown } from "../src/lib/markdown.js";
import { restoreSliceEscapes } from "../src/editor/raw-markdown/block-source.js";

beforeAll(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  const g = globalThis as unknown as Record<string, unknown>;
  const define = (key: string, value: unknown) =>
    Object.defineProperty(g, key, { value, writable: true, configurable: true });
  define("window", dom.window);
  define("document", dom.window.document);
  define("navigator", dom.window.navigator);
  define("DOMParser", dom.window.DOMParser);
  define("MutationObserver", dom.window.MutationObserver);
  define("getSelection", dom.window.getSelection.bind(dom.window));
  define("HTMLElement", dom.window.HTMLElement);
  define("Node", dom.window.Node);
  define("Element", dom.window.Element);
  define("NodeFilter", dom.window.NodeFilter);
  define("DocumentFragment", dom.window.DocumentFragment);
  define("XMLSerializer", dom.window.XMLSerializer);
  define("Range", dom.window.Range);
});

function extensions() {
  return [
    StarterKit.configure({
      heading: false,
      orderedList: false,
      horizontalRule: false,
      paragraph: false,
      text: false,
      hardBreak: false,
      bulletList: false,
      codeBlock: false,
      blockquote: false,
      code: false,
      bold: false,
      italic: false,
      strike: false,
    }),
    PlainSplitBold,
    PlainSplitItalic,
    PlainSplitStrike,
    InnermostCode,
    NotionCodeBlock,
    MarkdownBulletList,
    GumplyTable,
    GumplyTableRow,
    GumplyTableHeader,
    GumplyTableCell,
    MarkdownHeading.configure({ levels: [1, 2, 3, 4, 5, 6] }),
    MarkdownOrderedList,
    MarkdownHorizontalRule,
    MarkdownMarkup,
    MarkdownListSource,
    MarkdownBlockJoins,
    MarkdownBlockSource,
    MarkdownBlockquote,
    EmptyLineParagraph,
    MarkdownText,
    MarkdownHardBreak,
    BreakAwareEnter,
    RawBlock,
    RawInline,
    Callout,
    CalloutTitle,
    Columns,
    Column,
    Gallery,
    Carousel,
    MarkdownLink,
    MarkdownTaskList,
    AccessibleTaskItem.configure({ nested: true }),
    ImageBlock,
    BoardEmbed,
    BaseEmbed,
    PageEmbed,
    TagChips,
    BlockIdChips,
    SearchReveal,
    Highlight,
    Spoiler,
    ...ColorMarks,
    InlineImage,
    FileAttachment,
    Markdown.configure({
      html: false,
      linkify: true,
      breaks: false,
      transformPastedText: true,
      tightLists: true,
    }),
    WikiLink,
    MarkdownTaskListFix,
    TaskListTight,
  ];
}

function makeEditor(content: string): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: extensions(),
    content,
  });
  setListStyle(editor, content);
  registerTableSources(editor.state.doc, lastParsedTableSources());
  registerBlockSources(editor.state.doc);
  const carry = editor.state.tr;
  const blocks = stampBlockSources(carry);
  const tables = stampTableSources(carry);
  if (blocks || tables) editor.view.dispatch(carry);
  return editor;
}

/** Serialize exactly as components/Editor.tsx readMarkdown() does. */
function readMarkdown(editor: Editor, doc = editor.state.doc): string {
  const storage = editor.storage as unknown as {
    markdown?: { serializer?: { serialize(d: unknown): string } };
  };
  const serializer = storage.markdown?.serializer;
  if (!serializer) throw new Error("no markdown serializer");
  return restoreSliceEscapes(normalizeEditorMarkdown(serializer.serialize(doc)));
}

/** A page exercising constructs whose bytes D37 protects. */
const FIXTURE = [
  "---",
  "status: draft",
  "tags: [a, b]",
  "---",
  "# Closed one #",
  "",
  "####   Extra spaces",
  "",
  "Some __bold__ and _italic_ and `code|pipe`.",
  "",
  "X __bold__ block.",
  "",
  "Y _italic_ block.",
  "",
  "> quote line",
  "lazy continuation",
  "",
  "> [!note] Callout title",
  "> body line",
  "",
  "- [ ] todo item",
  "- [x] done item",
  "",
  "1. one",
  "10. ten",
  "",
  "| Name | Score |",
  "|------|------:|",
  "| Ann  |    10 |",
  "",
  "Text with $x^2 + y_1$ and a [link](https://example.com).",
  "",
  "$$",
  "\\int_0^1 f(x)\\,dx",
  "$$",
  "",
  "Target paragraph.",
].join("\n");

describe("sync spike step 1: byte identity on one page", () => {
  it("the harness is byte-exact for an untouched load", () => {
    const editor = makeEditor(FIXTURE);
    expect(readMarkdown(editor)).toBe(FIXTURE);
  });

  it("an edit elsewhere keeps untouched blocks byte-exact (baseline)", () => {
    const editor = makeEditor(FIXTURE);
    const doc = editor.state.doc;
    let targetPos = -1;
    doc.descendants((node, pos) => {
      if (node.isText && node.text === "Target paragraph.") targetPos = pos;
      return true;
    });
    expect(targetPos).toBeGreaterThan(0);
    editor.view.dispatch(editor.state.tr.insertText(" X", targetPos + "Target paragraph.".length));
    expect(readMarkdown(editor)).toBe(FIXTURE.replace("Target paragraph.", "Target paragraph. X"));
  });

  it("two replicas serialize the same bytes after concurrent edits", () => {
    const { bytesA, bytesB } = concurrentEdit();
    expect(bytesA).toBe(bytesB);
    expect(bytesA).toContain("Target paragraph.");
    expect(bytesA).toContain(" A");
    expect(bytesA).toContain(" B");
  });

  it("untouched blocks keep their exact source through the Y round-trip (D37)", () => {
    const { bytesA } = concurrentEdit();
    expect(bytesA).toContain("Some __bold__ and _italic_ and `code|pipe`.");
    expect(bytesA).toContain("####   Extra spaces");
    expect(bytesA).toContain("> quote line\nlazy continuation");
    expect(bytesA).toContain("| Ann  |    10 |");
  });

  it("A edits X while B edits Y: both are canonical, every other block keeps its source", () => {
    const { bytesA, bytesB } = twoEditedBlocks();
    for (const bytes of [bytesA, bytesB]) {
      expect(bytes).toBe(bytesA);
      // X and Y were edited: their stale sources must not be written.
      expect(bytes).not.toContain("X __bold__ block.");
      expect(bytes).not.toContain("Y _italic_ block.");
      expect(bytes).toContain("X **bold** block. A");
      expect(bytes).toContain("Y *italic* block. B");
      // Everything else keeps its bytes.
      expect(bytes).toContain("Some __bold__ and _italic_ and `code|pipe`.");
      expect(bytes).toContain("####   Extra spaces");
      expect(bytes).toContain("| Ann  |    10 |");
    }
  });

  it("both edit X: the stale source is never written, both texts survive", () => {
    const { bytesA, bytesB } = bothEditSameBlock();
    expect(bytesA).toBe(bytesB);
    expect(bytesA).not.toContain("X __bold__ block.");
    expect(bytesA).toContain("X **bold** block.");
    expect(bytesA).toContain(" A");
    expect(bytesA).toContain(" B");
    expect(bytesA).toContain("Y _italic_ block.");
    expect(bytesA).toContain("| Ann  |    10 |");
  });
});

type PeerEdit = [peer: "A" | "B", markerText: string, text: string];

/** Two devices from one base; apply the edits, exchange full state, serialize each. */
function runScenario(edits: PeerEdit[]): { bytesA: string; bytesB: string } {
  const editor = makeEditor(FIXTURE);
  const baseY = prosemirrorToYDoc(editor.state.doc, "prosemirror");
  const peers = { A: new Y.Doc(), B: new Y.Doc() };
  for (const peer of [peers.A, peers.B]) Y.applyUpdate(peer, Y.encodeStateAsUpdate(baseY));

  for (const [who, markerText, text] of edits) {
    const fragment = peers[who].getXmlFragment("prosemirror");
    const paragraph = fragment.get(paragraphIndex(fragment, markerText)) as Y.XmlElement;
    const xmlText = paragraph.get(paragraph.length - 1) as Y.XmlText;
    xmlText.insert(xmlText.length, text);
  }

  Y.applyUpdate(peers.A, Y.encodeStateAsUpdate(peers.B));
  Y.applyUpdate(peers.B, Y.encodeStateAsUpdate(peers.A));

  const schema = editor.schema;
  const docA = schema.nodeFromJSON(yDocToProsemirrorJSON(peers.A, "prosemirror"));
  const docB = schema.nodeFromJSON(yDocToProsemirrorJSON(peers.B, "prosemirror"));
  return { bytesA: readMarkdown(editor, docA), bytesB: readMarkdown(editor, docB) };
}

function concurrentEdit() {
  return runScenario([
    ["A", "Target paragraph.", " A"],
    ["B", "Target paragraph.", " B"],
  ]);
}

/** A edits X, B edits Y (different blocks). */
function twoEditedBlocks() {
  return runScenario([
    ["A", "X bold block.", " A"],
    ["B", "Y italic block.", " B"],
  ]);
}

/** Both devices edit the same block X. */
function bothEditSameBlock() {
  return runScenario([
    ["A", "X bold block.", " A"],
    ["B", "X bold block.", " B"],
  ]);
}

function yPlainText(node: Y.XmlElement | Y.XmlText | undefined): string {
  if (!node) return "";
  return node.toString().replace(/<[^>]+>/g, "");
}

function paragraphIndex(fragment: Y.XmlFragment, text: string): number {
  for (let i = 0; i < fragment.length; i += 1) {
    const child = fragment.get(i);
    if (child instanceof Y.XmlElement && yPlainText(child).includes(text)) return i;
  }
  throw new Error(`no paragraph with ${text}`);
}

