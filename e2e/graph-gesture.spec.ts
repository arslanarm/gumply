import fs from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { API_URL, BASE_URL, E2E_VAULT } from './support/env';

/**
 * N6 B (#9x4duwmg): above 5,000 nodes, a full repaint with every link costs
 * seconds per frame at 4× (the links' raster), so the links are hidden while
 * the camera moves (wheel, pan, the zoom buttons) and drawn again shortly after
 * it stops. Counted, not timed: the canvas's `lineTo` calls (links are the only
 * lines; dots, outlines and ghosts are arcs), plus, since #pifuz5zs, a copy of the
 * cached link picture counted as every link.
 */
const NOTES = 5_200; // over STREAM_MAX_NODES (5,000)
/** GraphCanvas's GESTURE_IDLE_MS: the camera counts as resting after this long. */
const IDLE_MS = 150;

// The notes are written straight to disk: take them away again, so later specs start from a small vault.
test.afterEach(async ({ request }) => {
  await fs.rm(path.join(E2E_VAULT, 'Big'), { recursive: true, force: true });
  await expect
    .poll(async () => (await api.listPages(request)).some((meta) => meta.id.startsWith('Big/')), { timeout: 60_000 })
    .toBe(false);
});

async function writeBigVault(request: APIRequestContext): Promise<void> {
  await fs.mkdir(path.join(E2E_VAULT, 'Big'), { recursive: true });
  for (let i = 0; i < NOTES; i += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, NOTES - i) }, (_, j) => {
        const n = i + j;
        const base = Math.floor(n / 20) * 20;
        return fs.writeFile(path.join(E2E_VAULT, 'Big', `Note ${n}.md`), `See [[Note ${base + ((n - base + 1) % 20)}]] and [[Note ${(n + 97) % NOTES}]].\n`);
      }),
    );
  }
  await expect
    .poll(async () => (await api.listPages(request)).filter((meta) => meta.id.startsWith('Big/')).length, { timeout: 120_000 })
    .toBe(NOTES);
  await expect.poll(async () => (await request.get(`${API_URL}/api/pages`)).headers()['x-gumply-syncing'] ?? 'off', { timeout: 30_000 }).toBe('off');
}

interface PaintedFrame {
  /** When the frame's canvas was cleared. */
  start: number;
  /** When the rAF callback that painted it returned (GraphCanvas re-arms the idle wait here). */
  end: number;
  /** When the frame first drew a link or its cached picture, else null. */
  linkAt: number | null;
}

interface CountState {
  __lines: number;
  __inputs: number[];
  __frames: PaintedFrame[];
  /** Test seam: the next graph frame's node drawing spins for this long (#kcb98rkf). */
  __slowMs: number;
  __slowPending: boolean;
}

