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
  const outerEdges = new WeakMap<CanvasBorder, CanvasBorder>();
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
      if (!outer && inside === "insideH") {
        // At a page break only a side of this cell or the table frame can apply.
        outerEdges.set(border, local[side] ?? computed[side] ?? localTable[side] ?? grid[side] ?? none);
      }
      return border;
    };
    return {
      left: edge("left", col === 0, "insideV"), right: edge("right", col + span === cols, "insideV"),
      top: edge("top", row === 0, "insideH"), bottom: edge("bottom", row + 1 === rows, "insideH"),
    };
  }

  function match(previous: CanvasBorder, next: CanvasBorder) {
    const diff = (rank.get(next) ?? 0) - (rank.get(previous) ?? 0);
    return diff > 0 || (!diff && next.widthPt > previous.widthPt) ? next : previous;
  }

  function visitRows(cells: CanvasTableCell[][],
    visit: (cell: CanvasTableCell, top?: CanvasTableCell, left?: CanvasTableCell) => void) {
    const above = new Map<number, CanvasTableCell>();
    for (const row of cells) {
      let left: CanvasTableCell | undefined;
      for (const c of row) {
        const top = above.get(c.col);
        visit(c,
          top && top.row + (top.rowSpan ?? 1) === c.row && top.colSpan === c.colSpan ? top : undefined,
          left && left.col + (left.colSpan ?? 1) === c.col && left.rowSpan === c.rowSpan ? left : undefined);
        above.set(c.col, c);
        left = c;
      }
    }
  }

  function topWidths(cells: CanvasTableCell[][]) {
    const widths = cells.map(() => 0);
    visitRows(cells, (c, top) => {
      const edge = top ? match(top.borders!.bottom, c.borders!.top) : c.borders!.top;
      widths[c.row] = Math.max(widths[c.row], edge.widthPt);
    });
    return widths;
  }

  const outerEdge = (edge: CanvasBorder) => outerEdges.get(edge) ?? edge;

  // Resolve fresh sides for each candidate page. Never change a source rule, since a
  // repeated header can have a different neighbour on every page.
  function finish(cells: CanvasTableCell[][]) {
    visitRows(cells, (c, top, left) => {
      const sides = c.borders!;
      if (c.row === 0) sides.top = { ...outerEdge(sides.top) };
      if (c.row + (c.rowSpan ?? 1) === cells.length) {
        sides.bottom = { ...outerEdge(sides.bottom) };
      }
      if (top) top.borders!.bottom = sides.top = match(top.borders!.bottom, sides.top);
      if (left) left.borders!.right = sides.left = match(left.borders!.right, sides.left);
    });
    for (const row of cells) for (const c of row) {
      const b = c.borders!;
      const sample = [b.top, b.left, b.bottom, b.right].find(edge => edge.widthPt > 0);
      c.borderColor = sample?.color;
      c.borderWidth = sample?.widthPt ?? 0;
    }
  }
  return { forCell, finish, topWidths, outerEdge };
}
