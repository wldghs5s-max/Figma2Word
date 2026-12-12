import type { CanvasCellBorders, CanvasTableCell, CanvasTableData } from "../types.js";
import type { wordBorderGrid } from "./wordTableBorders.js";

export interface WordTableSource {
  x: number;
  width: number;
  cells: CanvasTableCell[][];
  colWidthsPt: number[];
  headerRowCount: number;
  rowHeightsPt: number[];
  fixedRows: Set<number>;
  borders: ReturnType<typeof wordBorderGrid>;
  mergeBorders: Map<CanvasTableCell, CanvasCellBorders[]>;
}

/** Keep headers and labels that require several rows together. A shorter label
 * can stay in the first fragment, with blank cells continuing on later pages. */
function rowGroups(table: WordTableSource) {
  const groups = [];
  const continuations = new Map<number, CanvasTableCell[]>();
  for (let start = 0; start < table.cells.length;) {
    let end = start + 1;
    let minimum = 0;
    for (let r = start; r < end; r++) {
      minimum += table.rowHeightsPt[r];
      for (const cell of table.cells[r]) {
        if (!cell.rowSpan) continue;
        if (r < table.headerRowCount || cell.heightPt > table.rowHeightsPt[r]) {
          end = Math.max(end, r + cell.rowSpan);
          continue;
        }
        for (let next = r + 1; next < r + cell.rowSpan; next++) {
          const row = continuations.get(next) ?? [];
          row.push(cell);
          continuations.set(next, row);
        }
      }
    }
    groups.push({ start, end, minimum, continued: continuations.get(start) });
    start = end;
  }
  return groups;
}

function measure(table: WordTableSource, start: number, end: number, repeat: number, continued?: CanvasTableCell[]) {
  const select = <T>(rows: T[]) => [...rows.slice(0, repeat), ...rows.slice(start, end)];
  const rows = select(table.cells);
  if (continued) rows[repeat] = [...rows[repeat], ...continued].sort((a, b) => a.col - b.col);
  const cells = rows.map((row, r) => row.map(cell => {
    const copy = { ...cell, row: r, borders: { ...cell.borders! } };
    const parts = table.mergeBorders.get(cell);
    if (!parts || r < repeat) return copy;
    const from = Math.max(0, start - cell.row);
    const to = Math.min(parts.length, end - cell.row);
    // Use the actual sides at the cut, including any per-row border overrides.
    copy.rowSpan = to - from > 1 ? to - from : undefined;
    copy.borders = { ...parts[from], bottom: parts[to - 1].bottom };
    if (from) {
      // Preserve geometry and fill, without copying the label or inline images.
      copy.textRuns = [];
      copy.paragraphs = undefined;
      copy.paragraphLayouts = undefined;
      copy.firstLineLeadingPt = undefined;
      copy.heightPt = 0;
    }
    return copy;
  }));
  const heights = select(table.rowHeightsPt);
  const fixed = (r: number) => table.fixedRows.has(r < repeat ? r : start + r - repeat);
  table.borders.finish(cells);

  // A rule sits on the grid line. The widest stroke on each side sets that row's clearance.
  const tops = cells.map(() => 0);
  const bottoms = cells.map(() => 0);
  for (const row of cells) for (const cell of row) {
    const last = cell.row + (cell.rowSpan ?? 1) - 1;
    const top = cell.borders.top.widthPt / 2;
    const bottom = cell.borders.bottom.widthPt / 2;
    tops[cell.row] = Math.max(tops[cell.row], top);
    bottoms[last] = Math.max(bottoms[last], bottom);
    if (cell.rowSpan) cell.heightPt += top + bottom;
  }
  for (let r = 0; r < heights.length; r++) heights[r] += tops[r] + bottoms[r];
  // A merged cell may be the only content that sets a minimum for these rows.
  // An unmatched vMerge also needs its own measured height.
  for (const row of cells) for (const cell of row) {
    if (!cell.rowSpan) {
      if (!fixed(cell.row)) heights[cell.row] = Math.max(heights[cell.row], cell.heightPt);
      continue;
    }
    let stop = cell.row + cell.rowSpan;
    const available = heights.slice(cell.row, stop).reduce((a, b) => a + b, 0);
    if (available >= cell.heightPt) continue;
    while (stop > cell.row && fixed(stop - 1)) stop--;
    if (stop > cell.row) heights[stop - 1] += cell.heightPt - available;
  }
  for (const row of cells) for (const cell of row) {
    const total = cell.rowSpan
      ? heights.slice(cell.row, cell.row + cell.rowSpan).reduce((a, b) => a + b, 0)
      : heights[cell.row];
    cell.heightPt = Math.round(total * 100) / 100;
  }
  const data: CanvasTableData = {
    rowCount: cells.length,
    headerRowCount: repeat || Math.max(0, Math.min(end, table.headerRowCount) - start),
    colCount: table.colWidthsPt.length,
    colWidthsPt: table.colWidthsPt,
    rowHeightsPt: heights,
    cells,
  };
  const height = Math.round(heights.reduce((a, b) => a + b, 0) * 100) / 100;
  const above = tops[0];
  const below = bottoms[bottoms.length - 1];
  return { data, start, end, above, height, extent: above + height + below };
}

export type WordTableFragment = ReturnType<typeof measure>;

/** Fit complete fragments, so the last row is measured with the frame instead of insideH. */
export function* wordTableFragments(table: WordTableSource, remaining = Infinity, page = Infinity) {
  const groups = rowGroups(table);
  const header = table.headerRowCount;
  const headerMinimum = table.rowHeightsPt.slice(0, header).reduce((a, b) => a + b, 0);
  const body = headerMinimum < page ? groups.findIndex(group => group.start === header) : -1;
  let first = 0;
  while (first < groups.length) {
    const start = groups[first].start;
    let newPage = first > 0;
    let space = newPage ? page : remaining;
    let repeat = body > 0 && first >= body ? header : 0;
    const candidate = (last: number) => measure(table, start, groups[last].end, repeat, groups[first].continued);
    // Keep headers with the first body group if they fit together on an empty page.
    let low = !first && body > 0 ? body : first;
    let best = candidate(low);
    if (best.extent > page && (repeat || low > first)) {
      repeat = 0;
      low = first;
      best = candidate(low);
    }
    if (!newPage && best.extent > space && remaining < page) {
      newPage = true;
      space = page;
    }

    // The unbordered heights bound the search. Avoid measuring every prefix of a long table.
    let high = low;
    let minimum = repeat ? headerMinimum : 0;
    for (let i = first; i < groups.length; i++) {
      minimum += groups[i].minimum;
      if (minimum > space) break;
      high = Math.max(high, i);
    }
    // A single-page table usually fits at the upper bound on the first try.
    let mid = high;
    while (low < high) {
      const trial = candidate(mid);
      if (trial.extent <= space) {
        low = mid;
        best = trial;
      } else high = mid - 1;
      mid = Math.ceil((low + high) / 2);
    }
    yield { ...best, newPage };
    first = low + 1;
  }
}
