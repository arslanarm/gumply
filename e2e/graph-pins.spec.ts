import { renameSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #9ig2rdw5 (@plony): a graph you arrange by hand. A page dragged on the global graph stays where it's dropped
 * (pinned, kept across a reload); with "Keep dragged pages where I drop them" off it drifts back; right-click (or
 * Shift+F10) opens the page's menu to unpin it; Unpin all and Reset layout each have an Undo; P pins the focused page
 * on any layout. Synthetic vault.
 */

const seed = (vault: { seed: (pages: Array<{ title: string; content?: string }>) => Promise<unknown> }) =>
  vault.seed([
    { title: 'Hub', content: 'See [[Alpha]], [[Beta]], [[Gamma]] and [[Delta]].' },
    { title: 'Alpha', content: 'Back to [[Hub]].' },
    { title: 'Beta', content: 'Back to [[Hub]] and [[Alpha]].' },
    { title: 'Gamma', content: 'Back to [[Hub]].' },
    { title: 'Delta', content: 'Back to [[Hub]].' },
  ]);

type Probe = { nodes: () => Array<{ id: string; x: number; y: number }> };
/** A page's centre on screen (page px). */
async function at(page: Page, id: string) {
  return page.evaluate((wanted) => {
    const box = document.querySelector('[data-testid="graph-canvas"]')!.getBoundingClientRect();
    const node = (window as unknown as { __gumplyGraphs: Record<string, Probe> }).__gumplyGraphs['graph-canvas']!.nodes().find((n) => n.id === wanted)!;
    return { x: box.x + node.x, y: box.y + node.y };
  }, id);
}

async function openGraph(page: Page) {
  await page.goto('/#graph');
  const canvas = page.getByTestId('graph-canvas');
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  return canvas;
}

async function drag(page: Page, id: string, to: { x: number; y: number }) {
  const from = await at(page, id);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i += 1) await page.mouse.move(from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12);
  await page.mouse.up();
}

async function openForces(page: Page) {
  await page.getByTestId('graph-panel-toggle').click();
  await page.getByTestId('graph-forces-toggle').click();
}

test('#9ig2rdw5: a dragged page stays where it is dropped, with a pin, and still there after a reload', async ({ page, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  const target = { x: box.x + box.width * 0.15, y: box.y + box.height * 0.2 };
  await drag(page, 'Gamma', target);
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  const settled = await at(page, 'Gamma');
  expect(Math.hypot(settled.x - target.x, settled.y - target.y)).toBeLessThan(3);

  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);

  await page.reload();
  await openGraph(page);
  const back = await at(page, 'Gamma');
  // The camera fits again after a reload: compare where it sits relative to the others, not on screen.
  const hub = await at(page, 'Hub');
  expect(back.x).toBeLessThan(hub.x);
  expect(back.y).toBeLessThan(hub.y);
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);
});

test('#9ig2rdw5: with "Keep dragged pages where I drop them" off, a dropped page drifts back', async ({ page, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  await openForces(page);
  const keep = page.getByTestId('graph-pin-on-drop');
  await expect(keep).toBeChecked();
  await keep.click();
  await expect(keep).not.toBeChecked();
  await page.getByTestId('graph-panel-toggle').click();

  const box = (await canvas.boundingBox())!;
  const target = { x: box.x + box.width * 0.1, y: box.y + box.height * 0.15 };
  await drag(page, 'Gamma', target);
  // A pinned drop holds within 3 px (the case above); this one is let go and pulled back in (~20 px here). Polled:
  // right after the release the engine may still read "stopped" from before it, with nothing moved yet.
  await expect
    .poll(async () => {
      const now = await at(page, 'Gamma');
      return Math.hypot(now.x - target.x, now.y - target.y);
    }, { timeout: 10_000 })
    .toBeGreaterThan(8);
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText('No pages pinned');
});

test('#9ig2rdw5: right-click unpins; Unpin all and Reset layout each undo', async ({ page, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'Gamma', { x: box.x + box.width * 0.15, y: box.y + box.height * 0.2 });
  await drag(page, 'Delta', { x: box.x + box.width * 0.85, y: box.y + box.height * 0.2 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });

  // Right-click on a pinned page: its menu, Unpin.
  const gamma = await at(page, 'Gamma');
  await page.mouse.click(gamma.x, gamma.y, { button: 'right' });
  const menu = page.getByTestId('graph-node-menu');
  await expect(menu).toBeVisible();
  await expect(page.getByTestId('graph-node-menu-open')).toBeFocused();
  await page.getByTestId('graph-node-menu-pin').click();
  await expect(menu).toHaveCount(0);
  await openForces(page);
  const count = page.getByTestId('graph-pins-count');
  await expect(count).toHaveText(/^1 page pinned/);

  // Unpin all, then Undo.
  await page.getByTestId('graph-unpin-all').click();
  await expect(count).toHaveText('No pages pinned');
  await expect(page.getByTestId('undo-toast')).toContainText('1 page unpinned');
  await page.getByTestId('undo-delete').click();
  await expect(count).toHaveText(/^1 page pinned/);

  // Reset layout, then Undo.
  await page.getByTestId('graph-layout-reset').click();
  await expect(count).toHaveText('No pages pinned');
  await expect(page.getByTestId('undo-toast')).toContainText('Layout reset');
  await page.getByTestId('undo-delete').click();
  await expect(count).toHaveText(/^1 page pinned/);
});

test('#9ig2rdw5: P pins the focused page (a ru «з» too) and says so; Shift+F10 opens its menu; Escape hands focus back', async ({ page, vault }) => {
  await seed(vault);
  await page.goto('/#/Hub');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  await page.getByTestId('graph-zoom-in').focus();
  await page.keyboard.press('Tab');
  await expect(canvas).toHaveAttribute('data-graph-focused', 'Hub');
  const spoken = page.getByTestId('graph-canvas-spoken');

  // «з» is on the P key of a ru layout.
  await canvas.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'з', code: 'KeyP', bubbles: true, cancelable: true }));
  });
  await expect(spoken).toHaveText('Hub pinned');
  // Leave and come back by keyboard: the read-out names the pin.
  await page.keyboard.press('Escape');
  await page.getByTestId('graph-zoom-in').focus();
  await page.keyboard.press('Tab');
  await expect(canvas).toHaveAttribute('data-graph-focused', 'Hub');
  await expect(spoken).toHaveText(/^Hub, pinned, /);

  await page.keyboard.press('Shift+F10');
  await expect(page.getByTestId('graph-node-menu')).toBeVisible();
  await expect(page.getByTestId('graph-node-menu-pin')).toHaveText('Unpin');
  await expect(page.getByTestId('graph-node-menu-open')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('graph-node-menu')).toHaveCount(0);
  await expect(canvas).toBeFocused();

  // P again unpins.
  await page.keyboard.press('p');
  await expect(spoken).toHaveText('Hub unpinned');
  await expect(canvas).toHaveAttribute('data-graph-focused', 'Hub');
});

