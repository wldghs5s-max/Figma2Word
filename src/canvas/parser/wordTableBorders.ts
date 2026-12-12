import type { CanvasBorder, CanvasCellBorders, CanvasTableCell } from "../types.js";
import type { WordThemeColors } from "./wordThemeColors.js";
import { parseXmlAttributes } from "./wordXml.js";

type Edge = keyof CanvasCellBorders;
type Rules = Partial<Record<Edge | "insideH" | "insideV" | "start" | "end", CanvasBorder>>;
export interface WordBorderProperties {
  tableBorders?: Rules;
  cellBorders?: Rules;
}

const none: CanvasBorder = { color: "#000000", widthPt: 0, style: "NONE" };

export function readWordBorders(xml: string, tag: "tblBorders" | "tcBorders", theme: WordThemeColors): Rules {
  const group = xml.match(new RegExp("<w:" + tag + "\\b[^>]*?/>|<w:" + tag + "\\b[^>]*>[\\s\\S]*?</w:" + tag + ">"))?.[0];
  const result: Rules = {};
  if (!group) return result;
  for (const [text, key] of group.matchAll(/<w:(top|bottom|left|right|start|end|insideH|insideV)\b[^>]*>/g)) {
    const attrs = parseXmlAttributes(text);
    const val = attrs["w:val"] ?? "single";
    const size = Number(attrs["w:sz"]);
    const stroke = Number.isFinite(size) && size > 0 ? size / 8 : 0.5;
    result[key as keyof Rules] = val === "nil" || val === "none" ? none : {
      color: theme.resolve(attrs, "color") ?? "#000000",
      // Word specifies one stroke. A double rule also reserves a gap of the same size.
      widthPt: val === "double" ? 3 * stroke : stroke,
      style: val === "double" ? "DOUBLE_SLIM" : val === "dotted" ? "DOT" : /dash/i.test(val) ? "DASH" : "SOLID",
    };
  }
  return result;
}

/** Resolve physical edges after applying the table's writing direction. */
function physical(rules: Rules, rtl: boolean) {
  return { ...rules, left: (rtl ? rules.end : rules.start) ?? rules.left,
    right: (rtl ? rules.start : rules.end) ?? rules.right };
}

/** Table rules address the grid. Cell rules address the individual edges of a cell. */
export function wordBorderGrid(table: Rules, rows: number, cols: number, rtl: boolean) {
  const rank = new WeakMap<CanvasBorder, number>();
  const localTable = physical(table, rtl);
  function forCell(row: number, col: number, span: number, style: WordBorderProperties, direct: Rules) {
    const grid = physical(style.tableBorders ?? {}, rtl);
    const computed = physical(style.cellBorders ?? {}, rtl);
    const local = physical(direct, rtl);
    const edge = (side: Edge, outer: boolean, inside: "insideH" | "insideV") => {
      const cell = local[side] ?? (!outer ? local[inside] : undefined);
      const styled = computed[side] ?? (!outer ? computed[inside] : undefined);
      const key = outer ? side : inside;
      const border = { ...(cell ?? styled ?? localTable[key] ?? grid[key] ?? none) };
      if (cell || styled) rank.set(border, cell ? 2 : 1);
      return border;
    };
    return {
      left: edge("left", col === 0, "insideV"), right: edge("right", col + span === cols, "insideV"),
      top: edge("top", row === 0, "insideH"), bottom: edge("bottom", row + 1 === rows, "insideH"),
    };
  }

  // HWPX stores a shared boundary twice. Keep both copies consistent for matched spans.
  function finish(cells: CanvasTableCell[][]) {
    const above = new Map<number, CanvasTableCell>();
    function match(previous: CanvasBorder, next: CanvasBorder) {
      const diff = (rank.get(next) ?? 0) - (rank.get(previous) ?? 0);
      if (diff > 0 || (!diff && next.widthPt > previous.widthPt)) Object.assign(previous, next);
      else Object.assign(next, previous);
    }
    for (const row of cells) {
      let left: CanvasTableCell | undefined;
      for (const c of row) {
        const top = above.get(c.col);
        if (top && top.row + (top.rowSpan ?? 1) === c.row && top.colSpan === c.colSpan) {
          match(top.borders!.bottom, c.borders!.top);
        }
        if (left && left.col + (left.colSpan ?? 1) === c.col && left.rowSpan === c.rowSpan) {
          match(left.borders!.right, c.borders!.left);
        }
        above.set(c.col, c);
        left = c;
      }
    }
    for (const row of cells) for (const c of row) {
      const b = c.borders!;
      const sample = [b.top, b.left, b.bottom, b.right].find(edge => edge.widthPt > 0);
      c.borderColor = sample?.color;
      c.borderWidth = sample?.widthPt ?? 0;
    }
  }
  return { forCell, finish };
}
