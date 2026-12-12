/**
 * #h5s68fvz: list editing as Notion and Obsidian users expect it, on the editor's own
 * extensions (support/editor.ts), saved with the app's serializer.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { turnInto, type TurnIntoKind } from "../src/editor/block-editing.js";
import { blockAt } from "../src/lib/blocks.js";
import { googleDocsListsNested, pastedTablesToMarkdown } from "../src/editor/paste-table.js";

beforeAll(() => setupDom());

/** Caret in the text block whose text is exactly `text`, `offset` characters in. */
function caret(editor: Editor, text: string, offset = 0): void {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent === text) at = pos + 1 + offset;
    return at < 0;
  });
  if (at < 0) throw new Error(`no block "${text}"`);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

/** A key press as the view gets it; true when the editor handled it (the browser then does nothing). */
function press(editor: Editor, key: string, shift = false): boolean {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, shiftKey: shift, bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

/** Typed text, through the input rules. */
function type(editor: Editor, text: string): void {
  const view = editor.view;
  for (const character of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) => handler(view, from, to, character, () => view.state.tr.insertText(character, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(character, from, to));
  }
}

const saved = (editor: Editor) => `${readMarkdown(editor).replace(/\n+$/, "")}\n`;

/** Saved, then opened again: the same text, so the change didn't alter what the file means. */
function stable(editor: Editor): string {
  const text = saved(editor);
  expect(saved(makeEditor(text))).toBe(text);
  return text;
}

function turn(editor: Editor, text: string, kind: TurnIntoKind): void {
  caret(editor, text);
  const block = blockAt(editor.state.doc, editor.state.selection.from);
  expect(block && turnInto(editor as never, block, kind)).toBe(true);
}

describe("Tab in a list stays in the editor", () => {
  it("Tab on the first item, which can't be indented, is still the editor's: focus doesn't leave the page", () => {
    const editor = makeEditor("- one\n- two\n");
    caret(editor, "one");
    expect(press(editor, "Tab")).toBe(true);
    type(editor, "Z");
    expect(saved(editor)).toBe("- Zone\n- two\n");
  });

  it("Tab on an item already one level under its neighbour is the editor's too", () => {
    const editor = makeEditor("- one\n  - two\n");
    caret(editor, "two");
    expect(press(editor, "Tab")).toBe(true);
    expect(saved(editor)).toBe("- one\n  - two\n");
  });

  it("Tab still indents, and Shift+Tab outdents, also a to-do", () => {
    const editor = makeEditor("- one\n- two\n\n- [ ] a\n- [ ] b\n");
    caret(editor, "two");
    expect(press(editor, "Tab")).toBe(true);
    caret(editor, "b");
    expect(press(editor, "Tab")).toBe(true);
    expect(saved(editor)).toBe("- one\n  - two\n\n- [ ] a\n  - [ ] b\n");
    caret(editor, "two");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(saved(editor)).toBe("- one\n- two\n\n- [ ] a\n  - [ ] b\n");
  });

  it("Shift+Tab on a top-level item does nothing, and stays in the editor", () => {
    const editor = makeEditor("- one\n- two\n\n- [ ] task\n");
    caret(editor, "two");
    expect(press(editor, "Tab", true)).toBe(true);
    caret(editor, "task");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(saved(editor)).toBe("- one\n- two\n\n- [ ] task\n");
  });

  it("Shift+Tab on an item nested in a numbered list moves it up one level", () => {
    const editor = makeEditor("1. one\n   1. two\n2. three\n");
    caret(editor, "two");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(saved(editor)).toBe("1. one\n2. two\n3. three\n");
  });

  it("Tab then Shift+Tab in a numbered list gives back the list as it was", () => {
    const editor = makeEditor("1. one\n2. two\n3. three\n");
    caret(editor, "two");
    press(editor, "Tab");
    press(editor, "Tab", true);
    expect(saved(editor)).toBe("1. one\n2. two\n3. three\n");
  });

  it("in a code block inside an item, Tab is the code block's: it indents the code", () => {
    const editor = makeEditor("- item\n\n  ```\n  code\n  ```\n");
    caret(editor, "code");
    expect(press(editor, "Tab")).toBe(true);
    let code = "";
    editor.state.doc.descendants((node) => {
      if (node.type.name === "codeBlock") code = node.textContent;
      return true;
    });
    expect(code).toMatch(/^\s+code$/);
  });

  it("in a table inside an item, Tab is the table's: it goes to the next cell", () => {
    const editor = makeEditor("- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n");
    caret(editor, "a");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("b");
  });

});

describe("#x6p477n2: Tab and Shift+Tab never leave the page body", () => {
  // `press` is true when the editor took the key: the browser then doesn't move focus to the
  // page header, where typing made properties and two spaces deleted the page.
  it("in a plain paragraph both are the editor's, and change nothing", () => {
    const editor = makeEditor("para\n\nnext\n");
    caret(editor, "para", 4);
    expect(press(editor, "Tab")).toBe(true);
    expect(press(editor, "Tab", true)).toBe(true);
    expect(press(editor, "Tab", true)).toBe(true);
    type(editor, " typed");
    expect(saved(editor)).toBe("para typed\n\nnext\n");
  });

  it("in a heading, a quote and a callout too", () => {
    const editor = makeEditor("# Title\n\n> quoted\n\n> [!note]\n> inside\n");
    for (const text of ["Title", "quoted", "inside"]) {
      caret(editor, text);
      expect(press(editor, "Tab"), `Tab in "${text}"`).toBe(true);
      expect(press(editor, "Tab", true), `Shift+Tab in "${text}"`).toBe(true);
    }
    expect(saved(editor)).toBe("# Title\n\n> quoted\n\n> [!note]\n> inside\n");
  });

  it("Shift+Tab in a table's first cell stays in the table", () => {
    const editor = makeEditor("| a | b |\n| - | - |\n| 1 | 2 |\n");
    caret(editor, "a");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("a");
  });

  it("lists, code and tables keep their own Tab", () => {
    const editor = makeEditor("- one\n- two\n\n```\ncode\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
    caret(editor, "two");
    expect(press(editor, "Tab")).toBe(true);
    caret(editor, "a");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("b");
    caret(editor, "code");
    expect(press(editor, "Tab")).toBe(true);
    expect(saved(editor)).toMatch(/^- one\n  - two\n\n```\n\s+code\n```\n/);
  });

  /** Counts blurs of the editor's own element. */
  function blurs(editor: Editor): { count: number } {
    const seen = { count: 0 };
    (editor.view.dom as HTMLElement).blur = () => {
      seen.count += 1;
    };
    return seen;
  }

  it("Esc leaves the editor when nothing else takes it, and changes nothing", () => {
    const editor = makeEditor("para\n");
    caret(editor, "para", 2);
    const seen = blurs(editor);
    expect(press(editor, "Escape")).toBe(true);
    expect(seen.count).toBe(1);
    expect(saved(editor)).toBe("para\n");
  });

  it("Esc in pen mode is left to the ink layer, which leaves pen mode", () => {
    const editor = makeEditor("para\n");
    const host = document.createElement("div");
    host.className = "editor-host";
    const layer = document.createElement("div");
    layer.className = "page-ink-layer is-active";
    host.append(editor.view.dom, layer);
    caret(editor, "para", 2);
    const seen = blurs(editor);
    expect(press(editor, "Escape")).toBe(false);
    expect(seen.count).toBe(0);
    layer.className = "page-ink-layer";
    expect(press(editor, "Escape")).toBe(true);
    expect(seen.count).toBe(1);
  });
});

describe("`1) ` starts a numbered list", () => {
  it("written with `)`, from the number typed, and Enter goes on with it", () => {
    const editor = makeEditor("para\n");
    caret(editor, "para", 4);
    press(editor, "Enter");
    type(editor, "4) x");
    press(editor, "Enter");
    type(editor, "y");
    expect(saved(editor)).toBe("para\n\n4) x\n5) y\n");
  });

  it("`2) ` right after a list written with `.` starts its own list, not the `.` list's second item", () => {
    const editor = makeEditor("1. a\n");
    caret(editor, "a", 1);
    press(editor, "Enter");
    press(editor, "Enter");
    type(editor, "2) b");
    const lists: string[] = [];
    editor.state.doc.forEach((node) => lists.push(`${node.type.name}:${node.attrs.markdownMarkup ?? ""}:${node.childCount}`));
    expect(lists).toEqual(["orderedList:.:1", "orderedList:):1"]);
    expect(saved(editor)).toContain("2) b");
  });

  it("`1. ` still makes a list with `.`", () => {
    const editor = makeEditor("para\n");
    caret(editor, "para", 4);
    press(editor, "Enter");
    type(editor, "1. x");
    expect(saved(editor)).toBe("para\n\n1. x\n");
  });
});

describe("a numbered list stays in sequence after an edit", () => {
  it("joining two items numbers the rest again", () => {
    const editor = makeEditor("1. one\n2. two\n3. three\n");
    caret(editor, "two");
    press(editor, "Backspace");
    press(editor, "Backspace");
    expect(saved(editor)).toBe("1. onetwo\n2. three\n");
  });

  it("indenting an item numbers the rest again", () => {
    const editor = makeEditor("1. one\n2. two\n3. three\n");
    caret(editor, "two");
    press(editor, "Tab");
    expect(saved(editor)).toBe("1. one\n   1. two\n2. three\n");
  });

  it("from the list's own start, keeping `)` and padded numbers", () => {
    const editor = makeEditor(" 9) nine\n10) ten\n11) eleven\n");
    caret(editor, "ten");
    press(editor, "Backspace");
    press(editor, "Backspace");
    expect(saved(editor)).toBe(" 9) nineten\n10) eleven\n");
  });

  it("a list numbered with gaps on purpose keeps its numbers, edited or not", () => {
    const editor = makeEditor("1. one\n\n10. ten\n11. eleven\n\nText\n\n1. x\n3. y\n");
    caret(editor, "eleven");
    press(editor, "Backspace");
    press(editor, "Backspace");
    caret(editor, "x", 1);
    type(editor, "!");
    expect(saved(editor)).toBe("1. one\n\n10. teneleven\n\nText\n\n1. x!\n3. y\n");
  });

  it("an item with its neighbour's number (a dropped block, #2kafk39m) renumbers nothing", () => {
    const editor = makeEditor("1. one\n2. two\n3. three\n");
    const { schema } = editor.state;
    const item = schema.nodes.listItem!.create({ markdownNumber: "2" }, schema.nodes.paragraph!.create(null, schema.text("Para")));
    // Right after "one": the list starts at 0, its first item is 1 + "one" + 1 + 1 long.
    const first = editor.state.doc.firstChild!.firstChild!;
    editor.view.dispatch(editor.state.tr.insert(1 + first.nodeSize, item));
    expect(saved(editor)).toBe("1. one\n2. Para\n2. two\n3. three\n");
  });

  it("a change from another device in a live session is left as it arrives (that device numbers its own)", () => {
    const editor = makeEditor("1. a\n2. b\n3. c\n");
    const list = editor.state.doc.firstChild!;
    const second = 1 + list.child(0).nodeSize;
    const tr = editor.state.tr.delete(second, second + list.child(1).nodeSize);
    // As y-prosemirror marks a change applied from the shared document.
    tr.setMeta("y-sync$", { isChangeOrigin: true });
    editor.view.dispatch(tr);
    expect(saved(editor)).toBe("1. a\n3. c\n");
  });

  it("`1.` on every item stays so", () => {
    const editor = makeEditor("1. a\n1. b\n1. c\n");
    caret(editor, "b");
    press(editor, "Backspace");
    press(editor, "Backspace");
    expect(saved(editor)).toBe("1. ab\n1. c\n");
  });
});

describe("Turn into on a list item changes that item, with its sub-items", () => {
  it("to a to-do", () => {
    const editor = makeEditor("- one\n  - inner\n- two\n");
    turn(editor, "one", "todo");
    expect(stable(editor)).toBe("- [ ] one\n  - inner\n- two\n");
    expect(editor.state.selection.$from.parent.textContent).toBe("one");
  });

  it("to numbered: only that item, and the rest of the list stays bulleted", () => {
    const editor = makeEditor("- one\n  - inner\n- two\n");
    turn(editor, "one", "ordered");
    expect(stable(editor)).toBe("1. one\n   - inner\n\n- two\n");
  });

  it("to text: its text, then its sub-items as one list with the items after it", () => {
    const editor = makeEditor("- one\n  - inner\n- two\n");
    turn(editor, "one", "text");
    expect(stable(editor)).toBe("one\n- inner\n- two\n");
  });

  it("back to the type of the items around it joins them into one list", () => {
    const editor = makeEditor("- one\n1. two\n- three\n");
    turn(editor, "two", "bullet");
    expect(stable(editor)).toBe("- one\n- two\n- three\n");
  });

  it("a nested item changes inside its parent", () => {
    const editor = makeEditor("- one\n  - a\n  - b\n- two\n");
    turn(editor, "b", "todo");
    expect(stable(editor)).toBe("- one\n  - a\n  - [ ] b\n- two\n");
  });
});

describe("a list pasted from Google Docs keeps its nesting", () => {
  const DOCS = (lists: string) => `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b">${lists}</b>`;
  const li = (level: number, type: string, text: string) =>
    `<li dir="ltr" style="list-style-type:${type};" aria-level="${level}"><p dir="ltr" role="presentation"><span>${text}</span></p></li>`;

  function pasted(html: string): string {
    const editor = makeEditor("para\n\nend\n");
    caret(editor, "para", 4);
    press(editor, "Enter");
    editor.view.pasteHTML(pastedTablesToMarkdown(html));
    return saved(editor);
  }

  it("items of every level in one flat list, as Docs writes them, tight", () => {
    const html = DOCS(`<ul style="margin-top:0;">${li(1, "disc", "one")}${li(2, "circle", "nested")}${li(3, "square", "deeper")}${li(1, "disc", "two")}</ul>`);
    expect(pasted(html)).toBe("para\n\n- one\n  - nested\n    - deeper\n- two\n\nend\n");
  });

  it("a deeper level in its own list right inside the outer one", () => {
    const html = DOCS(`<ul>${li(1, "disc", "one")}<ul>${li(2, "circle", "nested")}</ul>${li(1, "disc", "two")}</ul>`);
    expect(pasted(html)).toBe("para\n\n- one\n  - nested\n- two\n\nend\n");
  });

  it("numbered items with a bulleted sub-item, in lists side by side", () => {
    const html = DOCS(`<ol>${li(1, "decimal", "first")}</ol><ul>${li(2, "disc", "detail")}</ul><ol>${li(1, "decimal", "second")}</ol>`);
    // Docs starts a new list where the type changes; the sub-item still belongs to the item above it.
    expect(pasted(html)).toBe("para\n\n1. first\n   - detail\n2. second\n\nend\n");
  });

  it("leaves HTML that isn't from Docs alone", () => {
    const html = `<ul><li aria-level="2"><p>web</p></li></ul>`;
    expect(googleDocsListsNested(html)).toBe(html);
  });
});
