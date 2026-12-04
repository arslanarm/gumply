import { readFileSync } from "node:fs";
import path from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { api, expect, test } from "./fixtures";
import { API_URL, E2E_VAULT } from "./support/env";

/**
 * #u5biwz4b step 2 (plan/page-ink): the pen layer over a note page. Pick red
 * and the thick width, draw, reload, and the stroke is still there; the note's
 * Markdown bytes are unchanged.
 */

const enc = encodeURIComponent;

async function openPage(page: Page, id: string): Promise<void> {
  await page.goto(`/#/${enc(id)}`);
  await expect(page.getByTestId("editor-content")).toBeVisible();
}

async function readyLayer(page: Page) {
  const layer = page.getByTestId("page-ink-layer");
  await layer.waitFor({ state: "visible" });
  await expect(layer).toHaveAttribute("data-loaded", "true");
  return layer;
}

async function inkOf(request: APIRequestContext, id: string) {
  const response = await request.get(`${API_URL}/api/ink/${enc(id)}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as { ink: { strokes: Array<{ color?: string; width: number; range?: { blockIndex?: number; from?: number; to?: number; text?: string; charX?: number; charY?: number }; kind?: string; shape?: string; fill?: boolean; points?: Array<[number, number]> }> } };
}

/** A word's box inside one paragraph: measure a DOM Range, not a block element. */
async function textRect(page: Page, needle: string) {
  return page.evaluate((word) => {
    const root = document.querySelector<HTMLElement>(".ProseMirror");
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      const index = text.indexOf(word);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + word.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }
    return null;
  }, needle);
}

async function draw(page: Page, layer: Awaited<ReturnType<typeof readyLayer>>): Promise<void> {
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(box.x + 40 + i * 8, box.y + 40 + Math.sin(i / 3) * 20);
  await page.mouse.up();
}

test("a pen stroke over a note survives a reload, and the note stays Markdown", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Ink note", content: "Words to mark up.\n" }]);
  const notePath = path.join(E2E_VAULT, "Ink note.md");
  const before = readFileSync(notePath, "utf8");
  // Pen mode only toggles editability; it must never PUT the page body.
  const pagePuts: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "PUT" && new URL(sent.url()).pathname.startsWith("/api/pages/")) pagePuts.push(sent.url());
  });

  await openPage(page, "Ink note");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await page.getByTestId("page-ink-color-1").click();
  await page.getByTestId("page-ink-width-8").click();
  await draw(page, layer);

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "1");
  await expect.poll(async () => (await inkOf(request, "Ink note")).ink.strokes).toMatchObject([{ color: "1", width: 8 }]);

  // Leaving pen mode must not rewrite the note.
  await page.keyboard.press("Escape");
  // Entering/leaving pen mode must not schedule a text save (setEditable(x, false)).
  await expect(page.getByTestId("save-status")).toHaveAttribute("data-state", /^(saved|idle)$/);
  expect(readFileSync(notePath, "utf8")).toBe(before);

  await page.reload();
  await readyLayer(page);
  // pagehide flushes anything pending; no page PUT proves none was scheduled.
  expect(pagePuts).toEqual([]);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "1");
  expect(readFileSync(notePath, "utf8")).toBe(before);
});

test("the eraser removes a whole stroke and the change is saved", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Erase me", content: "Some words.\n" }]);
  await openPage(page, "Erase me");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);

  await page.getByTestId("page-ink-eraser").click();
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  // The stroke starts at (40, 40): click that point, not the undulating middle.
  await page.mouse.click(box.x + 40, box.y + 40);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);
  await expect.poll(async () => (await inkOf(request, "Erase me")).ink.strokes).toEqual([]);
});

test("Escape gives the keyboard back to the note", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Type after ink", content: "abc\n" }]);
  await openPage(page, "Type after ink");
  await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-ink-pen")).toHaveAttribute("aria-pressed", "false");

  await page.getByTestId("editor-content").click();
  await page.keyboard.type("z");
  await expect(page.getByTestId("editor-content")).toContainText("z");
  await expect.poll(async () => (await api.getPage(request, "Type after ink")).content).toContain("z");
});

test("p inside the editor types a letter, not pen mode", async ({ page, vault }) => {
  await vault.seed([{ title: "Typing", content: "abc\n" }]);
  await openPage(page, "Typing");
  await readyLayer(page);

  await page.getByTestId("editor-content").click();
  await page.keyboard.type("p");
  await expect(page.getByTestId("page-ink-pen")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("editor-content")).toContainText("p");
});

test("p does not start pen mode while the sidebar has focus", async ({ page, vault }) => {
  await vault.seed([
    { title: "Alpha", content: "First.\n" },
    { title: "Projects", content: "Second.\n" },
  ]);
  await openPage(page, "Alpha");
  await readyLayer(page);

  await page.getByTestId("page-item-Projects").focus();
  await page.keyboard.press("p");
  await expect(page.getByTestId("page-ink-pen")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("page-ink-layer")).not.toHaveClass(/is-active/);
});

test("a stroke drawn just before a reload is flushed with keepalive", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Quick reload", content: "Fast.\n" }]);
  await openPage(page, "Quick reload");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);

  // No waiting for the debounce: reload at once, then poll the API until the
  // pagehide keepalive lands, then reload again and check the UI.
  await page.reload();
  await readyLayer(page);
  await expect.poll(async () => (await inkOf(request, "Quick reload")).ink.strokes.length).toBe(1);
  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
});

test("a stroke follows its block when an edit above moves it", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Anchor", content: "First line.\n\nSecond line to mark.\n" }]);
  await openPage(page, "Anchor");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  // Draw over the second block: use its own box, not a fixed offset.
  const second = page.getByTestId("editor-content").getByText("Second line to mark.");
  const secondBefore = await second.boundingBox();
  if (!secondBefore) throw new Error("no second block");
  const startX = secondBefore.x + 4;
  const startY = secondBefore.y + secondBefore.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(startX + i * 8, startY + Math.sin(i / 4) * 4);
  await page.mouse.up();

  const stroke = page.getByTestId("page-ink-stroke");
  await expect(stroke).toHaveCount(1);
  // The lazier ink path may still be loading: wait for a real path before the box.
  await expect(stroke).toHaveAttribute("d", /^M/);
  await expect.poll(async () => (await inkOf(request, "Anchor")).ink.strokes[0]?.range?.blockIndex).toBe(1);
  const before = await stroke.boundingBox();
  if (!before) throw new Error("no stroke box");

  // A new paragraph above the marked block pushes it down; the stroke follows
  // by the block's own shift.
  await page.keyboard.press("Escape");
  await page.getByTestId("editor-content").getByText("First line.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect.poll(async () => {
    const after = await stroke.boundingBox();
    const blockAfter = await second.boundingBox();
    if (!after || !blockAfter) return false;
    return Math.abs(after.y - before.y - (blockAfter.y - secondBefore.y)) < 5 && after.y > before.y + 10;
  }).toBe(true);
});

test("a stroke over a list item follows the list, not the block after it", async ({ page, request, vault }) => {
  await vault.seed([{ title: "List ink", content: "Intro\n\n- one\n- two\n" }]);
  await openPage(page, "List ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const second = page.getByTestId("editor-content").getByText("two", { exact: true });
  const beforeItem = await second.boundingBox();
  if (!beforeItem) throw new Error("no list item");
  const startX = beforeItem.x + 2;
  const startY = beforeItem.y + beforeItem.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 0; i <= 12; i += 1) await page.mouse.move(startX + i * 6, startY + Math.sin(i / 4) * 3);
  await page.mouse.up();

  const stroke = page.getByTestId("page-ink-stroke");
  await expect(stroke).toHaveCount(1);
  await expect(stroke).toHaveAttribute("d", /^M/);
  // The list is top-level child 1 (after Intro), not its items.
  await expect.poll(async () => (await inkOf(request, "List ink")).ink.strokes[0]?.range?.blockIndex).toBe(1);
  const before = await stroke.boundingBox();
  if (!before) throw new Error("no stroke box");

  await page.keyboard.press("Escape");
  await page.getByTestId("editor-content").getByText("Intro", { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect.poll(async () => {
    const after = await stroke.boundingBox();
    const itemAfter = await second.boundingBox();
    if (!after || !itemAfter) return false;
    return Math.abs(after.y - before.y - (itemAfter.y - beforeItem.y)) < 5 && after.y > before.y + 10;
  }).toBe(true);
});

test("pen mode has its own undo and redo, leaving the text alone", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Undo ink", content: "Words.\n" }]);
  await openPage(page, "Undo ink");
  const layer = await readyLayer(page);
  // Text typed before the pen: no ink undo may touch it.
  await page.getByTestId("editor-content").click();
  await page.keyboard.type("z");
  await expect(page.getByTestId("editor-content")).toContainText("z");

  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  // The stroke must be saved before undo proves anything.
  await expect.poll(async () => (await inkOf(request, "Undo ink")).ink.strokes.length).toBe(1);

  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);
  await expect.poll(async () => (await inkOf(request, "Undo ink")).ink.strokes).toEqual([]);
  await expect(page.getByTestId("editor-content")).toContainText("z");

  // A second undo has no ink left to undo; the text is still untouched.
  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("editor-content")).toContainText("z");
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);

  await page.keyboard.press("Control+Shift+z");
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Undo ink")).ink.strokes.length).toBe(1);
});

test("an eraser drag released outside the layer does not eat the next stroke", async ({ page, vault }) => {
  await vault.seed([{ title: "Eraser capture", content: "Some words.\n" }]);
  await openPage(page, "Eraser capture");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");

  await page.getByTestId("page-ink-eraser").click();
  const toolbar = page.getByTestId("page-ink-toolbar");
  const pill = await toolbar.boundingBox();
  if (!pill) throw new Error("no toolbar");
  // Start on the stroke, drag onto the toolbar (above the layer) and release there.
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(pill.x + pill.width / 2, pill.y + pill.height / 2);
  await page.mouse.up();
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);

  // The next pen stroke still commits.
  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
});

test("a word underline follows the word when the line re-wraps", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "Wrap ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await openPage(page, "Wrap ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const wordBefore = await textRect(page, "seventeen");
  if (!wordBefore) throw new Error("no word");
  const y = wordBefore.y + wordBefore.height - 2;
  await page.mouse.move(wordBefore.x + 2, y);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(wordBefore.x + 2 + (wordBefore.width - 4) * (i / 16), y);
  await page.mouse.up();

  const stroke = page.getByTestId("page-ink-stroke");
  await expect(stroke).toHaveCount(1);
  await expect(stroke).toHaveAttribute("d", /^M/);
  // The stroke saved a character range, not just a block anchor.
  await expect.poll(async () => (await inkOf(request, "Wrap ink")).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));
  const strokeBefore = await stroke.boundingBox();
  if (!strokeBefore) throw new Error("no stroke");

  await page.setViewportSize({ width: 520, height: 720 });
  await expect.poll(async () => (await textRect(page, "seventeen"))?.y ?? 0).toBeGreaterThan(wordBefore.y + 5);
  await expect.poll(async () => {
    const after = await stroke.boundingBox();
    const wordAfter = await textRect(page, "seventeen");
    if (!after || !wordAfter) return false;
    // Both axes: the word moved to a new line, so x changes too.
    return (
      Math.abs(after.y - strokeBefore.y - (wordAfter.y - wordBefore.y)) < 5 &&
      Math.abs(after.x - strokeBefore.x - (wordAfter.x - wordBefore.x)) < 5
    );
  }).toBe(true);
});

test("an underline below the last line still saves its word range", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Low underline", content: "The last line of the note.\n" }]);
  await openPage(page, "Low underline");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "line");
  if (!word) throw new Error("no word");
  // People underline below the text box: this point is in the gap under it.
  const y = word.y + word.height + 4;
  await page.mouse.move(word.x + 1, y);
  await page.mouse.down();
  for (let i = 0; i <= 12; i += 1) await page.mouse.move(word.x + 1 + (word.width - 2) * (i / 12), y);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect
    .poll(async () => (await inkOf(request, "Low underline")).ink.strokes[0]?.range?.from)
    .toEqual(expect.any(Number));
});

/** Put the caret at the start of a word, or select it, in the editor. */
async function wordSelection(page: Page, needle: string, mode: "select" | "caret"): Promise<void> {
  await page.evaluate(
    ({ word, how }) => {
      const root = document.querySelector<HTMLElement>(".ProseMirror");
      if (!root) throw new Error("no editor");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        const index = text.indexOf(word);
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, how === "select" ? index + word.length : index);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        root.focus();
        return;
      }
      throw new Error(`not found: ${word}`);
    },
    { word: needle, how: mode },
  );
}

async function underlineWord(page: Page, layer: Awaited<ReturnType<typeof readyLayer>>, needle: string): Promise<void> {
  const rect = await textRect(page, needle);
  if (!rect) throw new Error(`no word: ${needle}`);
  const y = rect.y + rect.height - 2;
  await page.mouse.move(rect.x + 2, y);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(rect.x + 2 + (rect.width - 4) * (i / 16), y);
  await page.mouse.up();
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("d", /^M/);
}

test("a word underline follows text inserted before it and survives a reload", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Edit ink", content: "alpha beta gamma\n" }]);
  await openPage(page, "Edit ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const before = await textRect(page, "gamma");
  if (!before) throw new Error("no gamma");
  await underlineWord(page, layer, "gamma");
  await expect.poll(async () => (await inkOf(request, "Edit ink")).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));
  const strokeBefore = await page.getByTestId("page-ink-stroke").boundingBox();
  if (!strokeBefore) throw new Error("no stroke");

  await page.keyboard.press("Escape");
  await wordSelection(page, "alpha", "caret");
  await page.keyboard.type("ZZ ");
  await expect.poll(async () => (await textRect(page, "gamma"))?.x ?? 0).toBeGreaterThan(before.x + 10);
  await expect.poll(async () => {
    const stroke = await page.getByTestId("page-ink-stroke").boundingBox();
    const word = await textRect(page, "gamma");
    if (!stroke || !word) return false;
    return Math.abs(stroke.x - strokeBefore.x - (word.x - before.x)) < 5;
  }).toBe(true);

  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  const wordAfter = await textRect(page, "gamma");
  const strokeAfter = await page.getByTestId("page-ink-stroke").boundingBox();
  if (!wordAfter || !strokeAfter) throw new Error("missing after reload");
  expect(Math.abs(strokeAfter.x - (wordAfter.x + 2))).toBeLessThan(8);
});

test("splitting before the marked word keeps the underline on it", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Split ink", content: "alpha beta gamma\n" }]);
  await openPage(page, "Split ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const before = await textRect(page, "gamma");
  if (!before) throw new Error("no gamma");
  await underlineWord(page, layer, "gamma");
  await expect.poll(async () => (await inkOf(request, "Split ink")).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));

  await page.keyboard.press("Escape");
  await wordSelection(page, "gamma", "caret");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textRect(page, "gamma"))?.y ?? 0).toBeGreaterThan(before.y + 10);
  await expect.poll(async () => {
    const stroke = await page.getByTestId("page-ink-stroke").boundingBox();
    const word = await textRect(page, "gamma");
    if (!stroke || !word) return false;
    return Math.abs(stroke.y - (word.y + word.height - 8)) < 8;
  }).toBe(true);

  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
});

test("deleting the marked word leaves the stroke, falling back to its block", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Delete ink", content: "alpha beta gamma\n" }]);
  await openPage(page, "Delete ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await underlineWord(page, layer, "gamma");
  await expect.poll(async () => (await inkOf(request, "Delete ink")).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));

  await page.keyboard.press("Escape");
  await wordSelection(page, "gamma", "select");
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("editor-content")).not.toContainText("gamma");
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Delete ink")).ink.strokes[0]?.range?.from).toBeUndefined();

  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
});

test("an underline under a middle line stays on that line's word", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "Middle line ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await page.setViewportSize({ width: 520, height: 720 });
  await openPage(page, "Middle line ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "thirteen");
  const below = await textRect(page, "twenty");
  if (!word || !below) throw new Error("no words");
  // The word is on a middle line: there is a line above and one below.
  expect(below.y).toBeGreaterThan(word.y + 10);
  const y = word.y + word.height + 4;
  await page.mouse.move(word.x + 2, y);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(word.x + 2 + (word.width - 4) * (i / 16), y);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  // The saved range must be this word, not the next line's characters.
  await expect.poll(async () => (await inkOf(request, "Middle line ink")).ink.strokes[0]?.range?.text).toBe("thirteen");
});

test("a straight underline under line 1 of 3 stays on its word", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "First line ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await page.setViewportSize({ width: 520, height: 720 });
  await openPage(page, "First line ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "one");
  const below = await textRect(page, "thirteen");
  if (!word || !below) throw new Error("no words");
  // The word is on the first line; there are two lines below it.
  expect(below.y).toBeGreaterThan(word.y + 10);
  const y = word.y + word.height + 4;
  await page.mouse.move(word.x + 2, y);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(word.x + 2 + (word.width - 4) * (i / 16), y);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  // The probe's exact middle is still this line's word, not the line below.
  await expect.poll(async () => (await inkOf(request, "First line ink")).ink.strokes[0]?.range?.text).toBe("one");
});

test("a stale blockIndex is re-found by its text before remapping", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Stale range", content: "alpha beta gamma\n\nother words\n" }]);
  await openPage(page, "Stale range");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await underlineWord(page, layer, "gamma");
  await expect.poll(async () => (await inkOf(request, "Stale range")).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));

  const raw = await (await request.get(`${API_URL}/api/ink/${enc("Stale range")}`)).json();
  // A stale index one too high, with the right text and exact word offsets.
  raw.ink.strokes[0].range = { ...raw.ink.strokes[0].range, blockIndex: 1, from: 11, to: 16, text: "gamma" };
  const saved = await request.put(`${API_URL}/api/ink/${enc("Stale range")}`, { data: { ink: raw.ink } });
  expect(saved.ok()).toBe(true);

  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  // Typing in the other block must not rewrite the range with block 1's text.
  await wordSelection(page, "other", "caret");
  await page.keyboard.type("X");
  await expect
    .poll(async () => {
      const ink = (await (await request.get(`${API_URL}/api/ink/${enc("Stale range")}`)).json()).ink;
      const range = ink.strokes[0]?.range;
      return { blockIndex: range?.blockIndex, blockText: range?.blockText, text: range?.text };
    })
    .toEqual({ blockIndex: 0, blockText: "alpha beta gamma", text: "gamma" });
  const word = await textRect(page, "gamma");
  const stroke = await page.getByTestId("page-ink-stroke").boundingBox();
  if (!word || !stroke) throw new Error("missing after edit");
  expect(Math.abs(stroke.x - (word.x + 2))).toBeLessThan(8);
});

test("circling a word on the second line saves that word's range", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "Circle ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await page.setViewportSize({ width: 520, height: 720 });
  await openPage(page, "Circle ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "thirteen");
  const below = await textRect(page, "twenty");
  if (!word || !below) throw new Error("no words");
  expect(below.y).toBeGreaterThan(word.y + 10);
  const cx = word.x + word.width / 2;
  const cy = word.y + word.height / 2;
  const rx = Math.max(3, word.width / 2 - 1);
  const ry = word.height / 2 + 4;
  await page.mouse.move(cx + rx, cy);
  await page.mouse.down();
  for (let i = 0; i <= 60; i += 1) {
    const angle = (2 * Math.PI * i) / 60;
    await page.mouse.move(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle));
  }
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Circle ink")).ink.strokes[0]?.range?.text).toBe("thirteen");
});

test("a wavy underline under a middle line still stays on its word", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "Wavy line ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await page.setViewportSize({ width: 520, height: 720 });
  await openPage(page, "Wavy line ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "thirteen");
  const below = await textRect(page, "twenty");
  if (!word || !below) throw new Error("no words");
  expect(below.y).toBeGreaterThan(word.y + 10);
  // Hand-drawn underlines wobble: ±3 px is still an underline, not a shape.
  const baseY = word.y + word.height + 4;
  const x0 = word.x + 2;
  const span = word.width - 4;
  await page.mouse.move(x0, baseY + 3);
  await page.mouse.down();
  for (let i = 1; i <= 16; i += 1) await page.mouse.move(x0 + (span * i) / 16, baseY + (i % 2 === 0 ? 3 : -3));
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Wavy line ink")).ink.strokes[0]?.range?.text).toBe("thirteen");
});

test("a red star shape survives a reload", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Star ink", content: "Shapes on a page.\n" }]);
  await openPage(page, "Star ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-shape-tool").click();
  await page.getByTestId("page-ink-shape-star").click();
  await page.getByTestId("page-ink-color-1").click();
  await page.getByTestId("page-ink-fill").click();
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 190);
  await page.mouse.up();

  const shape = page.getByTestId("page-ink-shape");
  await expect(shape).toHaveCount(1);
  await expect(shape).toHaveAttribute("data-shape", "star");
  await expect(shape).toHaveAttribute("data-color", "1");
  await expect.poll(async () => {
    const stroke = (await inkOf(request, "Star ink")).ink.strokes[0];
    return { kind: stroke?.kind, shape: stroke?.shape, fill: stroke?.fill };
  }).toEqual({ kind: "shape", shape: "star", fill: true });

  await expect.poll(async () => (await inkOf(request, "Star ink")).ink.strokes[0]?.points?.length).toBe(11);

  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-shape")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-shape")).toHaveAttribute("data-shape", "star");
});

test("a line follows a right-to-left upward drag", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Line ink", content: "A line.\n" }]);
  await openPage(page, "Line ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-shape-tool").click();
  await page.getByTestId("page-ink-shape-line").click();
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  const start = { x: box.x + 300, y: box.y + 200 };
  const end = { x: box.x + 80, y: box.y + 60 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-shape")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-shape")).toHaveAttribute("data-shape", "line");
  await expect.poll(async () => {
    const points = (await inkOf(request, "Line ink")).ink.strokes[0]?.points ?? [];
    const first = points[0];
    const last = points[points.length - 1];
    return first && last ? { rightward: first[0] > last[0], upward: first[1] > last[1], count: points.length } : null;
  }).toEqual({ rightward: true, upward: true, count: 2 });
});

test("a strikethrough through a middle-line word saves that word", async ({ page, request, vault }) => {
  await vault.seed([
    {
      title: "Strike ink",
      content:
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty\n",
    },
  ]);
  await page.setViewportSize({ width: 520, height: 720 });
  await openPage(page, "Strike ink");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  const word = await textRect(page, "thirteen");
  const below = await textRect(page, "twenty");
  if (!word || !below) throw new Error("no words");
  expect(below.y).toBeGreaterThan(word.y + 10);
  const y = word.y + word.height / 2;
  await page.mouse.move(word.x + 2, y);
  await page.mouse.down();
  for (let i = 0; i <= 16; i += 1) await page.mouse.move(word.x + 2 + (word.width - 4) * (i / 16), y);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Strike ink")).ink.strokes[0]?.range?.text).toBe("thirteen");
});

/**
 * Finding 3 (1.0 rc.1 hunt): an underline a few pixels below a word belongs to
 * that word's line, even when its y dips into the next paragraph's line box.
 * At 2 px and at 6 px the stroke used to get no word range, or the next
 * paragraph's text.
 */
const THREE_LINES =
  "Alpha line one stays.\n\nThe harbour has a red lighthouse near the pier.\n\nOmega line three stays.\n";

for (const below of [2, 6] as const) {
  test(`an underline ${below} px below a word anchors to that word, not the next paragraph`, async ({ page, request, vault }) => {
    await vault.seed([{ title: `Underline ${below}`, content: THREE_LINES }]);
    await openPage(page, `Underline ${below}`);
    const layer = await readyLayer(page);
    await page.getByTestId("page-ink-pen").click();
    const wordBefore = await textRect(page, "lighthouse");
    if (!wordBefore) throw new Error("no lighthouse");
    // Below the word's box, as a person underlines it.
    const y = wordBefore.y + wordBefore.height + below;
    await page.mouse.move(wordBefore.x + 2, y);
    await page.mouse.down();
    for (let i = 0; i <= 16; i += 1) await page.mouse.move(wordBefore.x + 2 + (wordBefore.width - 4) * (i / 16), y);
    await page.mouse.up();

    await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
    // The saved range is the word above, not "Omega line three stays".
    await expect.poll(async () => (await inkOf(request, `Underline ${below}`)).ink.strokes[0]?.range?.text).toBe("lighthouse");
    const strokeBefore = await page.getByTestId("page-ink-stroke").boundingBox();
    if (!strokeBefore) throw new Error("no stroke");

    // Typing before the word moves it: the stroke follows on both axes.
    await page.keyboard.press("Escape");
    await wordSelection(page, "The harbour", "caret");
    await page.keyboard.type("Today at noon, ");
    await expect.poll(async () => (await textRect(page, "lighthouse"))?.x ?? 0).toBeGreaterThan(wordBefore.x + 10);
    await expect.poll(async () => {
      const stroke = await page.getByTestId("page-ink-stroke").boundingBox();
      const word = await textRect(page, "lighthouse");
      if (!stroke || !word) return false;
      return Math.abs(stroke.x - strokeBefore.x - (word.x - wordBefore.x)) < 6;
    }).toBe(true);
  });
}

test("deleting the paragraph under a word-anchored underline doesn't re-save it over the next paragraph", async ({ page, request, vault }) => {
  const title = "Deleted paragraph ink";
  await vault.seed([{ title, content: THREE_LINES }]);
  await openPage(page, title);
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await underlineWord(page, layer, "lighthouse");
  await expect.poll(async () => (await inkOf(request, title)).ink.strokes[0]?.range?.from).toEqual(expect.any(Number));
  const anchor = (await inkOf(request, title)).ink.strokes[0]?.range;
  expect(anchor?.blockText).toContain("lighthouse");

  // Empty the marked paragraph, then delete it: the next paragraph moves up.
  await page.keyboard.press("Escape");
  await wordSelection(page, "The harbour", "caret");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("editor-content")).not.toContainText("lighthouse");
  await expect(page.getByTestId("editor-content")).toContainText("Omega line three stays.");

  // The ink file still names the old words, never the empty block or the next
  // paragraph's text. Wait past the save debounce, so a bad re-save would land.
  await page.waitForTimeout(800);
  const saved = (await inkOf(request, title)).ink.strokes[0]?.range;
  expect(saved?.blockText).toBe(anchor?.blockText);
  expect(saved?.text).toBe("lighthouse");
  expect(saved?.blockText).not.toContain("Omega");

  // The stroke is kept (orphaned at its last position), also after a reload.
  await page.reload();
  await readyLayer(page);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  const after = (await inkOf(request, title)).ink.strokes[0]?.range;
  expect(after?.blockText).toBe(anchor?.blockText);
  expect(after?.blockText).not.toContain("Omega");
});

/**
 * @opus-editor's regression on 828e9c15: a block with nested elements (a list
 * item, a quote, a callout) also returned its `<li>`/`<p>` box as a "line", so
 * an underline under the last line saved the middle line's text instead.
 * Line boxes now come from text nodes only.
 */
const WRAPPED_LINE =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen omega";
const WRAPPED_BLOCKS = [
  { kind: "list item", content: `- ${WRAPPED_LINE}\n` },
  { kind: "quote", content: `> ${WRAPPED_LINE}\n` },
  { kind: "callout", content: `> [!note] Note\n> ${WRAPPED_LINE}\n` },
];

for (const block of WRAPPED_BLOCKS) {
  for (const below of [4, 6] as const) {
    test(`an underline ${below} px under the last line of a ${block.kind} saves its word`, async ({ page, request, vault }) => {
      const title = `Ink ${block.kind} ${below}`;
      await page.setViewportSize({ width: 520, height: 720 });
      await vault.seed([{ title, content: block.content }]);
      await openPage(page, title);
      const layer = await readyLayer(page);
      await page.getByTestId("page-ink-pen").click();
      const word = await textRect(page, "omega");
      if (!word) throw new Error("no omega");
      const y = word.y + word.height + below;
      await page.mouse.move(word.x + 2, y);
      await page.mouse.down();
      for (let i = 0; i <= 16; i += 1) await page.mouse.move(word.x + 2 + (word.width - 4) * (i / 16), y);
      await page.mouse.up();

      await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
      await expect.poll(async () => (await inkOf(request, title)).ink.strokes[0]?.range?.text).toBe("omega");
    });
  }
}

test("#fw5rrgsd: a drawing erased by accident comes back with Restore drawings in History", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Ink history", content: "Draw here.\n" }]);
  await openPage(page, "Ink history");
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await draw(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Ink history")).ink.strokes.length).toBe(1);

  // Erase the stroke: the previous drawing is kept as an ink version.
  await page.getByTestId("page-ink-eraser").click();
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.click(box.x + 40, box.y + 40);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);
  await expect.poll(async () => (await inkOf(request, "Ink history")).ink.strokes).toEqual([]);

  await page.keyboard.press("Escape");
  if (!(await page.getByTestId("page-item-Ink history").isVisible())) await page.getByTestId("sidebar-toggle").click();
  await page.getByTestId("page-item-Ink history").hover();
  await page.getByTestId("page-menu-button-Ink history").click();
  await page.getByTestId("page-history-Ink history").click();
  const dialog = page.getByTestId("history-dialog");
  await expect(dialog.getByTestId("history-ink-item")).toHaveCount(1);
  await dialog.getByTestId("history-ink-restore").first().click();
  await expect(dialog.getByTestId("history-status")).toContainText("Drawings restored");
  await page.getByTestId("history-close").click();
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect.poll(async () => (await inkOf(request, "Ink history")).ink.strokes.length).toBe(1);
});
