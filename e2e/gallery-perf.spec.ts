import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures';
import { API_URL, E2E_VAULT } from './support/env';
import { measure } from './support/perf';

/**
 * The gallery's performance proof (plan/gallery §5, ruling 4): a 2,000-image
 * wall. It reports the longest task while scrolling to the end, the JS heap
 * there, and confirms every tile loaded. The images are small SVGs written
 * straight into a scratch folder of the e2e vault; the server's watcher
 * resolves them like any other attachment.
 */

const IMAGE_COUNT = 2_000;
const PER_PAGE = 100;
const IMAGE_DIR = path.join(E2E_VAULT, 'attachments', 'gallery-perf');

const file = (index: number) => `gallery-${String(index).padStart(4, '0')}.svg`;

const svg = (index: number): string => {
  const width = 160 + (index % 5) * 24;
  const height = 120 + (index % 3) * 24;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="hsl(${index % 360} 62% 55%)"/></svg>`;
};

test.describe('gallery performance (#6iqdzmnp)', () => {
  test.beforeAll(() => {
    mkdirSync(IMAGE_DIR, { recursive: true });
    for (let index = 0; index < IMAGE_COUNT; index += 1) {
      writeFileSync(path.join(IMAGE_DIR, file(index)), svg(index));
    }
  });

  test.afterAll(() => {
    rmSync(IMAGE_DIR, { recursive: true, force: true });
  });

  test('2,000 images: the wall loads to the end with bounded heap and long tasks', async ({ page, vault, request }, testInfo) => {
    // Loading and scrolling 2,000 tiles needs far more than the default budget.
    testInfo.setTimeout(180_000);
    const pages: Array<{ title: string; content: string }> = [];
    for (let pageIndex = 0; pageIndex < IMAGE_COUNT / PER_PAGE; pageIndex += 1) {
      const embeds: string[] = [];
      for (let offset = 0; offset < PER_PAGE; offset += 1) {
        embeds.push(`![[${file(pageIndex * PER_PAGE + offset)}]]`);
      }
      pages.push({ title: `Gallery page ${pageIndex + 1}`, content: `${embeds.join('\n')}\n` });
    }
    await vault.seed(pages);

    // The watcher's rescan must resolve every file before the UI is measured.
    await expect
      .poll(
        async () => {
          const response = await request.get(`${API_URL}/api/gallery?limit=1`);
          return ((await response.json()) as { total: number }).total;
        },
        { timeout: 60_000 },
      )
      .toBe(IMAGE_COUNT);

    await page.goto('/#gallery');
    await expect(page.getByTestId('gallery-view')).toBeVisible();
    await expect(page.getByTestId('gallery-tile').first()).toBeVisible();

    // Masonry placement must not reflow: every tile of the first page keeps its
    // content position after another page of tiles is appended.
    const tileOffsets = () =>
      page.evaluate(() => {
        const view = document.querySelector<HTMLElement>('[data-testid="gallery-view"]');
        if (!view) throw new Error('gallery missing');
        const viewRect = view.getBoundingClientRect();
        return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="gallery-tile"]'))
          .map((tile) => {
            const tileRect = tile.getBoundingClientRect();
            return {
              path: tile.getAttribute('data-path') ?? '',
              left: tileRect.left - viewRect.left,
              top: tileRect.top - viewRect.top + view.scrollTop,
            };
          });
      });
    const before = (await tileOffsets()).slice(0, 60);
    await page.evaluate(() => {
      const view = document.querySelector<HTMLElement>('[data-testid="gallery-view"]');
      if (view) view.scrollTop = view.scrollHeight;
    });
    await expect.poll(() => page.getByTestId('gallery-tile').count()).toBeGreaterThan(60);
    const after = new Map((await tileOffsets()).map((tile) => [tile.path, tile]));
    expect(before).toHaveLength(60);
    // Fractional positions: getBoundingClientRect and scrollTop are sub-pixel, and Blink lays out in
    // 1/64 px LayoutUnits, so re-measuring after a scroll can differ by a little over 1 px (seen:
    // 1.078125 = 1 + 5/64). A real masonry reflow moves a tile by at least its 80 px minimum height,
    // so 1.5 px separates rounding from a jump.
    const POSITION_TOLERANCE = 1.5;
    for (const tile of before) {
      const moved = after.get(tile.path);
      expect(moved, `tile ${tile.path} is still there`).toBeTruthy();
      expect(Math.abs(moved!.left - tile.left), `${tile.path} left`).toBeLessThanOrEqual(POSITION_TOLERANCE);
      expect(Math.abs(moved!.top - tile.top), `${tile.path} top`).toBeLessThanOrEqual(POSITION_TOLERANCE);
    }
    await page.evaluate(() => {
      const view = document.querySelector<HTMLElement>('[data-testid="gallery-view"]');
      if (view) view.scrollTop = 0;
    });

    const result = await measure(
      testInfo,
      'gallery 2k scroll',
      () =>
        page.evaluate(async (expected: number) => {
          const view = document.querySelector<HTMLElement>('[data-testid="gallery-view"]');
          if (!view) throw new Error('gallery view missing');
          const durations: number[] = [];
          let observer: PerformanceObserver | null = null;
          try {
            observer = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) durations.push(entry.duration);
            });
            observer.observe({ type: 'longtask', buffered: false });
          } catch {
            observer = null;
          }
          const start = performance.now();
          while (performance.now() - start < 90_000) {
            view.scrollTop = view.scrollHeight;
            await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 120)));
            if (document.querySelectorAll('[data-testid="gallery-tile"]').length >= expected) break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
          view.scrollTop = view.scrollHeight;
          await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 200)));
          observer?.disconnect();
          const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
          return {
            tiles: document.querySelectorAll('[data-testid="gallery-tile"]').length,
            seconds: (performance.now() - start) / 1000,
            longTasks: durations.length,
            maxLongTaskMs: durations.length ? Math.max(...durations) : 0,
            heapMB: memory ? memory.usedJSHeapSize / (1024 * 1024) : 0,
          };
        }, IMAGE_COUNT),
      (r) => [
        [r.maxLongTaskMs, 300, 'longest task while scrolling to the end (ms)'],
        [r.heapMB, 700, 'JS heap at the end of the wall (MB)'],
      ],
      { attempts: 2 },
    );

    testInfo.annotations.push({ type: 'gallery-perf', description: JSON.stringify(result) });
    console.log(`[gallery-perf] ${JSON.stringify(result)}`);
    expect(result.tiles).toBe(IMAGE_COUNT);
    expect(result.longTasks).toBeLessThan(200);
  });
});
