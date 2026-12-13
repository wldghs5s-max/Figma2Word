import type { CanvasBounds, CanvasElement } from "../types.js";

/** DOCX and HWPX draw a centered stroke. Figma's bounds describe the
 * original edge, so move the path by half a stroke on each affected side. */
export function strokePathBounds(elem: CanvasElement): CanvasBounds {
  const { bounds, style } = elem;
  if ((elem.type !== "card" && elem.type !== "oval") || elem.textRuns?.length ||
      !style.strokeColor || !style.strokeWidth || style.strokeWidth <= 0 ||
      (elem.type === "oval" && elem.originalBounds && elem.clipBounds)) return bounds;

  const delta = style.strokeAlign === "INSIDE" ? -style.strokeWidth :
    style.strokeAlign === "OUTSIDE" ? style.strokeWidth : 0;
  if (!delta) return bounds;

  // A very thick stroke can consume an axis. Keep its midpoint and the
  // one-point minimum used by HWPX instead of pushing the path to one side.
  const width = Math.max(1, bounds.width + delta);
  const height = Math.max(1, bounds.height + delta);
  return {
    x: bounds.x + (bounds.width - width) / 2,
    y: bounds.y + (bounds.height - height) / 2,
    width, height,
  };
}
