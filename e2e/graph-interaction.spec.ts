import type { Page } from '@playwright/test';
import type { NewPage } from './support/api';
import { test, expect } from './fixtures';

/**
 * #74jpajdy: graph nodes must be easy to grab and the graph must react without
 * lag (owner: "the graph lags, nodes are hard to grab/drag").
 *
 * Node positions come from the dev-only probe `window.__gumplyGraphs[testId]`
 * (GraphCanvas, `import.meta.env.DEV`), in canvas CSS px. Runs in Chromium and
 * Firefox (see the `firefox` project in playwright.config.ts).
 */

const CANVAS = 'graph-canvas';

interface ProbeNode {
  id: string;
  x: number;
  y: number;
  r: number;
}

function fixture(): NewPage[] {
  const pad = (value: number) => String(value).padStart(2, '0');
  const pages: NewPage[] = Array.from({ length: 12 }, (_, index) => {
    const title = `Node ${pad(index)}`;
    const links = [`[[Node ${pad((index + 1) % 12)}]]`, `[[Node ${pad((index + 5) % 12)}]]`];
    if (index === 0) links.push('[[Future Topic]]');
    return { title, content: `# ${title}\n\nRelated: ${links.join(' · ')}\n` };
  });
  // No links: drawn with the smallest radius (4 px), the hardest to grab before.
  pages.push({ title: 'Loner', content: 'No links here.' });
  return pages;
}

async function openGraph(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId(CANVAS);
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
  // Under load the 4 s fallback can mark the view ready before the physics
  // stops; the engine-stop fit would then land in the middle of a test.
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
  await waitForStill(page);
}

async function probeNodes(page: Page, testId = CANVAS): Promise<ProbeNode[]> {
  return page.evaluate(
    (id) =>
      (
        window as unknown as { __gumplyGraphs: Record<string, { nodes: () => ProbeNode[] }> }
      ).__gumplyGraphs[id]!.nodes(),
    testId,
  );
}

async function probeZoom(page: Page): Promise<number> {
  return page.evaluate(
    (id) =>
      (window as unknown as { __gumplyGraphs: Record<string, { zoom: () => number }> })
        .__gumplyGraphs[id]!.zoom(),
    CANVAS,
  );
}

/**
 * Wait until the layout and the fit tween have stopped moving: positions read
 * twice in a row agree. A fixed sleep after `data-graph-ready` was flaky on a
 * loaded machine (the 300 ms fit tween could still be running).
 */
async function waitForStill(page: Page, testId = CANVAS): Promise<void> {
  let previous: ProbeNode[] = [];
  let stableReads = 0;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const current = await probeNodes(page, testId);
    const moved = current.some((node) => {
      const before = previous.find((p) => p.id === node.id);
      return !before || Math.hypot(node.x - before.x, node.y - before.y) > 0.5;
    });
    stableReads = moved || current.length === 0 ? 0 : stableReads + 1;
    if (stableReads >= 2) return;
    previous = current;
    await page.waitForTimeout(150);
  }
  throw new Error(`graph ${testId} never stopped moving`);
}

async function nodeByTitle(page: Page, title: string): Promise<ProbeNode> {
  const pages = await page.request.get(`/api/pages`).then((response) => response.json());
  const meta = (pages as Array<{ id: string; title: string }>).find((p) => p.title === title);
  const ghostId = `ghost:${title.toLowerCase()}`;
  const nodes = await probeNodes(page);
  const node = nodes.find((n) => n.id === meta?.id) ?? nodes.find((n) => n.id.toLowerCase() === ghostId);
  if (!node) throw new Error(`no graph node for ${title}: ${nodes.map((n) => n.id).join(', ')}`);
  return node;
}

async function canvasOrigin(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId(CANVAS).boundingBox();
  if (!box) throw new Error('graph canvas has no box');
  return { x: box.x, y: box.y };
}

