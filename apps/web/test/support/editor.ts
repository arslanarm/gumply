/**
 * L-E1: the real editor pipeline, headless. Shared by the carried-source tests.
 *
 * The real editor pipeline (same extensions as apps/web/src/components/Editor.tsx)
 * is instantiated headlessly under jsdom. A page is turned into a Yjs document,
 * edited concurrently on two replicas, synced, and serialized on each replica
 * with the same Markdown serializer the app saves with.
 *
 * See plan/sync §15.3 L-E1.
 */
import { JSDOM } from "jsdom";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";

import { PlainSplitBold, PlainSplitItalic, PlainSplitStrike } from "../../src/editor/plain-new-line.js";
import { InnermostCode } from "../../src/editor/highlight.js";
import { NotionCodeBlock } from "../../src/editor/code-block.js";
import { MarkdownBulletList, MarkdownTaskList, setListStyle } from "../../src/editor/raw-markdown/list-style.js";
import {
  GumplyTable,
  GumplyTableCell,
  GumplyTableHeader,
  GumplyTableRow,
  registerTableSources,
} from "../../src/editor/table/table.js";
import {
  MarkdownHeading,
  MarkdownHorizontalRule,
  MarkdownMarkup,
  MarkdownOrderedList,
} from "../../src/editor/raw-markdown/markup.js";
import { MarkdownListSource } from "../../src/editor/raw-markdown/list-source.js";
import { MarkdownBlockJoins, MarkdownBlockquote } from "../../src/editor/raw-markdown/block-joins.js";
import { EmptyLineParagraph } from "../../src/editor/empty-lines.js";
import { BreakAwareEnter, MarkdownHardBreak, MarkdownText } from "../../src/editor/raw-markdown/text.js";
import { RawBlock, RawInline } from "../../src/editor/raw-markdown/nodes.js";
import { Callout, CalloutTitle } from "../../src/editor/callout/callout.js";
import { Column, Columns } from "../../src/editor/columns/columns.js";
import { Carousel, Gallery } from "../../src/editor/image-blocks/nodes.js";
import { MarkdownLink } from "../../src/editor/link.js";
import { AccessibleTaskItem } from "../../src/editor/task-item.js";
import { ImageBlock, FileAttachment } from "../../src/editor/attachments/nodes.js";
import { InlineImage } from "../../src/editor/attachments/inline-image.js";
import { BoardEmbed } from "../../src/editor/board-embed/node.js";
import { BaseEmbed } from "../../src/editor/base-embed/node.js";
import { PageEmbed } from "../../src/editor/page-embed/node.js";
import { BlockIdChips } from "../../src/editor/page-embed/block-ids.js";
import { TagChips } from "../../src/editor/tag-chip.js";
import { SearchReveal } from "../../src/editor/search-reveal.js";
import { Highlight } from "../../src/editor/highlight.js";
import { Spoiler } from "../../src/editor/spoiler.js";
import { ColorMarks } from "../../src/editor/color.js";
import { WikiLink } from "../../src/editor/wikilink/node.js";
import { KeepTabInPage, ListTabKeys } from "../../src/editor/list-keys.js";
import { MarkdownTaskListFix, TaskListTight } from "../../src/editor/markdown-task-list-fix.js";
import { MarkdownBlockSource, registerBlockSources } from "../../src/editor/raw-markdown/block-source.js";
import { carrySourcesOnLoad, CarrySourcesBeforeView, MarkdownSourceCarry } from "../../src/editor/raw-markdown/source-carry.js";
import { lastParsedTableSources } from "../../src/editor/raw-markdown/markdown-plugin.js";
import { normalizeEditorMarkdown } from "../../src/lib/markdown.js";
import { restoreSliceEscapes } from "../../src/editor/raw-markdown/block-source.js";

export function setupDom(): void {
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
  // jsdom has no ClipboardEvent; ProseMirror's pasteHTML constructs one.
  class ClipboardEventShim extends dom.window.Event {
    clipboardData: unknown;
    constructor(type: string, init?: { clipboardData?: unknown }) {
      super(type, init as EventInit);
      this.clipboardData = init?.clipboardData ?? null;
    }
  }
  define("ClipboardEvent", ClipboardEventShim);
  define("CustomEvent", dom.window.CustomEvent);
  define("KeyboardEvent", dom.window.KeyboardEvent);
  define("DataTransfer", dom.window.DataTransfer);
}

/** `stampBeforeView: false` leaves the sources to `carrySourcesOnLoad` (the fallback path), for its own tests. */
export function editorExtensions(options: { stampBeforeView?: boolean } = {}) {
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
    MarkdownSourceCarry,
    ...(options.stampBeforeView === false ? [] : [CarrySourcesBeforeView]),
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
    ListTabKeys,
    KeepTabInPage,
    TaskListTight,
  ];
}

export function createEditor(
  content: string,
  onUpdate?: () => void,
  extra: import("@tiptap/core").AnyExtension[] = [],
  options: { stampBeforeView?: boolean } = {},
): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: [...editorExtensions(options), ...extra],
    content,
    // A defined `onUpdate` only: tiptap registers every `on*` option as a handler.
    ...(onUpdate ? { onUpdate } : {}),
  });
}

/** The rest of the open-page wiring, minus the carry dispatch (so tests can observe it). */
export function registerSources(editor: Editor, content: string): void {
  setListStyle(editor, content);
  registerTableSources(editor.state.doc, lastParsedTableSources());
  registerBlockSources(editor.state.doc);
}

export function makeEditor(content: string, extra: import("@tiptap/core").AnyExtension[] = []): Editor {
  const editor = createEditor(content, undefined, extra);
  registerSources(editor, content);
  carrySourcesOnLoad(editor);
  return editor;
}

/** Serialize exactly as components/Editor.tsx readMarkdown() does. */
export function readMarkdown(editor: Editor, doc = editor.state.doc): string {
  const storage = editor.storage as unknown as {
    markdown?: { serializer?: { serialize(d: unknown): string } };
  };
  const serializer = storage.markdown?.serializer;
  if (!serializer) throw new Error("no markdown serializer");
  return restoreSliceEscapes(normalizeEditorMarkdown(serializer.serialize(doc)));
}

/** A page exercising constructs whose bytes D37 protects. */