test('#kb4dwzxq: a pin in one tab appears in another tab of the same vault, without a reload', async ({ page, context, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const other = await context.newPage();
  try {
    await other.goto('/#graph');
    const otherCanvas = other.getByTestId('graph-canvas');
    await expect(otherCanvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
    await openForces(other);
    await expect(other.getByTestId('graph-pins-count')).toHaveText('No pages pinned');

    // Pin on the first tab: the BroadcastChannel/its saved storage reach the second.
    const box = (await canvas.boundingBox())!;
    await drag(page, 'Gamma', { x: box.x + box.width * 0.15, y: box.y + box.height * 0.2 });
    await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
    await openForces(page);
    await expect(other.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/, { timeout: 10_000 });
    await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);

    const pinnedIds = () =>
      page.evaluate(() => {
        const ids: string[] = [];
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i)!;
          if (!key.startsWith('gumply:graph-pins:')) continue;
          const data = JSON.parse(window.localStorage.getItem(key) ?? '{}') as { pins?: Record<string, unknown> };
          ids.push(...Object.keys(data.pins ?? {}));
        }
        return ids;
      });
    expect(await pinnedIds()).toEqual(['Gamma']);

    // An outside rename is carried by one tab's feed; the other must get the carry too,
    // not keep the old id and prune it (which would overwrite the saved pin).
    renameSync(path.join(E2E_VAULT, 'Gamma.md'), path.join(E2E_VAULT, 'Gamma synced.md'));
    await expect.poll(pinnedIds, { timeout: 20_000 }).toEqual(['Gamma synced']);
    await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);
    await expect(other.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);

    // Unpin there: the first tab follows, and no echo loop keeps re-pinning it.
    await other.getByTestId('graph-unpin-all').click();
    await expect(other.getByTestId('graph-pins-count')).toHaveText('No pages pinned');
    await page.waitForTimeout(500);
    await expect(page.getByTestId('graph-pins-count')).toHaveText('No pages pinned');
    await expect(other.getByTestId('graph-pins-count')).toHaveText('No pages pinned');
  } finally {
    await other.close();
  }
});

test('#g2zntfs8: a pin whose page is deleted is dropped quietly, not counted', async ({ page, vault, request }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'Gamma', { x: box.x + box.width * 0.15, y: box.y + box.height * 0.2 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  await openForces(page);
  const count = page.getByTestId('graph-pins-count');
  await expect(count).toHaveText(/^1 page pinned/);

  // Gamma is deleted (an outside delete or the app's own): its pin is orphaned.
  await api.deletePage(request, 'Gamma');
  await page.reload();
  await openGraph(page);
  await openForces(page);
  await expect(count).toHaveText('No pages pinned');
});

test('#h6pzsd34: a page renamed outside Gumply takes its pin along through the moves feed', async ({ page, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'Alpha', { x: box.x + box.width * 0.85, y: box.y + box.height * 0.2 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);

  const pinnedIds = () =>
    page.evaluate(() => {
      const ids: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i)!;
        if (!key.startsWith('gumply:graph-pins:')) continue;
        const data = JSON.parse(window.localStorage.getItem(key) ?? '{}') as { pins?: Record<string, unknown> };
        ids.push(...Object.keys(data.pins ?? {}));
      }
      return ids;
    });
  expect(await pinnedIds()).toEqual(['Alpha']);

  // Renamed outside Gumply (Obsidian, a file manager): the server's moves feed
  // carries the pin on the next page-list poll; nothing is left on the old id.
  renameSync(path.join(E2E_VAULT, 'Alpha.md'), path.join(E2E_VAULT, 'Alpha synced.md'));
  await expect.poll(pinnedIds, { timeout: 20_000 }).toEqual(['Alpha synced']);

  // The carried pin survives a reload as any other.
  await page.reload();
  await openGraph(page);
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);
});

