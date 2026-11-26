/**
 * #t38fvsrw (from #nadk3urm): how big a dot is drawn at a given zoom.
 *
 * Dots are drawn at a constant on-screen size (CSS px), so they stay readable
 * at any zoom. But when a graph is spread out (Forces' Center at 0, or a 10k
 * vault), the fit zooms far out: pages tens of graph units apart end up closer
 * on screen than two dots are wide, and the dots pile into each other. Below
 * DOT_SHRINK_ZOOM they shrink with the zoom, as Obsidian's do, down to
 * MIN_DOT_PX, so the spacing between dots keeps its proportion. At or above it
 * (every default view of a small or mid graph) nothing changes.
 */

/** Below this zoom, dots shrink with it. */
export const DOT_SHRINK_ZOOM = 0.6;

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

/** The radius (CSS px) a dot of `radius` is drawn with at zoom `k`. */
export function drawnRadius(radius: number, k: number): number {
  if (!(k < DOT_SHRINK_ZOOM)) return radius;
  if (radius <= MIN_DOT_PX) return radius;
  return Math.max(MIN_DOT_PX, radius * (Math.max(k, 0) / DOT_SHRINK_ZOOM));
}
