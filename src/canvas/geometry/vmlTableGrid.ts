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
  if (rows.length > maxGridLength) return;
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

// Two indices in 0..5 fit in one base-36 digit. Pad an odd row count with zero.
function packPairs(values: number[]) {
  let pairs = "";
  for (let i = 0; i < values.length; i += 2) pairs += (values[i] * 6 + (values[i + 1] ?? 0)).toString(36);
  return pairs;
}

function unpackPairs(text: string) {
  return Array.from(text, ch => parseInt(ch, 36)).flatMap(n => [Math.floor(n / 6), n % 6]);
}

// A vertical merge may hide only one boundary in a long table. When even
// runs are too long, store distinct heights once and two row indices per digit.
function packedRows(edges: number[]) {
  const heights: number[] = [];
  const indices: number[] = [];
  for (let r = 1; r < edges.length; r++) {
    const height = edges[r] - edges[r - 1];
    if (height < 100 || height >= 36 ** 3) return;
    let index = heights.indexOf(height);
    if (index === -1) {
      if (heights.length === 6) return;
      index = heights.push(height) - 1;
    }
    indices.push(index);
  }
  const values = heights.map(h => h.toString(36).padStart(3, "0")).join("");
  return "h" + indices.length + "_" + values + "_" + packPairs(indices);
}

function expandRows(grid: string) {
  const match = grid.match(/^h(\d{1,4})_((?:[0-9a-z]{3}){1,6})_([0-9a-z]+)(?=_|$)/);
  if (!match) return;
  const count = Number(match[1]);
  if (!count || count > maxExpandedRows || match[3].length !== Math.ceil(count / 2)) return;
  const heights = match[2].match(/.../g)!.map(n => parseInt(n, 36));
  const indices = unpackPairs(match[3]);
  if (count % 2 && indices.pop() !== 0) return;
  if (indices.some(n => n >= heights.length) || heights.some(h => h < 100)) return;
  let y = 0;
  const offsets = indices.map(i => y += heights[i]);
  return "r" + offsets.join("_") + grid.slice(match[0].length);
}

// A normal "p" field has a three-digit width in hundredths of a point
// per track and two digits per row. If it cannot fit, "q" stores a pair
// of small omissions as 6 * before + after. "t" additionally uses two
// digits per width in twips, only when the conversion is exact.
function packedColumns(x: number[], gaps: number[] | undefined, room: number) {
  if (1 + 2 * (x.length - 1) > room) return "";
  const widths = x.slice(1).map((v, i) => Math.round(v * 100) - Math.round(x[i] * 100));
  if (!widths.every(w => w >= 100 && w < 36 ** 3)) return "";
  const tracks = widths.map(w => w.toString(36).padStart(3, "0")).join("");
  if (gaps && x.length - 1 <= 36 && 2 + tracks.length + gaps.length <= room) {
    return "p" + tracks + "_" + gaps.map(n => n.toString(36)).join("");
  }
  let pairs = "";
  if (gaps) {
    if (!gaps.every(n => n >= 0 && n < 6)) return "";
    pairs = "_" + packPairs(gaps);
  }
  if (widths.every(w => w % 5 === 0 && w / 5 < 36 ** 2)) {
    return "t" + widths.map(w => (w / 5).toString(36).padStart(2, "0")).join("") + pairs;
  }
  return "q" + tracks + pairs;
}

// A scaled grid may have different widths but only a few distinct steps
// between them. Keep the first width and index signed steps in 0.01pt.
const stepOrigin = 36 ** 3 / 2;

function steppedWidths(widths: number[]) {
  if (widths.some(w => w >= 36 ** 3)) return;
  const steps = widths.slice(1).map((w, i) => w - widths[i] + stepOrigin);
  const palette = [...new Set(steps)];
  if (!steps.length || palette.length > 6 || palette.some(n => n < 0 || n >= 36 ** 3)) return;
  const codes = [widths[0], ...palette].map(n => n.toString(36).padStart(3, "0")).join("");
  return "g" + (widths.length - 1).toString(36) + codes + packPairs(steps.map(n => palette.indexOf(n)));
}

