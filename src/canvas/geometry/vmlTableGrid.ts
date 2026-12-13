import type { CanvasBounds, CanvasTableCell, CaptionContinuation, CaptionPitch } from "../types.js";

export const wordTableId = /^flow_tbl_\d+(?:_row_\d+)?(?:_part_\d+)?$/;

// Page breaks split a caption into separate rectangles. Only their
// outside paragraphs can continue on another page. Save the measurement
// rule, never the old font size, line height or character positions.
const pitchCode: Record<CaptionPitch, string> = { nominal: "n", hangul: "h", flow: "f", unmeasured: "u", mark: "m", blank: "b" };

export function tableCaptionSuffix(layouts?: CanvasTableCell["paragraphLayouts"]) {
  const start = layouts?.[0]?.captionContinuation?.start;
  const end = layouts?.at(-1)?.captionContinuation?.end;
  return start || end ? "_wrap" + (start ? pitchCode[start] : "0") + (end ? pitchCode[end] : "0") : "";
}

export function captionContinuation(code: string | undefined, first: boolean, last: boolean): CaptionContinuation | undefined {
  if (!code) return;
  const decode = (c: string) => (Object.keys(pitchCode) as CaptionPitch[]).find(key => pitchCode[key] === c);
  const start = first ? decode(code[0]) : undefined;
  const end = last ? decode(code[1]) : undefined;
  return start || end ? { start, end } : undefined;
}

// Leave room in the shape id for its original name, inset and header markers.
const maxGridLength = 190;

/** Rectangles expose no boundary where every cell spans the same grid line.
 * Keep the cumulative offsets in hundredths of a point on the first rectangle
 * of that fragment. Fully visible axes need no additional data. */
export function tableGridSuffix(rows: CanvasTableCell[][], y: number[], x: number[]): string {
  if (!rows.some(row => row.some(c => (c.rowSpan ?? 1) > 1 || (c.colSpan ?? 1) > 1))) return "";
  const hiddenRows = rows.some(row => !row.length);
  const columnStarts = new Set<number>();
  for (const row of rows) for (const cell of row) columnStarts.add(cell.col);
  const axis = (values: number[]) => values.slice(1).map(v => Math.round(v * 100)).join("_");
  const parts = [];
  if (hiddenRows) parts.push("r" + axis(y));
  if (columnStarts.size < x.length - 1) parts.push("c" + axis(x));
  const grid = parts.join("_");
  return grid && grid.length <= maxGridLength ? "_grid_" + grid : "";
}

interface GridCell {
  row: number;
  col: number;
  bounds: CanvasBounds;
}

/** Keep the current visible edges after a move or Word's rounding to twips.
 * Reject the entire hint if a resize, insertion or deletion no longer fits. */
export function restoreTableGrid(grid: string, cells: GridCell[], rows: number[], cols: number[]) {
  if (grid.length > maxGridLength) return;
  const match = ("_" + grid).match(/^(?:_r(\d+(?:_\d+)*))?(?:_c(\d+(?:_\d+)*))?$/);
  if (!match) return;

  const close = (a: number, b: number) => Math.abs(a - b) <= 0.1;
  function axis(encoded: string | undefined, visible: number[]) {
    if (!encoded) return visible;
    const offsets = encoded.split("_");
    if (offsets.length < visible.length) return;
    const edges = [visible[0]];
    let next = 1;
    for (const value of offsets) {
      const offset = Number(value);
      if (!Number.isSafeInteger(offset)) return;
      const edge = Math.round((visible[0] + offset / 100) * 100) / 100;
      const current = close(edge, visible[next]) ? visible[next++] : edge;
      if (Math.round((current - edges[edges.length - 1]) * 100) < 100) return;
      edges.push(current);
    }
    if (next === visible.length && edges[edges.length - 1] === visible[next - 1]) return edges;
  }

  const y = axis(match[1], rows);
  const x = axis(match[2], cols);
  if (!y || !x) return;
  const width = x.length - 1;
  const area = width * (y.length - 1);
  // Apply the same allocation limit as native Word tables.
  if (area > 1_000_000 || cells.length > area) return;
  const covered = new Uint8Array(area);
  for (const { row, col, bounds } of cells) {
    if (!close(y[row], bounds.y) || !close(x[col], bounds.x)) return;
    const bottom = y.findIndex(v => close(v, bounds.y + bounds.height));
    const right = x.findIndex(v => close(v, bounds.x + bounds.width));
    if (bottom <= row || right <= col) return;
    for (let r = row; r < bottom; r++) {
      for (let c = col; c < right; c++) {
        const index = r * width + c;
        if (covered[index]) return;
        covered[index] = 1;
      }
    }
  }
  if (!covered.includes(0)) return { rows: y, cols: x };
}