/** Opens the big graph, waits for it to settle, then counts every lineTo on any 2D context. */
async function openCounted(page: Page) {
  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  // #8gudbajp: wait for the canvas to exist before any expect on it. An expect whose locator matches
  // nothing builds a whole-page aria snapshot on every poll (Playwright 1.65), and over a 5,200-row
  // sidebar each one blocks the page for 10-25 s, so the graph never got to mount in time.
  // waitFor (waitForSelector) takes no snapshot.
  await canvas.waitFor({ state: 'attached', timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 300_000 });
  await expect(canvas).not.toHaveAttribute('data-graph-arranging', 'true');
  await page.waitForTimeout(1_500); // the fit tween, and its links drawn again
  await page.evaluate((LINKS) => {
    const w = window as unknown as CountState;
    w.__lines = 0;
    // When each camera input reached the page (its event time), to check the test's own premise.
    w.__inputs = [];
    // Each painted graph frame: its start, its end (when the idle wait restarts) and whether it
    // drew a link. Lets the slow-frame case measure the wait from the frame's end (#kcb98rkf).
    w.__frames = [];
    w.__slowMs = 0;
    w.__slowPending = false;
    for (const type of ['wheel', 'click']) {
      document.addEventListener(type, (event) => w.__inputs.push(event.timeStamp), { capture: true });
    }
    const mainCanvas = document.querySelector('[data-testid="graph-canvas"] canvas');
    let paintStart: number | null = null;
    let linkAt: number | null = null;
    const proto = CanvasRenderingContext2D.prototype;
    const clearRect = proto.clearRect;
    proto.clearRect = function (this: CanvasRenderingContext2D, x: number, y: number, width: number, height: number) {
      if (mainCanvas !== null && this.canvas === mainCanvas && x === 0 && y === 0) paintStart = performance.now();
      return clearRect.call(this, x, y, width, height);
    };
    const lineTo = proto.lineTo;
    proto.lineTo = function (this: CanvasRenderingContext2D, x: number, y: number) {
      w.__lines += 1;
      linkAt ??= performance.now();
      return lineTo.call(this, x, y);
    };
    // #pifuz5zs: at rest a big graph's links may come back as one copy of their cached picture (a canvas
    // the size of the graph's own, drawn whole) instead of being stroked again. Count that copy as every
    // link (two per note), so "no link mid-gesture" and "the links come back" mean the same as before.
    const drawImage = proto.drawImage as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
    proto.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      const image = args[0];
      if (image instanceof HTMLCanvasElement && image.width === this.canvas.width && image.height === this.canvas.height) {
        w.__lines += LINKS;
        linkAt ??= performance.now();
      }
      return drawImage.apply(this, args);
    } as typeof proto.drawImage;
    // #kcb98rkf: a slow frame made deterministic, without throttling the whole CPU (which also
    // stretched the test's own inputs past the idle delay). Spins inside the graph's own node
    // drawing of the first frame after a camera input, before GraphCanvas's onRenderFramePost
    // re-arms the idle wait. Waiting for an input keeps a stray repaint before the wheel from
    // consuming the seam.
    const arc = proto.arc;
    proto.arc = function (this: CanvasRenderingContext2D, x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean) {
      if (mainCanvas !== null && this.canvas === mainCanvas && w.__slowPending && w.__inputs.length > 0) {
        w.__slowPending = false;
        const until = performance.now() + w.__slowMs;
        while (performance.now() < until) {
          // Deliberately block this frame's work (#kcb98rkf).
        }
      }
      return arc.call(this, x, y, radius, startAngle, endAngle, counterclockwise);
    };
    // force-graph's animate is a requestAnimationFrame callback: wrapping it notes when each frame
    // that painted the canvas ended, right after GraphCanvas's onRenderFramePost re-armed the wait.
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback: FrameRequestCallback): number =>
      raf((time) => {
        paintStart = null;
        linkAt = null;
        callback(time);
        if (paintStart !== null) w.__frames.push({ start: paintStart, end: performance.now(), linkAt });
      });
  }, NOTES * 2);
  const lines = () => page.evaluate(() => (window as unknown as CountState).__lines);
  const frames = () => page.evaluate(() => (window as unknown as CountState).__frames.slice());
  const inputs = () => page.evaluate(() => (window as unknown as CountState).__inputs.slice());
  const slowFrame = (ms: number) => page.evaluate((duration) => {
    const w = window as unknown as CountState;
    w.__slowMs = duration;
    w.__slowPending = true;
  }, ms);
  const reset = () => page.evaluate(() => {
    const w = window as unknown as CountState;
    w.__lines = 0;
    w.__inputs = [];
    w.__frames = [];
    w.__slowPending = false;
  });
  /**
   * The links drawn since `reset`, read mid-gesture. Each step must come before the links'
   * idle delay, or the camera really rested and drawing the links was right. So only when
   * links were drawn *and* some pause (between inputs, by event time, or from the last input
   * to this read) reached the delay is the case skipped with a note instead of failed
   * (#9x4duwmg: --trace on spaced the steps 390-450 ms apart). No link drawn passes however
   * slow the run, so the guard never hides the product check.
   */
  const linesMidGesture = async (what: string): Promise<number> => {
    // One read: the count and the pauses up to the moment it was taken.
    const { count, between, toRead } = await page.evaluate(() => {
      const w = window as unknown as { __lines: number; __inputs: number[] };
      const times = w.__inputs;
      let max = 0;
      for (let i = 1; i < times.length; i++) max = Math.max(max, times[i]! - times[i - 1]!);
      const last = times.at(-1);
      return { count: w.__lines, between: Math.round(max), toRead: last === undefined ? 0 : Math.round(performance.now() - last) };
    });
    const gap = Math.max(between, toRead);
    // Always noted, so a report shows how close a run came to the idle delay.
    test.info().annotations.push({ type: 'gesture-gap', description: `${what}: ${between} ms between inputs, ${toRead} ms to the read, ${count} lineTo` });
    const rested = count > 0 && gap >= IDLE_MS;
    const note = `${what}: gesture too slow to test (${gap} ms pause, idle delay ${IDLE_MS} ms)`;
    if (rested) test.info().annotations.push({ type: 'skip-reason', description: note });
    test.skip(rested, note);
    return count;
  };
  return { canvas, lines, frames, inputs, slowFrame, reset, linesMidGesture };
}

