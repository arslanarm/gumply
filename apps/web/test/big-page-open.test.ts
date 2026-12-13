/**
 * #acx8dmzx: a big page opens without whole-document work per block.
 *
 * The carry stamp on open was one `setNodeMarkup` step per block; each step copied the page's
 * children and the transaction kept every intermediate document, so a 1 MB page (25,000 blocks)
 * took minutes and ran out of memory. It is one step now. And a block's fingerprint (a SHA-256
 * of its JSON, checked on every save) is computed once per node, not on every keystroke's save.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Transaction } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";
import { Step } from "@tiptap/pm/transform";

const hashed = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/editor/raw-markdown/sha256.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/editor/raw-markdown/sha256.js")>();
  return {
    ...actual,
    sha256_128Hex: (input: string) => {
      hashed.count += 1;
      return actual.sha256_128Hex(input);
    },
  };
});

import { carrySourcesOnLoad } from "../src/editor/raw-markdown/source-carry.js";
import { AttrsStep } from "../src/editor/raw-markdown/attr-batch.js";
import { nodeFingerprint } from "../src/editor/raw-markdown/block-source.js";
import { createEditor, readMarkdown, registerSources, setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

/** 2,000 blocks in the spellings that carry sources: paragraphs, headings, a table, a quote, a list. */
function bigPage(): string {
  const lines: string[] = ["# Big", ""];
  for (let i = 0; i < 2000; i += 1) {
    if (i % 250 === 0) lines.push(`## Part  ${i / 250}`, "");
    else lines.push(`Paragraph ${i} with __bold__ and [[Hub]].`, "");
  }
  lines.push("| a | b |", "|---|:-:|", "| 1 |  two |", "", "> quoted  line", ">", "> second", "", "* one", "* two", "", "END", "");
  return lines.join("\n");
}

// #dzvty329: these check what happens, not how fast; opening a 1 MB page takes ~2-3 s quiet and
// longer while another full run shares the machine, past the 5 s default.
const BIG_PAGE_TIMEOUT = 60_000;

describe("opening a big page (#acx8dmzx)", () => {
  it("after the view exists (the fallback): every block's source in one step, the selection kept, the same bytes", () => {
    const page = bigPage();
    const editor = createEditor(page, undefined, [], { stampBeforeView: false });
    registerSources(editor, page);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 30)));
    const before = editor.state.selection.toJSON();
    const dispatched: Transaction[] = [];
    const dispatch = editor.view.dispatch.bind(editor.view);
    editor.view.dispatch = (tr: Transaction) => {
      dispatched.push(tr);
      dispatch(tr);
    };

    carrySourcesOnLoad(editor);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.steps).toHaveLength(1);
    let blocks = 0;
    let stamped = 0;
    let tables = 0;
    // Top-level paragraphs and headings (the ones the open stamp carries), and the table.
    editor.state.doc.forEach((node) => {
      if (node.type.name === "paragraph" || node.type.name === "heading") {
        blocks += 1;
        if (typeof node.attrs.blockSource === "string" && typeof node.attrs.blockSourceHash === "string") stamped += 1;
      }
      if (node.type.name === "table" && typeof node.attrs.source === "string") tables += 1;
    });
    expect(blocks).toBeGreaterThan(2000);
    expect(stamped).toBe(blocks);
    expect(tables).toBe(1);
    expect(editor.state.selection.toJSON()).toEqual(before);
    // The same bytes (the harness's serializer leaves the file's final newline to the save).
    expect(readMarkdown(editor)).toBe(page.replace(/\n$/, ""));
    editor.destroy();
  }, BIG_PAGE_TIMEOUT);

  it("before the view draws: the page opens stamped, with no dispatch, no update and the same bytes", () => {
    const page = bigPage();
    const updates: number[] = [];
    const editor = createEditor(page, () => updates.push(1));
    let blocks = 0;
    let stamped = 0;
    editor.state.doc.forEach((node) => {
      if (node.type.name !== "paragraph" && node.type.name !== "heading") return;
      blocks += 1;
      if (typeof node.attrs.blockSource === "string" && typeof node.attrs.blockSourceHash === "string") stamped += 1;
    });
    expect(blocks).toBeGreaterThan(2000);
    expect(stamped).toBe(blocks);
    // onCreate's wiring then finds nothing left to stamp: no transaction, so no redraw.
    registerSources(editor, page);
    const dispatched: Transaction[] = [];
    const dispatch = editor.view.dispatch.bind(editor.view);
    editor.view.dispatch = (tr: Transaction) => {
      dispatched.push(tr);
      dispatch(tr);
    };
    carrySourcesOnLoad(editor);
    expect(dispatched).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(editor.can().undo()).toBe(false);
    expect(readMarkdown(editor)).toBe(page.replace(/\n$/, ""));
    editor.destroy();
  }, BIG_PAGE_TIMEOUT);

  it("hashes a block once, however often the page is saved", () => {
    const page = bigPage();
    const editor = createEditor(page);
    registerSources(editor, page);
    carrySourcesOnLoad(editor);
    readMarkdown(editor);
    hashed.count = 0;
    readMarkdown(editor);
    readMarkdown(editor);
    expect(hashed.count).toBe(0);

    // A typed character: at most the block it changed is hashed again (its carried source is dropped).
    const end = editor.state.doc.child(3).nodeSize + editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + editor.state.doc.child(2).nodeSize - 1;
    editor.view.dispatch(editor.state.tr.insertText("x", end));
    hashed.count = 0;
    readMarkdown(editor);
    expect(hashed.count).toBeLessThanOrEqual(1);
    const node = editor.state.doc.child(3);
    expect(nodeFingerprint(node)).toBe(nodeFingerprint(node));
    editor.destroy();
  }, BIG_PAGE_TIMEOUT);
});

describe("AttrsStep (#acx8dmzx)", () => {
  const setup = () => {
    const editor = createEditor("one\n\ntwo\n\n> three");
    const doc = editor.state.doc;
    const second = doc.child(0).nodeSize; // the second paragraph's position
    return { editor, doc, second };
  };

  it("sets attributes, maps every position to itself, and inverts back", () => {
    const { editor, doc, second } = setup();
    const step = new AttrsStep([[0, { blockSource: "one" }], [second, { blockSource: "two" }]]);
    const result = step.apply(doc);
    expect(result.failed).toBeNull();
    expect(result.doc!.child(0).attrs.blockSource).toBe("one");
    expect(result.doc!.child(1).attrs.blockSource).toBe("two");
    expect(result.doc!.child(2)).toBe(doc.child(2)); // untouched nodes are reused
    expect(step.getMap().map(5)).toBe(5);
    const back = step.invert(doc).apply(result.doc!);
    expect(back.doc!.eq(doc)).toBe(true);
    const json = step.toJSON();
    expect(Step.fromJSON(editor.schema, json).apply(doc).doc!.eq(result.doc!)).toBe(true);
    editor.destroy();
  });

  it("follows its nodes through an edit before them, and fails on a position inside a node", () => {
    const { editor, doc, second } = setup();
    const insert = editor.state.tr.insertText("xx", 1);
    const mapped = new AttrsStep([[second, { blockSource: "two" }]]).map(insert.mapping)!;
    const moved = mapped.apply(insert.doc);
    expect(moved.failed).toBeNull();
    expect(moved.doc!.child(1).attrs.blockSource).toBe("two");
    expect(new AttrsStep([[2, { blockSource: "no" }]]).apply(doc).failed).toBe("attrs_step_position");
    editor.destroy();
  });
});
