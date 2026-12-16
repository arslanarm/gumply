export const WINDOW_THRESHOLD_BLOCKS = 5_000;
export const WINDOW_MARGIN_BLOCKS = 150;
export const WINDOW_INITIAL_BLOCKS = 60;

/** #4ynb2s8t: Part 1 lands switched off; the enabling commit is Part 2 after measurements. */
export const WINDOWING_ENABLED = false;

export function windowingEnabled(): boolean {
  const override = (globalThis as { __gumplyWindowingEnabled?: unknown }).__gumplyWindowingEnabled;
  return override === true || WINDOWING_ENABLED;
}