test.describe('graph interaction (#74jpajdy)', () => {
  test('a small node can be grabbed off-centre and dragged, without the camera jumping', async ({
    page,
    vault,
  }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const origin = await canvasOrigin(page);
    const loner = await nodeByTitle(page, 'Loner');
    expect(loner.r).toBeLessThanOrEqual(4.5);
    const before = await probeNodes(page);

    const zoomBefore = await probeZoom(page);
    const fitBefore = await page.getByTestId(CANVAS).getAttribute('data-graph-fit');

    // 11 px from the centre of a 4 px node: outside the old 9 px hit area.
    const start = { x: origin.x + loner.x + 11, y: origin.y + loner.y };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) {
      await page.mouse.move(start.x + step * 10, start.y + step * 6);
    }
    const during = await nodeByTitle(page, 'Loner');
    // The node follows the pointer and keeps the grab offset (no snap).
    expect(Math.abs(during.x - (loner.x + 80))).toBeLessThan(3);
    expect(Math.abs(during.y - (loner.y + 48))).toBeLessThan(3);
    // …and it was a node drag, not a pan: the rest of the graph stayed put.
    const others = (await probeNodes(page)).filter((n) => n.id !== during.id);
    const shifts = others
      .map((n) => {
        const old = before.find((b) => b.id === n.id)!;
        return Math.hypot(n.x - old.x, n.y - old.y);
      })
      .sort((a, b) => a - b);
    expect(shifts[Math.floor(shifts.length / 2)]).toBeLessThan(15);
    await page.mouse.up();

    // After the layout settles the camera stays where the user left it.
    await page.waitForTimeout(3000);
    expect(Math.abs((await probeZoom(page)) - zoomBefore)).toBeLessThan(0.001);
    await expect(page.getByTestId(CANVAS)).toHaveAttribute('data-graph-fit', fitBefore ?? '');
    // A drag is not a click: we are still on the graph.
    await expect(page.getByTestId(CANVAS)).toBeVisible();
  });

  test('hover responds right after zooming and shows the tooltip', async ({ page, vault }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const origin = await canvasOrigin(page);
    const box = await page.getByTestId(CANVAS).boundingBox();

    await page.mouse.move(origin.x + box!.width / 2, origin.y + box!.height / 2);
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(80);

    const target = await nodeByTitle(page, 'Node 03');
    await page.mouse.move(origin.x + target.x, origin.y + target.y);
    const tooltip = page.locator('.graph-tooltip');
    // Picking uses live positions: no waiting for a stale hit canvas.
    await expect(tooltip).toBeVisible({ timeout: 300 });
    // #t25yqzpj: the tooltip names the page (bold) and then its details,
    // and sits above the pointer so it doesn't cover the label.
    await expect(tooltip.locator('.graph-tooltip-title')).toHaveText('Node 03');
    await expect(tooltip.locator('.graph-tooltip-detail')).toHaveText(/^\d+ links?$/);
    const tipBox = (await tooltip.boundingBox())!;
    expect(tipBox.y + tipBox.height).toBeLessThan(origin.y + target.y);

    // #t25yqzpj: a ghost names itself too, then says it isn't created yet.
    const ghost = await nodeByTitle(page, 'Future Topic');
    await page.mouse.move(origin.x + ghost.x, origin.y + ghost.y);
    await expect(tooltip.locator('.graph-tooltip-title')).toHaveText('Future Topic');
    await expect(tooltip.locator('.graph-tooltip-detail')).toContainText('Not created yet');

    await page.mouse.move(origin.x + 4, origin.y + 4);
    await expect(tooltip).toBeHidden();
  });

  test('clicking a node opens the page; clicking a ghost creates it', async ({ page, vault }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const origin = await canvasOrigin(page);

    const node = await nodeByTitle(page, 'Node 05');
    await page.mouse.click(origin.x + node.x + 5, origin.y + node.y + 3);
    await expect(page.getByTestId('page-title').first()).toContainText('Node 05');

    await page.getByTestId('sidebar-graph').click();
    await expect(page.getByTestId(CANVAS)).toHaveAttribute('data-graph-ready', 'true', {
      timeout: 15_000,
    });
    await waitForStill(page);
    const ghost = await nodeByTitle(page, 'Future Topic');
    await page.mouse.click(origin.x + ghost.x, origin.y + ghost.y);
    await expect(page.getByTestId('page-title').first()).toContainText('Future Topic');
  });

  test('a pan started while the view is still fitting keeps the camera where the user left it', async ({
    page,
    vault,
  }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const origin = await canvasOrigin(page);
    const box = (await page.getByTestId(CANVAS).boundingBox())!;
    await page.getByTestId('graph-zoom-in').click();
    await waitForStill(page);
    const zoomed = await probeNodes(page);
    let spot: { x: number; y: number } | null = null;
    for (let y = 40; y < box.height - 40 && !spot; y += 20) {
      for (let x = 40; x < box.width - 140 && !spot; x += 20) {
        if (zoomed.every((n) => Math.hypot(n.x - x, n.y - y) > 40)) spot = { x, y };
      }
    }
    expect(spot).not.toBeNull();

    // Fit animates the camera for 300 ms; grab the background right away.
    await page.getByTestId('graph-fit').click();
    await page.mouse.move(origin.x + spot!.x, origin.y + spot!.y);
    await page.mouse.down();
    for (let step = 1; step <= 4; step += 1) {
      await page.mouse.move(origin.x + spot!.x + step * 15, origin.y + spot!.y + step * 8);
    }
    await page.mouse.up();
    const released = await probeNodes(page);
    await page.waitForTimeout(700);
    const later = await probeNodes(page);
    // Before the fix, force-graph's fit tween kept running and snapped the
    // camera back after the user let go.
    for (const node of later) {
      const then = released.find((n) => n.id === node.id)!;
      expect(Math.hypot(node.x - then.x, node.y - then.y)).toBeLessThan(2);
    }
  });

  test('dragging empty canvas pans the view instead of moving a node', async ({ page, vault }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const origin = await canvasOrigin(page);
    const box = (await page.getByTestId(CANVAS).boundingBox())!;
    const before = await probeNodes(page);

    // A spot at least 40 px away from every node.
    let spot: { x: number; y: number } | null = null;
    for (let y = 40; y < box.height - 40 && !spot; y += 20) {
      for (let x = 40; x < box.width - 140 && !spot; x += 20) {
        if (before.every((n) => Math.hypot(n.x - x, n.y - y) > 40)) spot = { x, y };
      }
    }
    expect(spot).not.toBeNull();

    await page.mouse.move(origin.x + spot!.x, origin.y + spot!.y);
    await page.mouse.down();
    for (let step = 1; step <= 6; step += 1) {
      await page.mouse.move(origin.x + spot!.x + step * 10, origin.y + spot!.y + step * 5);
    }
    await page.mouse.up();
    await page.waitForTimeout(100);

    const after = await probeNodes(page);
    // Every node shifted with the camera by the same amount (a pan, not a node drag).
    const shifts = after.map((n) => {
      const old = before.find((b) => b.id === n.id)!;
      return { dx: n.x - old.x, dy: n.y - old.y };
    });
    // Compare with the median shift: on a loaded machine the cooling layout can
    // still drift a little during a slow drag, but a dragged node would stand
    // far apart from the rest.
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    const panX = median(shifts.map((s) => s.dx));
    const panY = median(shifts.map((s) => s.dy));
    expect(Math.abs(panX - 60)).toBeLessThan(8);
    expect(Math.abs(panY - 30)).toBeLessThan(8);
    for (const shift of shifts) {
      expect(Math.hypot(shift.dx - panX, shift.dy - panY)).toBeLessThan(6);
    }
  });
});

