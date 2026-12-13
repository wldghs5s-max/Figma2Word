import { layoutText } from "../utils/scriptFonts.js";
import type { FigmaNode } from "../../parser/types.js";

/** Coordinates alone can be anchors for siblings. Only a positioned
 * ABSOLUTE child is detached from the parent's spacing and content size. */
export function inAutoLayout(child: FigmaNode) {
  return child.visible !== false && !(child.layoutPositioning === "ABSOLUTE" && child.absoluteBoundingBox);
}

export function fixedSize(child: FigmaNode, axis: "x" | "y") {
  const mode = axis === "x" ? child.layoutSizingHorizontal : child.layoutSizingVertical;
  const value = child.size?.[axis];
  if (mode === "FIXED" && value !== undefined && Number.isFinite(value) && value > 0) return value;
}

export function textHeightAtWidth(child: FigmaNode, width: number) {
  const fs = child.style?.fontSize || 12;
  const lh = child.style?.lineHeightPx || Math.round(fs * 1.4);
  const chars = layoutText(child.characters || "");
  const explicitLines = chars.split(/\r\n|\r|\n/);
  const totalLines = explicitLines.reduce((sum, line) => {
    if (line.length === 0) return sum + 1;
    let lineW = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0)!;
      if (
        /\p{Extended_Pictographic}/u.test(ch) ||
        (code >= 0x1100 && code <= 0x11ff) ||
        (code >= 0x3130 && code <= 0x318f) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0xff00 && code <= 0xffef)
      ) {
        lineW += fs * 1.0;
      } else {
        lineW += fs * 0.55;
      }
    }
    return sum + Math.max(1, Math.ceil(lineW / width));
  }, 0);
  return Math.max(lh + 4, totalLines * lh + 4);
}

/** Use the same row breaks for the parent's content height and child placement.
 * A child wider than the line gets its own row without a preceding empty row. */
export function wrappedRows(
  node: FigmaNode, width: number, sizeOf: (child: FigmaNode, axis: "x" | "y") => number | undefined
) {
  if (node.layoutWrap !== "WRAP" || node.layoutMode !== "HORIZONTAL") return;
  const gap = node.itemSpacing ?? 12;
  const spacing = node.counterAxisSpacing ?? gap;
  const rows: { count: number; height: number }[] = [];
  let used = 0;
  for (const child of node.children ?? []) {
    if (!inAutoLayout(child)) continue;
    const w = sizeOf(child, "x"), h = sizeOf(child, "y");
    if (w === undefined || h === undefined) return;
    let row = rows.at(-1);
    if (!row || used + gap + w > width + 1e-6) {
      row = { count: 0, height: 0 };
      rows.push(row);
      used = 0;
    }
    used += row.count ? gap + w : w;
    row.count++;
    row.height = Math.max(row.height, h);
  }
  if (!rows.length) return;
  const height = rows.reduce((sum, row) => sum + row.height, 0) + (rows.length - 1) * spacing;
  return { rows, spacing, height };
}

/** Match the column allocation used during placement. A FILL child may
 * wrap its own contents, so its height depends on the other columns. */
export function layoutColumns(
  children: FigmaNode[], sizeOf: (child: FigmaNode, axis: "x") => number | undefined,
  origin: number, width: number, gap: number, align: FigmaNode["primaryAxisAlignItems"]
) {
  return layoutAxis(children.map(child => {
    const size = sizeOf(child, "x") ?? 0;
    return { start: child.absoluteBoundingBox?.x, size, fill: !child.absoluteBoundingBox && !size };
  }), origin, width, gap, align);
}

/** Resolve content sizes once per page. A missing size or a growing child
 * depends on placement, so leave that dimension to the existing fallback. */
export function autoLayoutSizeResolver() {
  type Axis = "x" | "y";
  const cache = { x: new WeakMap<FigmaNode, number | undefined>(), y: new WeakMap<FigmaNode, number | undefined>() };

  function sizeOf(node: FigmaNode, axis: Axis, assignedWidth?: number): number | undefined {
    if (node.absoluteBoundingBox) return axis === "x" ? node.absoluteBoundingBox.width : node.absoluteBoundingBox.height;
    const mode = axis === "x" ? node.layoutSizingHorizontal : node.layoutSizingVertical;
    if (mode !== "HUG") return fixedSize(node, axis);
    // A growing frame can be reused in different columns. Its line breaks
    // depend on the allocated width, so do not cache that height by node.
    if (axis === "y" && assignedWidth !== undefined && node.layoutSizingHorizontal === "FILL") {
      return measure(node, axis, assignedWidth);
    }
    if (!cache[axis].has(node)) cache[axis].set(node, measure(node, axis));
    return cache[axis].get(node);
  }

  function measure(node: FigmaNode, axis: Axis, assignedWidth?: number): number | undefined {
    if (node.type === "TEXT" && axis === "y") {
      const width = assignedWidth ?? fixedSize(node, "x");
      return width && textHeightAtWidth(node, width);
    }
    if (node.layoutMode !== "HORIZONTAL" && node.layoutMode !== "VERTICAL") return;
    const width = axis === "y" ? assignedWidth ?? sizeOf(node, "x") : undefined;
    const inner = width === undefined ? undefined : Math.max(1, width - (node.paddingLeft ?? 0) - (node.paddingRight ?? 0));
    if (axis === "y" && node.layoutMode === "HORIZONTAL" && node.layoutWrap === "WRAP") {
      if (inner === undefined) return;
      const lines = wrappedRows(node, inner, sizeOf);
      if (!lines) return;
      return lines.height + (node.paddingTop ?? 0) + (node.paddingBottom ?? 0);
    }
    let columns;
    if (inner !== undefined && node.layoutMode === "HORIZONTAL") {
      const flow = node.children?.filter(inAutoLayout);
      // Anchors split the row into intervals relative to a page origin
      // that isn't known until placement. Don't guess their coordinates.
      if (flow?.some(c => c.layoutSizingHorizontal === "FILL" && c.layoutSizingVertical === "HUG") &&
          !flow.some(c => c.absoluteBoundingBox)) {
        columns = layoutColumns(flow, sizeOf, 0, inner, node.itemSpacing ?? 12, node.primaryAxisAlignItems);
      }
    }
    const along = (axis === "x") === (node.layoutMode === "HORIZONTAL");
    let length = 0, count = 0;
    for (const child of node.children ?? []) {
      if (!inAutoLayout(child)) continue;
      const size = sizeOf(child, axis, node.layoutMode === "VERTICAL" ? inner : columns?.[count].size);
      if (size === undefined) return;
      length = along ? length + size : Math.max(length, size);
      count++;
    }
    if (!count) return;
    if (along) length += (count - 1) * (node.itemSpacing ?? 12);
    length += axis === "x" ? (node.paddingLeft ?? 0) + (node.paddingRight ?? 0)
      : (node.paddingTop ?? 0) + (node.paddingBottom ?? 0);
    if (Number.isFinite(length) && length > 0) return length;
  }
  return sizeOf;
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
