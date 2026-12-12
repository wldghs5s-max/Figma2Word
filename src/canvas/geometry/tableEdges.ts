import type { CanvasBounds, CanvasTableCell } from "../types.js";

/** A shared grid segment has the same address from either adjacent cell. */
export function tableEdges(tableId: string, cell: Pick<CanvasTableCell, "row" | "col" | "rowSpan" | "colSpan">,
  { x, y, width, height }: CanvasBounds) {
  const { row, col, rowSpan = 1, colSpan = 1 } = cell;
  const horizontal = (r: number, top: number) => ({
    id: `${tableId}_edge_h_${r}_${col}_${colSpan}`, x, y: top, width, height: 0,
  });
  const vertical = (c: number, left: number) => ({
    id: `${tableId}_edge_v_${row}_${c}_${rowSpan}`, x: left, y, width: 0, height,
  });
  return {
    top: horizontal(row, y), bottom: horizontal(row + rowSpan, y + height),
    left: vertical(col, x), right: vertical(col + colSpan, x + width),
  };
}

/** A VML rectangle has only one outline. Keep that compact form for plain grids. */
export function needsBorderLines({ borders }: CanvasTableCell) {
  if (!borders) return false;
  const first = borders.top;
  return Object.values(borders).some(edge =>
    (edge.style !== "SOLID" && edge.style !== "NONE") ||
    edge.style !== first.style || edge.widthPt !== first.widthPt || edge.color !== first.color);
}