test.describe('graph polish (#z5abndiz)', () => {
  test('local graph keeps the current page in the middle with every label inside', async ({
    page,
    vault,
  }) => {
    const [welcome] = await vault.seed([
      {
        title: 'Welcome',
        content: 'See [[Getting started]], [[Graph view]], [[Obsidian note]] and [[Open only]].',
      },
      { title: 'Getting started', content: 'Back to [[Welcome]] and [[Graph view]].' },
      { title: 'Graph view', content: 'Graph.' },
      { title: 'Obsidian note', content: 'Note.' },
      { title: 'Open only', content: 'Open.' },
    ]);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.getByTestId(`page-item-${welcome!.id}`).click();
    await page.getByTestId('local-graph-toggle').click();
    const local = page.getByTestId('local-graph-canvas');
    await expect(local).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
    await waitForStill(page, 'local-graph-canvas');

    const box = (await local.boundingBox())!;
    const nodes = await probeNodes(page, 'local-graph-canvas');
    expect(nodes).toHaveLength(5);
    const centre = nodes.find((node) => node.id === welcome!.id)!;
    expect(Math.abs(centre.x - box.width / 2)).toBeLessThan(box.width * 0.08);
    expect(Math.abs(centre.y - box.height / 2)).toBeLessThan(box.height * 0.08);

    // Labels (drawn centred under each node) fit: measure them like the canvas does.
    const titles = ['Welcome', 'Getting started', 'Graph view', 'Obsidian note', 'Open only'];
    const widths = await page.evaluate((list) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.font = '11px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
      return list.map((title) => ctx.measureText(title).width);
    }, titles);
    const pages = (await page.request.get('/api/pages').then((r) => r.json())) as Array<{ id: string; title: string }>;
    for (const node of nodes) {
      const title = pages.find((p) => p.id === node.id)!.title;
      const half = widths[titles.indexOf(title)]! / 2;
      expect(node.x - half, title).toBeGreaterThan(0);
      expect(node.x + half, title).toBeLessThan(box.width);
      expect(node.y - node.r, title).toBeGreaterThan(0);
      expect(node.y + node.r + 18, title).toBeLessThan(box.height);
    }
  });

  test('legend explains every colour: untagged pages use the legend page colour', async ({
    page,
    vault,
  }) => {
    await vault.seed([
      { title: 'Plain', content: 'Links [[Tagged]].' },
      { title: 'Tagged', content: '#work\n\nBack to [[Plain]].' },
    ]);
    await openGraph(page);
    const legend = page.getByTestId('graph-legend');
    await expect(legend).toContainText('Colour = first tag');
    await expect(legend).toContainText('#work');
    // No page has an icon: no emoji row (#emmyabbj follow-up).
    await expect(page.getByTestId('graph-legend-icon')).toHaveCount(0);

    const pageDot = await legend.locator('.graph-legend-solid').evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    );
    // Sample the canvas at the untagged node's centre: same colour as the dot.
    const plain = await nodeByTitle(page, 'Plain');
    const pixel = await page.evaluate(
      ({ x, y }) => {
        const canvas = document.querySelector('[data-testid="graph-canvas"] canvas') as HTMLCanvasElement;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        const [r, g, b] = canvas.getContext('2d')!.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data;
        return `rgb(${r}, ${g}, ${b})`;
      },
      { x: plain.x, y: plain.y },
    );
    expect(pixel).toBe(pageDot);
  });

  test('filter has a line-icon clear button instead of the native one', async ({ page, vault }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const filter = page.getByTestId('graph-filter');
    await expect(page.getByTestId('graph-filter-clear')).toHaveCount(0);
    await filter.fill('Node 1');
    await page.getByTestId('graph-filter-clear').click();
    await expect(filter).toHaveValue('');
    await filter.fill('Node 1');
    await filter.press('Escape');
    await expect(filter).toHaveValue('');
  });
});

