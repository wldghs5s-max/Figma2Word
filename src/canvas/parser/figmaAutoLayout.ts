import type { FigmaNode } from "../../parser/types.js";

export function fixedSize(child: FigmaNode, axis: "x" | "y") {
  const mode = axis === "x" ? child.layoutSizingHorizontal : child.layoutSizingVertical;
  const value = child.size?.[axis];
  if (mode === "FIXED" && value !== undefined && Number.isFinite(value) && value > 0) return value;
}

export function crossAxisStart(origin: number, length: number, size: number, align: FigmaNode["counterAxisAlignItems"]) {
  const free = Math.max(0, length - size);
  return origin + (align === "CENTER" ? free / 2 : align === "MAX" ? free : 0);
}

interface AxisItem {
  /** An explicit coordinate is authoritative, even if the stack is off-centre. */
  start?: number;
  size: number;
  fill?: boolean;
}

/** Allocate visible siblings on the primary axis before resolving any descendants. */
export function layoutAxis(
  items: AxisItem[], origin: number, length: number, gap: number, align: FigmaNode["primaryAxisAlignItems"]
) {
  const placed: { start: number; size: number }[] = [];
  if (align && align !== "MIN" && !items.some(item => item.fill)) {
    const intervals = items.length - 1;
    const free = length - items.reduce((sum, item) => sum + item.size, 0);
    const offset = Math.max(0, free - intervals * gap);
    const step = align === "SPACE_BETWEEN" && intervals > 0 ? Math.max(0, free / intervals) : gap;
    let cursor = origin + (align === "CENTER" ? offset / 2 : align === "MAX" ? offset : 0);
    for (const { start, size } of items) {
      if (start !== undefined && Math.abs(start - cursor) > 0.001) break;
      placed.push({ start: start ?? cursor, size });
      cursor += size + step;
    }
    if (placed.length === items.length) return placed;
    placed.length = 0;
  }

  // Each pair of known coordinates defines an independent interval. Reserve
  // the measured sizes and all gaps before sharing the rest among FILL items.
  let cursor = origin, first = 0, reserved = 0, fills = 0;
  for (let i = 0; i <= items.length; i++) {
    const item = items[i];
    if (item && item.start === undefined) {
      if (item.fill) fills++;
      else reserved += item.size;
      continue;
    }
    const end = item?.start === undefined ? origin + length : item.start - gap;
    const remaining = end - cursor - reserved - gap * (i - first - 1);
    const share = fills ? Math.max(1, remaining / fills) : 0;
    for (let j = first; j < i; j++) {
      const size = items[j].fill ? share : items[j].size;
      placed.push({ start: cursor, size });
      cursor += size + gap;
    }
    if (item?.start !== undefined) {
      placed.push({ start: item.start, size: item.size });
      cursor = Math.max(cursor, item.start + item.size + gap);
    }
    first = i + 1;
    reserved = fills = 0;
  }
  return placed;
}
