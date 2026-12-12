import type { CanvasBounds, CanvasElement } from "../types.js";

/** Store direction relative to the bounds so page translation and scaling still work. */
export function lineFromEndpoints(x1: number, y1: number, x2: number, y2: number) {
  return {
    bounds: { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) },
    lineDirection: { reverseX: x2 < x1, reverseY: y2 < y1 },
  };
}

/** Local offsets. Older IR uses a one-point box for axis-aligned dividers. */
export function lineEndpoints({ bounds, lineDirection }: Pick<CanvasElement, "bounds" | "lineDirection">) {
  let { width, height } = bounds;
  if (!lineDirection) {
    if (width <= 1 && height > 1) width = 0;
    if (height <= 1 && width > 1) height = 0;
  }
  return {
    x1: lineDirection?.reverseX ? width : 0, y1: lineDirection?.reverseY ? height : 0,
    x2: lineDirection?.reverseX ? 0 : width, y2: lineDirection?.reverseY ? 0 : height,
  };
}

/** Intersect the segment's parameter interval with both axes, preserving its slope. */
export function clipLine(x1: number, y1: number, x2: number, y2: number, clip?: CanvasBounds) {
  if (!clip) return lineFromEndpoints(x1, y1, x2, y2);
  let lo = 0, hi = 1;
  const dx = x2 - x1, dy = y2 - y1;
  for (const [origin, delta, min, size] of [[x1, dx, clip.x, clip.width], [y1, dy, clip.y, clip.height]]) {
    if (delta === 0) {
      if (origin < min || origin > min + size) return;
      continue;
    }
    const a = (min - origin) / delta, b = (min + size - origin) / delta;
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
    if (hi <= lo) return;
  }
  return lineFromEndpoints(x1 + lo * dx, y1 + lo * dy, x1 + hi * dx, y1 + hi * dy);
}