test.describe('page icons in the graph (#emmyabbj)', () => {
  /** Colourful (non-grey) pixels in a square around a canvas point. */
  async function colourfulPixels(page: Page, testId: string, x: number, y: number, half: number) {
    return page.evaluate(
      ({ id, x, y, half }) => {
        const canvas = document.querySelector(`[data-testid="${id}"] canvas`) as HTMLCanvasElement;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        const size = Math.round(half * 2 * scale);
        const data = canvas
          .getContext('2d')!
          .getImageData(Math.round((x - half) * scale), Math.round((y - half) * scale), size, size).data;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b, a] = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
          if (a > 128 && Math.max(r, g, b) - Math.min(r, g, b) > 60) count += 1;
        }
        return count;
      },
      { id: testId, x, y, half },
    );
  }

  test('pages with an icon draw their emoji (global and local) and stay easy to grab', async ({
    page,
    vault,
  }) => {
    const [rocket] = await vault.seed([
      { title: 'Rocket', icon: '🚀', content: 'Goes to [[Plain]] and [[Heart]].' },
      { title: 'Plain', content: 'No icon. Back to [[Rocket]].' },
      { title: 'Heart', icon: '❤️', content: 'Back to [[Rocket]].' },
    ]);
    await openGraph(page);
    const origin = await canvasOrigin(page);
    // The legend explains emoji nodes once at least one page has an icon.
    await expect(page.getByTestId('graph-legend-icon')).toHaveText(/emoji = page icon/);

    const iconNode = await nodeByTitle(page, 'Rocket');
    const plainNode = await nodeByTitle(page, 'Plain');
    // Emoji nodes are a bit bigger than dots so the icon reads.
    expect(iconNode.r).toBeGreaterThan(plainNode.r);
    expect(await colourfulPixels(page, CANVAS, iconNode.x, iconNode.y, iconNode.r)).toBeGreaterThan(30);
    // The untagged plain page is still the neutral grey dot.
    expect(await colourfulPixels(page, CANVAS, plainNode.x, plainNode.y, plainNode.r)).toBe(0);

    // Grab the emoji off-centre and drag it.
    const before = await nodeByTitle(page, 'Heart');
    const start = { x: origin.x + before.x + before.r + 4, y: origin.y + before.y };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 6; step += 1) await page.mouse.move(start.x + step * 10, start.y + step * 5);
    const during = await nodeByTitle(page, 'Heart');
    expect(Math.abs(during.x - (before.x + 60))).toBeLessThan(3);
    expect(Math.abs(during.y - (before.y + 30))).toBeLessThan(3);
    await page.mouse.up();

    // Local graph of the icon page: its emoji sits in the middle.
    await page.goto(`/#/${rocket!.id}`);
    await page.getByTestId('local-graph-toggle').click();
    const local = page.getByTestId('local-graph-canvas');
    await expect(local).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
    await waitForStill(page, 'local-graph-canvas');
    const centre = (await probeNodes(page, 'local-graph-canvas')).find((n) => n.id === rocket!.id)!;
    expect(await colourfulPixels(page, 'local-graph-canvas', centre.x, centre.y, centre.r)).toBeGreaterThan(30);
  });
});

