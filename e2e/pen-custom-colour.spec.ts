import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { API_URL } from "./support/env";

/**
 * #yydg5ysh: the Pen's custom colour. Pick a hex, draw, reload: the stroke
 * keeps the hex and the recent swatch is still there. Pages and boards share
 * the remembered pen preference.
 */

const enc = encodeURIComponent;

async function setColor(input: ReturnType<Page["getByTestId"]>, hex: string) {
  await input.evaluate((element, value) => {
    const field = element as HTMLInputElement;
    // The native setter, so React's value tracker does not drop the change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }, hex);
}

/** A picker drag: many `input` steps, then one committed `change`. */
async function slideColor(input: ReturnType<Page["getByTestId"]>, previews: string[], commit: string) {
  await input.evaluate((element, { steps, final }) => {
    const field = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    for (const value of steps) {
      setter?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    setter?.call(field, final);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }, { steps: previews, final: commit });
}

async function readyLayer(page: Page) {
  const layer = page.getByTestId("page-ink-layer");
  await layer.waitFor({ state: "visible" });
  await expect(layer).toHaveAttribute("data-loaded", "true");
  return layer;
}

async function drawOnLayer(page: Page, layer: Awaited<ReturnType<typeof readyLayer>>) {
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(box.x + 40 + i * 8, box.y + 40 + Math.sin(i / 3) * 20);
  await page.mouse.up();
}

test("a page pen keeps a custom colour and its recent swatch after a reload", async ({ page, request, vault }) => {
  await vault.seed([{ title: "Custom ink", content: "A line to draw over.\n" }]);
  await page.goto(`/#/${enc("Custom ink")}`);
  await expect(page.getByTestId("editor-content")).toBeVisible();
  const layer = await readyLayer(page);

  await page.getByTestId("page-ink-pen").click();
  // A picker drag fires many `input`s; only the final commit may add a recent colour.
  await slideColor(page.getByTestId("page-ink-custom"), ["#111111", "#222222", "#333333"], "#12AB34");
  const recent = page.getByTestId("page-ink-color-#12ab34");
  await expect(recent).toBeVisible();
  await expect(recent).toHaveAttribute("aria-pressed", "true");
  await expect(recent).toHaveAccessibleName("Custom colour #12ab34");
  await expect(page.locator('[data-testid^="page-ink-color-#"]')).toHaveCount(1);

  await drawOnLayer(page, layer);
  await expect(page.getByTestId("page-ink-stroke")).toHaveCount(1);
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "#12ab34");
  await expect
    .poll(async () => {
      const response = await request.get(`${API_URL}/api/ink/${enc("Custom ink")}`);
      return ((await response.json()) as { ink: { strokes: Array<{ color?: string }> } }).ink.strokes.map((stroke) => stroke.color);
    })
    .toEqual(["#12ab34"]);

  await page.reload();
  await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  // The colour and the recent list were remembered together.
  await expect(page.getByTestId("page-ink-color-#12ab34")).toBeVisible();
  await expect(page.getByTestId("page-ink-color-#12ab34")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("page-ink-stroke")).toHaveAttribute("data-color", "#12ab34");
});

test("a very dark custom hex stays visible in dark theme", async ({ page, vault }) => {
  await vault.seed([{ title: "Dark ink", content: "A dark mark.\n" }]);
  await page.goto(`/#/${enc("Dark ink")}`);
  await expect(page.getByTestId("editor-content")).toBeVisible();
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await setColor(page.getByTestId("page-ink-custom"), "#000000");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await drawOnLayer(page, layer);
  const stroke = page.getByTestId("page-ink-stroke");
  await expect(stroke).toHaveClass(/is-custom-dark/);
  // The stored hex is unchanged; the halo is display only.
  await expect(stroke).toHaveAttribute("data-color", "#000000");
  const filter = await stroke.evaluate((element) => getComputedStyle(element).filter);
  expect(filter).not.toBe("none");
});

test("only an extreme light hex gets the halo in light theme", async ({ page, vault }) => {
  await vault.seed([{ title: "Light ink", content: "A light mark.\n" }]);
  await page.goto(`/#/${enc("Light ink")}`);
  await expect(page.getByTestId("editor-content")).toBeVisible();
  const layer = await readyLayer(page);
  await page.getByTestId("page-ink-pen").click();
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });

  // A mid-tone custom colour is drawn exactly as chosen, like a preset.
  await setColor(page.getByTestId("page-ink-custom"), "#12ab34");
  await drawOnLayer(page, layer);
  const mid = page.getByTestId("page-ink-stroke").first();
  await expect(mid).toHaveClass("page-ink-stroke");
  await expect(mid).not.toHaveClass(/is-custom/);
  expect(await mid.evaluate((element) => getComputedStyle(element).filter)).toBe("none");

  // A near-white custom colour needs the dark halo to stay visible.
  await setColor(page.getByTestId("page-ink-custom"), "#fafafa");
  const box = await layer.boundingBox();
  if (!box) throw new Error("no ink layer");
  await page.mouse.move(box.x + 40, box.y + 140);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(box.x + 40 + i * 8, box.y + 140 + Math.sin(i / 3) * 20);
  await page.mouse.up();
  const light = page.getByTestId("page-ink-stroke").nth(1);
  await expect(light).toHaveClass(/is-custom-light/);
  expect(await light.evaluate((element) => getComputedStyle(element).filter)).not.toBe("none");
});

const lab = (reset: boolean) => `/board-lab.html?id=pen-custom-colour${reset ? "&reset=1" : ""}&theme=light`;

async function boardInk(page: Page) {
  return page.evaluate(() => {
    const board = (window as unknown as { __board: { get: () => { nodes: Array<{ color?: string; gumply?: { kind?: string } }> } } }).__board.get();
    return board.nodes.find((node) => node.gumply?.kind === "ink");
  });
}

test("a board pen draws a custom hex and keeps it as a recent swatch", async ({ page }) => {
  await page.goto(lab(true));
  await expect(page.getByTestId("board-toolbar")).toBeVisible();
  await page.keyboard.press("p");

  const menu = page.getByTestId("board-pen-menu");
  await menu.waitFor({ state: "visible" });
  await setColor(menu.getByTestId("board-pen-custom"), "#12AB34");
  await expect(menu.getByTestId("board-color-#12ab34")).toBeVisible();
  await expect(menu.getByTestId("board-color-#12ab34")).toHaveAttribute("aria-pressed", "true");

  await page.mouse.move(300, 600);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(300 + i * 10, 600 + Math.sin(i / 3) * 25);
  await page.mouse.up();
  await expect.poll(() => boardInk(page)).toMatchObject({ color: "#12ab34" });

  await page.goto(lab(false));
  await expect(page.getByTestId("board-toolbar")).toBeVisible();
  await page.keyboard.press("p");
  await expect(page.getByTestId("board-pen-menu").getByTestId("board-color-#12ab34")).toBeVisible();
  await expect(page.getByTestId("board-pen-menu").getByTestId("board-color-#12ab34")).toHaveAttribute("aria-pressed", "true");
  expect(await boardInk(page)).toMatchObject({ color: "#12ab34" });
});
