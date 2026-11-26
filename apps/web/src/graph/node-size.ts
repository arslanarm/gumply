/**
 * #t38fvsrw (from #nadk3urm): how big a dot is drawn at a given zoom.
 *
 * Dots are drawn at a constant on-screen size (CSS px), so they stay readable
 * at any zoom. But when a graph is spread out or big (Forces' Center at 0, a
 * few hundred pages, a 10k vault), the fit zooms far out: pages tens of graph units apart end up closer
 * on screen than two dots are wide, and the dots pile into each other. Below
 * DOT_SHRINK_ZOOM they shrink with the zoom, as Obsidian's do, down to
 * MIN_DOT_PX, so the spacing between dots keeps its proportion. At or above it
 * (a small graph's default view) nothing changes.
 */

/**
 * Below this zoom, dots shrink with it: where labels start to fade
 * (GraphCanvas's LABEL_FADE_START), so "when labels go, dots shrink too".
 * Measured fit zooms (#t38fvsrw slot): 73 pages 1.6 (unchanged), the same at
 * Center 0 0.53, ~480 pages 0.32, the 10k vault far below.
 */
export const DOT_SHRINK_ZOOM = 0.8;

/** Dots never shrink below this radius (CSS px), so every page stays visible and clickable. */
export const MIN_DOT_PX = 2;

/**
 * Below this drawn radius (CSS px) a page's icon (emoji) is drawn as a plain dot
 * in the page's colour: an emoji a few pixels wide is an unreadable speck.
 */
export const EMOJI_MIN_PX = 4;

/** Whether a node drawn at `drawn` px shows its icon (else a plain dot). */
export function showsIcon(drawn: number): boolean {
  return drawn >= EMOJI_MIN_PX;
}

/**
 * Below this drawn radius (CSS px) a dot has no outline: the outline is a ring
 * in the panel's colour, and around a dot this small it would cover most of it.
 * Dropping it also draws less (#t38fvsrw: the outline's width is kept, never thinned,
 * since a sub-pixel stroke over ~10k dots doubled a redraw).
 */
export const OUTLINE_MIN_PX = 3;

/** Whether a dot drawn at `drawn` px gets its outline. */
export function hasOutline(drawn: number): boolean {
  return drawn >= OUTLINE_MIN_PX;
}

/** The radius (CSS px) a dot of `radius` is drawn with at zoom `k`. */
export function drawnRadius(radius: number, k: number): number {
  if (!(k < DOT_SHRINK_ZOOM)) return radius;
  if (radius <= MIN_DOT_PX) return radius;
  return Math.max(MIN_DOT_PX, radius * (Math.max(k, 0) / DOT_SHRINK_ZOOM));
}
