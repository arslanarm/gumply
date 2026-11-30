import { expect, test, type Page } from "@playwright/test";

/**
 * #u5biwz4b: the Pen's colour and width picker. Pick red and the thick width,
 * draw, reload the lab (which keeps the board in localStorage), and the stroke
 * is still red and thick.
 */
const lab = (reset: boolean) => `/board-lab.html?id=pen-colour${reset ? "&reset=1" : ""}&theme=light`;

async function open(page: Page, reset: boolean): Promise<void> {
  await page.goto(lab(reset));
  await expect(page.getByTestId("board-toolbar")).toBeVisible();
}

async function draw(page: Page): Promise<void> {
  await page.mouse.move(300, 600);
  await page.mouse.down();
  for (let i = 0; i <= 20; i += 1) await page.mouse.move(300 + i * 10, 600 + Math.sin(i / 3) * 25);
  await page.mouse.up();
}

async function inkNode(page: Page) {
  return page.evaluate(() => {
    const board = (window as unknown as { __board: { get: () => { nodes: Array<{ color?: string; gumply?: { kind?: string; width?: number } }> } } }).__board.get();
    return board.nodes.find((node) => node.gumply?.kind === "ink");
  });
}

const saves = (page: Page) => page.evaluate(() => (window as unknown as { __board: { saves: number } }).__board.saves);

test("a pen stroke keeps its colour and width after a reload", async ({ page }) => {
  await open(page, true);
  await page.keyboard.press("p");

  const menu = page.getByTestId("board-pen-menu");
  await menu.waitFor({ state: "visible" });
  await menu.getByTestId("board-color-1").click();
  await menu.getByTestId("board-pen-width-8").click();
  await expect(menu.getByTestId("board-pen-width-8")).toHaveAttribute("aria-pressed", "true");

  const savesBefore = await saves(page);
  await draw(page);
  // Both reads race the lab's render + localStorage write, so poll instead of reading once.
  await expect.poll(() => inkNode(page)).toMatchObject({ color: "1", gumply: { width: 8 } });
  await expect.poll(() => saves(page)).toBeGreaterThan(savesBefore);

  await open(page, false);
  await expect.poll(() => inkNode(page)).toMatchObject({ color: "1", gumply: { width: 8 } });

  // The choice is remembered for the next stroke too.
  await page.keyboard.press("p");
  await expect(page.getByTestId("board-pen-menu").getByTestId("board-color-1")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("board-pen-menu").getByTestId("board-pen-width-8")).toHaveAttribute("aria-pressed", "true");
});