function readSteppedWidths(header: string, count: number) {
  const length = Math.ceil((count - 1) / 2);
  const raw = header.slice(2, header.length - length);
  if (!length || raw.length % 3 || raw.length < 6 || raw.length > 21) return;
  const [first, ...steps] = raw.match(/.../g)!.map(s => parseInt(s, 36));
  const indices = unpackPairs(header.slice(-length));
  if (count % 2 === 0 && indices.pop() !== 0) return;
  if (indices.some(i => i >= steps.length)) return;
  const widths = [first];
  for (const i of indices) widths.push(widths.at(-1)! + steps[i] - stepOrigin);
  if (widths.every(w => w >= 100 && w < 36 ** 3)) return widths;
}

function periodLength<T>(values: T[]) {
  return values.findIndex((_, i) => values.every((v, j) => v === values[j % (i + 1)])) + 1;
}

// Last resort for a long mixed-height table. The column count lets a short
// pattern repeat through a partial final period. Store exact twips in two
// (z) or three (y) digits, or hundredths of a point (v) after scaling.
function compactGrid(x: number[], y: number[], gaps?: number[]) {
  if (x.length < 2 || x.length > 37 || y.length > maxGridLength + 1) return "";
  const sizes = (axis: number[]) => axis.slice(1).map((v, i) => Math.round(v * 100) - Math.round(axis[i] * 100));
  const widths = sizes(x);
  // Half of a shared border can land between twips. In that case use
  // hundredths of a point, in two digits (e) or three (d) as needed.
  const steps = sizes(y);
  const precise = steps.some(h => h % 5 !== 0 || h / 5 >= 36 ** 2);
  const heights = precise ? steps : steps.map(h => h / 5);
  const rowDigits = precise && steps.some(h => h >= 36 ** 2) ? 3 : 2;
  const exact = widths.every(w => w % 5 === 0);
  const tracks = exact ? widths.map(w => w / 5) : widths;
  if (widths.some(w => w < 100) || tracks.some(w => w >= 36 ** 3) ||
      steps.some(h => h < 100 || h >= 36 ** 3)) return "";
  const period = periodLength(tracks);
  const format = !exact ? "v" : tracks.some(w => w >= 36 ** 2) ? "y" : "z";
  const encode = (n: number) => n.toString(36);
  const heightCode = (n: number) => encode(n).padStart(rowDigits, "0");
  let grid = format + encode(tracks.length - 1);
  grid += tracks.slice(0, period).map(w => encode(w).padStart(format === "z" ? 2 : 3, "0")).join("");
  if (precise) {
    const stepped = steppedWidths(widths);
    if (stepped && stepped.length < grid.length) grid = stepped;
    grid = (rowDigits === 3 ? "d" : "e") + grid;
  }

  // Empty dictionary means literal heights. Empty row indices mean all
  // boundaries are visible, so retain the row count to detect deletions.
  const unique = [...new Set(heights)];
  if (!heights.length) {
    if (!gaps) return "";
    grid += "_" + encode(gaps.length / 2) + "_";
  } else if (unique.length > 36 || rowDigits * unique.length + heights.length >= rowDigits * heights.length) {
    grid += "__" + heights.map(heightCode).join("");
  } else {
    grid += "_" + unique.map(heightCode).join("") + "_" + heights.map(h => encode(unique.indexOf(h))).join("");
  }
  if (gaps) {
    if (gaps.some(g => g < 0 || g >= tracks.length)) return "";
    const pairs = gaps.map(encode).join("").match(/../g)!;
    const patterns = [...new Set(pairs)];
    if (patterns.length > 6) return "";
    let packed = packPairs(pairs.map(p => patterns.indexOf(p)));
    if (precise) {
      // Row count comes from the heights. Store the period explicitly
      // so a truncated sequence cannot be mistaken for a shorter cycle.
      const length = periodLength([...packed]);
      packed = encode(length).padStart(2, "0") + packed.slice(0, length);
    }
    grid += "_" + patterns.join("") + "_" + packed;
  }
  return grid;
}