test.describe('filter keeps links (#pyx74enx)', () => {
  /** Painted pixels away from every node and its label: i.e. link pixels. */
  async function linkPixels(page: Page): Promise<number> {
    const nodes = await probeNodes(page);
    return page.evaluate(
      ({ id, nodes }) => {
        const canvas = document.querySelector(`[data-testid="${id}"] canvas`) as HTMLCanvasElement;
        const rect = canvas.getBoundingClientRect();
        const scale = canvas.width / rect.width;
        const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let y = 0; y < canvas.height; y += 2) {
          for (let x = 0; x < canvas.width; x += 2) {
            if ((data[(y * canvas.width + x) * 4 + 3] ?? 0) <= 8) continue;
            const cx = x / scale;
            const cy = y / scale;
            const nearNode = nodes.some(
              (n) => Math.abs(cx - n.x) < 70 && cy > n.y - n.r - 6 && cy < n.y + n.r + 24,
            );
            if (!nearNode) count += 1;
          }
        }
        return count;
      },
      { id: CANVAS, nodes },
    );
  }

  test('links come back after clearing the filter with Backspace, Esc and ✕', async ({
    page,
    vault,
  }) => {
    await vault.seed(fixture());
    await openGraph(page);
    const subtitle = page.getByTestId('graph-subtitle');
    const canvas = page.getByTestId(CANVAS);
    const initialText = await subtitle.innerText();
    expect(initialText).toMatch(/[1-9]\d* links/);
    const initialPixels = await linkPixels(page);
    expect(initialPixels).toBeGreaterThan(100);

    const filter = page.getByTestId('graph-filter');
    const clears: Array<[string, () => Promise<void>]> = [
      ['Backspace', async () => {
        for (let i = 0; i < 5; i += 1) await filter.press('Backspace');
      }],
      ['Escape', () => filter.press('Escape')],
      ['clear button', () => page.getByTestId('graph-filter-clear').click()],
    ];
    for (const [how, clear] of clears) {
      await filter.click();
      await filter.pressSequentially('Loner');
      await expect(subtitle, how).toContainText('0 links');
      await clear();
      await expect(filter, how).toHaveValue('');
      await expect(subtitle, how).toHaveText(initialText);
      await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 15_000 });
      await waitForStill(page);
      // Relayouts change the exact count; without links it drops to ~0.
      expect(await linkPixels(page), how).toBeGreaterThan(Math.max(100, initialPixels * 0.3));
    }
  });
});
