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
const maxExpandedRows = 1024;

function decimalGaps(counts: number[], width: number) {
  const digits = String(width - 1).length;
  return "s" + counts.map(n => String(n).padStart(digits, "0")).join("");
}

// Each row contributes one fixed-width pair of gridBefore/gridAfter counts.
// Include vertical continuations so a deleted rectangle never looks like an
// intentional gap. Decimal pairs keep alternating gaps within the VML id limit.
function omittedColumns(rows: CanvasTableCell[][], width: number) {
  if (rows.length * 2 > maxGridLength) return;
  const before = rows.map(() => width);
  const after = rows.map(() => width);
  for (const [r, row] of rows.entries()) {
    for (const cell of row) {
      const end = Math.min(rows.length, r + (cell.rowSpan ?? 1));
      for (let i = r; i < end; i++) {
        before[i] = Math.min(before[i], cell.col);
        after[i] = Math.min(after[i], width - cell.col - (cell.colSpan ?? 1));
      }
    }
  }
  if (before.some(Boolean) || after.some(Boolean)) return before.flatMap((n, i) => [n, after[i]]);
}

/** Keep hidden boundaries in hundredths of a point on the first actual
 * rectangle. An omitted outer column can hide the table origin itself. */
export function tableGridSuffix(rows: CanvasTableCell[][], y: number[], x: number[]): string {
  if (rows.every(row => row.length === x.length - 1)) return "";
  const gaps = omittedColumns(rows, x.length - 1);
  const columnStarts = new Set<number>();
  for (const row of rows) for (const cell of row) columnStarts.add(cell.col);
  const axis = (values: number[]) => values.slice(1).map(v => Math.round(v * 100)).join("_");
  const columns = gaps || columnStarts.size < x.length - 1 ? "c" + axis(x) : "";
  const hidden = rows.some(row => !row.length);
  const omissions = gaps ? decimalGaps(gaps, x.length - 1) : "";
  let rowData = hidden ? "r" + axis(y) : "";
  const join = (...parts: string[]) => parts.filter(Boolean).join("_");
  let grid = join(rowData, columns, omissions);
  if (hidden && grid.length > maxGridLength && rows.length <= maxExpandedRows) {
    // Long vertical merges often hide many equal heights, with a different
    // first or last row for a border. Retain the old format when it fits.
    const edges = y.map(v => Math.round(v * 100));
    const runs: string[] = [];
    for (let r = 0; r < rows.length; ) {
      const height = edges[r + 1] - edges[r];
      let end = r + 1;
      while (end < rows.length && edges[end + 1] - edges[end] === height) end++;
      runs.push(height + "x" + (end - r));
      r = end;
    }
    const shorter = "r" + runs.join("_");
    if (shorter.length < rowData.length) rowData = shorter;
    grid = join(rowData, columns, omissions);
  }
  // For wide sparse tables use three base-36 digits per individual width
  // (hundredths of a point) and one per omitted count. No loss of precision.
  if (grid.length > maxGridLength && gaps && x.length - 1 <= 36) {
    const widths = x.slice(1).map((v, i) => Math.round(v * 100) - Math.round(x[i] * 100));
    if (widths.every(w => w >= 100 && w < 36 ** 3)) {
      grid = join(rowData, "p" + widths.map(w => w.toString(36).padStart(3, "0")).join(""),
        gaps.map(n => n.toString(36)).join(""));
    }
  }
  return grid && grid.length <= maxGridLength ? "_grid_" + grid : "";
}

interface GridCell {
  row: number;
  col: number;
  bounds: CanvasBounds;
}

/** Keep the current visible edges after a move or Word's rounding to twips.
 * Reject the entire hint if a resize, insertion or deletion no longer fits. */
export function restoreTableGrid(grid: string, cells: GridCell[], rows: number[], cols: number[], firstCol: number) {
  if (grid.length > maxGridLength) return;
  // Expand only the bounded column segment. The same geometry and coverage
  // checks below apply to either encoding, including moved or deleted cells.
  const packed = grid.match(/^(r[\dx_]+_)?p((?:[0-9a-z]{3}){1,36})_([0-9a-z]+)$/);
  if (packed) {
    let x = 0;
    const offsets = packed[2].match(/.../g)!.map(token => x += parseInt(token, 36));
    const counts = Array.from(packed[3], ch => parseInt(ch, 36));
    if (counts.some(n => n >= offsets.length)) return;
    grid = (packed[1] ?? "") + "c" + offsets.join("_") + "_" + decimalGaps(counts, offsets.length);
  }
  const match = ("_" + grid).match(/^(?:_r(\d+(?:_\d+)*|\d+x\d+(?:_\d+x\d+)*))?(?:_c(\d+(?:_\d+)*)(?:_s(\d+))?)?$/);
  if (!match) return;
  const gaps = match[3];
  if (!gaps && firstCol !== 0) return;

  const close = (a: number, b: number) => Math.abs(a - b) <= 0.1;
  function axis(encoded: string | undefined, visible: number[], sparse = false) {
    if (!encoded) return visible;
    const offsets = [0];
    for (const token of encoded.split("_")) {
      if (!token.includes("x")) {
        offsets.push(Number(token));
        continue;
      }
      const [height, count] = token.split("x").map(Number);
      if (!count || offsets.length + count - 1 > maxExpandedRows || height < 100) return;
      for (let n = 0; n < count; n++) offsets.push(offsets[offsets.length - 1] + height);
    }
    if (offsets.length < visible.length || !offsets.every(Number.isSafeInteger)) return;
    // In a sparse table only left edges are reliable. The rightmost
    // starting rectangle need not reach the end of the table.
    const lead = sparse ? cells.reduce((min, cell) => Math.min(min, cell.col), offsets.length) : 0;
    if (lead >= offsets.length - 1) return;
    const origin = visible[0] - offsets[lead] / 100;
    const edges: number[] = [];
    let next = 0;
    for (const offset of offsets) {
      const edge = Math.round((origin + offset / 100) * 100) / 100;
      const current = close(edge, visible[next]) ? visible[next++] : edge;
      if (edges.length && Math.round((current - edges[edges.length - 1]) * 100) < 100) return;
      edges.push(current);
    }
    if (next === visible.length && (sparse || edges[edges.length - 1] === visible[next - 1])) return edges;
  }

  // A vertical merge may extend below the last row with a visible start.
  const bottom = cells.reduce((max, c) => Math.max(max, c.bounds.y + c.bounds.height), rows.at(-1)!);
  const y = axis(match[1], [...rows.slice(0, -1), Math.round(bottom * 100) / 100]);
  const x = gaps ? axis(match[2], cols.slice(0, -1), true) : axis(match[2], cols);
  if (!y || !x) return;
  const width = x.length - 1;
  const area = width * (y.length - 1);
  // Apply the same allocation limit as native Word tables.
  if (area > 1_000_000 || cells.length > area) return;
  const covered = new Uint8Array(area);
  if (gaps) {
    const digits = String(width - 1).length;
    if (gaps.length !== (y.length - 1) * 2 * digits) return;
    for (let r = 0; r < y.length - 1; r++) {
      const i = r * 2 * digits;
      const left = Number(gaps.slice(i, i + digits));
      const right = Number(gaps.slice(i + digits, i + 2 * digits));
      if (left + right >= width || (r === 0 && left !== firstCol)) return;
      const start = r * width;
      covered.fill(1, start, start + left);
      covered.fill(1, start + width - right, start + width);
    }
  }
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