// Expand bounded fields to the same cumulative grid used by older hints.
// Geometry, omissions and complete cell coverage are still checked below.
function expandCompactGrid(grid: string, visibleRows: number) {
  const precise = /^[de]/.test(grid);
  const parts = (precise ? grid.slice(1) : grid).split("_");
  if ((parts.length !== 3 && parts.length !== 5) || /[^0-9a-z_]/.test(grid)) return;
  const [header, values, keys, patterns, packed] = parts;
  const decode = (s: string) => parseInt(s, 36);
  if (header.length < 4) return;
  const count = decode(header[1]) + 1;
  let widths: number[];
  if (header[0] === "g") {
    const expanded = readSteppedWidths(header, count);
    if (!expanded) return;
    widths = expanded;
  } else {
    const digits = header[0] === "z" ? 2 : 3;
    const unit = header[0] === "v" ? 1 : 5;
    if ((header.length - 2) % digits) return;
    widths = header.slice(2).match(digits === 2 ? /../g : /.../g)!.map(s => decode(s) * unit);
    if (widths.length > count || widths.some(w => w < 100)) return;
  }
  const offsets = (sizes: number[]) => {
    let end = 0;
    return sizes.map(v => end += v).join("_");
  };
  let result = "c" + offsets(Array.from({ length: count }, (_, i) => widths[i % widths.length]));
  let rows = visibleRows;
  if (keys) {
    const raw = values || keys;
    const rowDigits = grid[0] === "d" ? 3 : 2;
    if (raw.length % rowDigits || values.length > 36 * rowDigits) return;
    const heights = raw.match(rowDigits === 3 ? /.../g : /../g)!.map(s => decode(s) * (precise ? 1 : 5));
    if (heights.some(h => h < 100)) return;
    const sequence = values ? Array.from(keys, k => heights[decode(k)]) : heights;
    if (sequence.some(h => h === undefined)) return;
    rows = sequence.length;
    result = "r" + offsets(sequence) + "_" + result;
  } else if (precise || !patterns || rows < 1 || rows.toString(36) !== values) return;

  if (parts.length === 5) {
    if (!patterns || patterns.length % 2 || patterns.length > 12) return;
    const length = Math.ceil(rows / 2);
    let codes = packed;
    if (precise) {
      const pattern = packed.slice(2);
      if (!pattern || pattern.length !== decode(packed.slice(0, 2)) || pattern.length > length) return;
      codes = pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length);
    }
    if (codes.length !== length) return;
    const pairs = patterns.match(/../g)!.map(pair => Array.from(pair, decode));
    if (pairs.some(([left, right]) => left + right >= count)) return;
    const indices = unpackPairs(codes);
    if (rows % 2 && indices.pop() !== 0) return;
    if (indices.some(i => i >= pairs.length)) return;
    result += "_" + decimalGaps(indices.flatMap(i => pairs[i]), count);
  }
  return result;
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
    if (grid.length > maxGridLength) {
      const indexed = packedRows(edges);
      if (indexed && indexed.length < rowData.length) {
        rowData = indexed;
        grid = join(rowData, columns, omissions);
      }
    }
  }
  if (grid.length > maxGridLength && columns) {
    const packed = packedColumns(x, gaps, maxGridLength - (rowData ? rowData.length + 1 : 0));
    if (packed) grid = join(rowData, packed);
  }
  if (grid.length > maxGridLength) grid = compactGrid(x, hidden ? y : [], gaps);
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
  if (/^(?:[vyz]|[de][gvyz])/.test(grid)) {
    const expanded = expandCompactGrid(grid, rows.length - 1);
    if (!expanded) return;
    grid = expanded;
  }
  if (grid.startsWith("h")) {
    const expanded = expandRows(grid);
    if (!expanded) return;
    grid = expanded;
  }
  // Expand only the bounded column segment. The same geometry and coverage
  // checks below apply to either encoding, including moved or deleted cells.
  const packed = grid.match(/^(r[\dx_]+_)?([pqt])([0-9a-z]+)(?:_([0-9a-z]+))?$/);
  if (packed) {
    const [, prefix, format, tracks, pairs] = packed;
    const digits = format === "t" ? 2 : 3;
    if (tracks.length % digits || (format === "p" && (!pairs || tracks.length / digits > 36))) return;
    const offsets: number[] = [];
    let x = 0;
    for (let i = 0; i < tracks.length; i += digits) {
      x += parseInt(tracks.slice(i, i + digits), 36) * (format === "t" ? 5 : 1);
      offsets.push(x);
    }
    grid = (prefix ?? "") + "c" + offsets.join("_");
    if (pairs) {
      const counts = format === "p" ? Array.from(pairs, ch => parseInt(ch, 36)) : unpackPairs(pairs);
      if (counts.some(n => n >= offsets.length)) return;
      grid += "_" + decimalGaps(counts, offsets.length);
    }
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
