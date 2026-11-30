/** Geometry for page shapes: SVG points and eraser hit-testing (#ryar3gj7). */
import type { PageInkPoint, PageInkStroke } from "@gumply/core";

const round = (value: number): number => Math.round(value * 100) / 100;

/** The SVG `points` attribute for a shape, moved by its anchor delta. */
export function shapePoints(points: readonly PageInkPoint[], dx = 0, dy = 0): string {
  return points.map(([x, y]) => `${round(x + dx)},${round(y + dy)}`).join(" ");
}

function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inPolygon(px: number, py: number, points: readonly PageInkPoint[]): boolean {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index, index += 1) {
    const a = points[index];
    const b = points[previous];
    if (!a || !b) continue;
    const [ax, ay] = a;
    const [bx, by] = b;
    if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/**
 * True when the point (in the same coordinates as the stroke's points) hits the
 * shape: its outline, or its filled area when `fill` is on. Never the box.
 */
export function shapeHit(stroke: PageInkStroke, x: number, y: number, dx = 0, dy = 0): boolean {
  const points = stroke.points.map(([px, py]) => [px + dx, py + dy] as PageInkPoint);
  const tolerance = stroke.width / 2 + 5;
  if (stroke.shape && stroke.shape !== "line" && stroke.fill && inPolygon(x, y, points)) return true;
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    if (!a || !b) continue;
    // A line is open: don't test the closing segment.
    if (stroke.shape === "line" && index === points.length - 1) break;
    if (distanceToSegment(x, y, a[0], a[1], b[0], b[1]) <= tolerance) return true;
  }
  return false;
}