test('#g2zntfs8 review: a pinned ghost (a page not created yet) survives a reload', async ({ page, vault }) => {
  await vault.seed([{ title: 'Hub', content: 'See [[Ghostly]].' }]);
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'ghost:ghostly', { x: box.x + box.width * 0.2, y: box.y + box.height * 0.25 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);

  await page.reload();
  await openGraph(page);
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText(/^1 page pinned/);
});

test('#94fgnj4c: the graph toolbar has one-click Unpin all (N), hidden with no pins; Undo restores them', async ({ page, vault }) => {
  await seed(vault);
  const canvas = await openGraph(page);
  const button = page.getByTestId('graph-unpin-all-toolbar');
  await expect(button).toHaveCount(0);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'Gamma', { x: box.x + box.width * 0.15, y: box.y + box.height * 0.2 });
  await drag(page, 'Delta', { x: box.x + box.width * 0.85, y: box.y + box.height * 0.2 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });

  await expect(button).toBeVisible();
  await expect(button).toHaveText(/\(2\)/);
  await expect(button).toHaveAccessibleName('Unpin all (2)');

  await button.click();
  await expect(button).toHaveCount(0);
  await expect(page.getByTestId('undo-toast')).toContainText('2 pages unpinned');
  await openForces(page);
  await expect(page.getByTestId('graph-pins-count')).toHaveText('No pages pinned');
  await page.getByTestId('undo-delete').click();
  await page.getByTestId('graph-panel-toggle').click();
  await expect(button).toBeVisible();
  await expect(button).toHaveText(/\(2\)/);
});

test('#94fgnj4c: at a narrow window the toolbar keeps the count and does not overflow', async ({ page, vault }) => {
  await seed(vault);
  await page.setViewportSize({ width: 800, height: 700 });
  const canvas = await openGraph(page);
  const box = (await canvas.boundingBox())!;
  await drag(page, 'Gamma', { x: box.x + box.width * 0.2, y: box.y + box.height * 0.2 });
  await drag(page, 'Delta', { x: box.x + box.width * 0.8, y: box.y + box.height * 0.2 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  const button = page.getByTestId('graph-unpin-all-toolbar');
  await expect(button).toBeVisible();
  await expect(button).toHaveText(/\(2\)/);
  // Only the pin icon and count are shown at any width (the label is in the aria-label/tooltip).
  await expect(page.locator('.graph-unpin-label')).toHaveCount(0);
  const within = await button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= window.innerWidth;
  });
  expect(within).toBe(true);
});


for (const language of ['en', 'ru'] as const) {
  for (const width of [400, 600, 901, 1000]) {
    test(`#94fgnj4c: at ${width} px (${language}) the header and toolbar fit, with and without filter text`, async ({ page, vault }) => {
      await page.addInitScript((lang) => window.localStorage.setItem('gumply:language', lang), language);
      await seed(vault);
      await page.setViewportSize({ width, height: 700 });
      const canvas = await openGraph(page);
      const box = (await canvas.boundingBox())!;
      await drag(page, 'Gamma', { x: box.x + box.width * 0.2, y: box.y + box.height * 0.2 });
      await drag(page, 'Delta', { x: box.x + box.width * 0.8, y: box.y + box.height * 0.2 });
      await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
      await expect(page.getByTestId('graph-unpin-all-toolbar')).toBeVisible();

      const headerHeight = () =>
        page.locator('.graph-header').evaluate((header) => header.getBoundingClientRect().height);
      const heightBeforeFilter = await headerHeight();
      const fits = () =>
        page.evaluate(() => {
          const header = document.querySelector<HTMLElement>('.graph-header')!;
          const toolbar = document.querySelector<HTMLElement>('.graph-toolbar')!;
          const outside = [...toolbar.children]
            .map((child) => child.getBoundingClientRect().right)
            .filter((right) => right > window.innerWidth + 1);
          return { headerOverflow: header.scrollWidth - header.clientWidth, outside };
        });
      expect(await fits()).toEqual({ headerOverflow: 0, outside: [] });

      await page.getByTestId('graph-filter').fill('a');
      await expect(page.getByTestId('graph-show-rest')).toBeVisible();
      expect(await fits()).toEqual({ headerOverflow: 0, outside: [] });
      // Above the stacked breakpoint the filter shrinks before the toolbar wraps: no height jump
      // (which would shrink the graph canvas by ~50 px while typing).
      if (width >= 901) expect(await headerHeight()).toBe(heightBeforeFilter);
    });
  }
}
