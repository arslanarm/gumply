import { readFileSync } from "node:fs";
import path from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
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

async function inkOf(request: APIRequestContext, id: string) {
  const response = await request.get(`${API_URL}/api/ink/${enc(id)}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as { ink: { strokes: Array<{ color?: string; width: number }> } };
}

test("a pen stroke over a note survives a reload, and the note stays Markdown", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Ink note", content: "Words to mark up.\n" }]);
  const notePath = path.join(E2E_VAULT, "Ink note.md");
  const before = readFileSync(notePath, "utf8");

  await openPage(page, "Ink note");
  await page.getByTestId("page-ink-pen").click();
  await page.getByTestId("page-ink-color-1").click();
  await page.getByTestId("page-ink-width-8").click();

  const layer = page.getByTestId("page-ink-layer");
  await layer.waitFor({ state: "visible" });
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  const start = { x: box.x + 40, y: box.y + 40 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(start.x + i * 8, start.y + Math.sin(i / 3) * 20);
  await page.mouse.up();

  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "1");
  await expect.poll(async () => (await inkOf(request, "Ink note")).ink.strokes).toMatchObject([{ color: "1", width: 8 }]);

  await page.reload();
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "1");
  expect(readFileSync(notePath, "utf8")).toBe(before);
});

test("the eraser removes a whole stroke and the change is saved", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Erase me", content: "Some words.\n" }]);
  await openPage(page, "Erase me");
  await page.getByTestId("page-ink-pen").click();
  const layer = page.getByTestId("page-ink-layer");
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  for (let i = 0; i <= 10; i += 1) await page.mouse.move(box.x + 40 + i * 8, box.y + 40);
  await page.mouse.up();
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);

  await page.getByTestId("page-ink-eraser").click();
  await page.mouse.click(box.x + 70, box.y + 40);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(0);
  await expect.poll(async () => (await inkOf(request, "Erase me")).ink.strokes).toEqual([]);
});