/** A burst of wheel steps, each closer than the idle delay to the last: no frame may draw a link. */
async function wheelBurst(page: Page, box: { x: number; y: number; width: number; height: number }, steps: number) {
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, i % 2 === 0 ? -100 : 100);
    await page.waitForTimeout(40);
  }
}

test('a big graph hides its links while the camera moves and draws them again after', async ({ page, request, vault }) => {
  test.setTimeout(420_000);
  await vault.reset();
  await writeBigVault(request);
  const { canvas, lines, reset, linesMidGesture } = await openCounted(page);
  const box = (await canvas.boundingBox())!;

  // The pointer goes there first, and any hover repaint it causes is left out of the count.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(1_500);
  await reset();
  await wheelBurst(page, box, 6);
  expect(await linesMidGesture('wheel')).toBe(0);

  // Once the camera rests, the links come back (two per note here).
  await expect.poll(lines, { timeout: 10_000 }).toBeGreaterThan(NOTES);

  // The zoom buttons move the camera too.
  await reset();
  await page.getByTestId('graph-zoom-in').click();
  await page.waitForTimeout(60);
  expect(await linesMidGesture('zoom button')).toBe(0);
  await expect.poll(lines, { timeout: 10_000 }).toBeGreaterThan(NOTES);
});

test('frames slower than the idle delay still draw no link until the camera rests (B-fix)', async ({ browser, request, vault }) => {
  // A gesture frame at DPR 2 on a slow laptop takes ~1 s. The idle wait used to count from the
  // last input only, so it ran out during a frame, between two wheel steps, and the next frame
  // drew every link. It now starts over at the end of each frame while the camera moves.
  // #kcb98rkf: the slow frame is made with a seam (only the graph's node drawing spins, past the
  // idle delay), not with CPU throttling, which also stretched the test's own wheel inputs past it.
  // One wheel step is enough for the B-fix's claim: the idle wait must restart at the frame's end.
  test.setTimeout(600_000);
  await vault.reset();
  await writeBigVault(request);
  const context = await browser.newContext({ baseURL: BASE_URL, deviceScaleFactor: 2, viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const { canvas, lines, frames, inputs, slowFrame, reset } = await openCounted(page);
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(1_500);
    await reset();
    await slowFrame(IDLE_MS + 120);
    await page.mouse.wheel(0, -100);
    // The links come back once the camera rests (two per note here), after the slow frame.
    await expect.poll(lines, { timeout: 30_000 }).toBeGreaterThan(NOTES);
    const painted = await frames();
    const slowIndex = painted.findIndex((frame) => frame.end - frame.start > IDLE_MS);
    expect(slowIndex).toBeGreaterThanOrEqual(0);
    const slow = painted[slowIndex]!;
    // The seam must have slowed a frame painted after the wheel input, not a stray repaint before
    // it: the B-fix's timer has to be running when the slow frame starts (same timebase).
    const inputTimes = await inputs();
    expect(inputTimes.length).toBeGreaterThan(0);
    expect(slow.start).toBeGreaterThanOrEqual(inputTimes[0]!);
    // The slow frame itself draws no link...
    expect(slow.linkAt).toBeNull();
    // ...and the links stay hidden until the idle delay has passed since that frame ended. With
    // the B-fix reverted the wait counted from the input only, ran out during the slow frame, and
    // the very next frame drew every link well inside the delay.
    const nextDraw = painted.slice(slowIndex + 1).find((frame) => frame.linkAt !== null);
    expect(nextDraw).toBeDefined();
    const gap = Math.round(nextDraw!.start - slow.end);
    test.info().annotations.push({ type: 'gesture-gap', description: `slow frame ${Math.round(slow.end - slow.start)} ms, ${gap} ms from its end to the first link draw` });
    expect(gap).toBeGreaterThanOrEqual(IDLE_MS - 20);
  } finally {
    await context.close();
  }
});
