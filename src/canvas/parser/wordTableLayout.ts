import type { CanvasCellBorders, CanvasCellParagraph, CanvasTableCell, CanvasTableData, CanvasTextRun } from "../types.js";
import { needsBorderLines } from "../geometry/tableEdges.js";
import type { wordBorderGrid } from "./wordTableBorders.js";

export interface MeasuredCellParagraph {
  runs: CanvasTextRun[];
  layout: CanvasCellParagraph;
  heightPt: number;
  firstLineLeadingPt?: number;
}

/** Only add separators to the flat representation. The source runs may be
 * reused by several page-fit trials and still include empty paragraphs. */
export function wordCellContent(parts: MeasuredCellParagraph[]) {
  const textRuns: CanvasTextRun[] = [];
  for (const { runs } of parts) {
    if (!runs.length) continue;
    const last = textRuns.length - 1;
    if (last >= 0) textRuns[last] = { ...textRuns[last], text: textRuns[last].text + "\n" };
    textRuns.push(...runs);
  }
  return {
    textRuns,
    paragraphs: parts.length > 1 ? parts.map(p => p.runs) : undefined,
    paragraphLayouts: parts.map(p => p.layout),
    align: parts[0]?.layout.align ?? "left",
    firstLineLeadingPt: parts[0]?.firstLineLeadingPt,
  };
}

export interface WordTableSource {
  x: number;
  width: number;
  cells: CanvasTableCell[][];
  colWidthsPt: number[];
  headerRowCount: number;
  rowHeightsPt: number[];
  rowMarginsPt: { top: number; bottom: number }[];
  fixedRows: Set<number>;
  borders: ReturnType<typeof wordBorderGrid>;
  mergeBorders: Map<CanvasTableCell, CanvasCellBorders[]>;
  mergeParagraphs: Map<CanvasTableCell, MeasuredCellParagraph[]>;
}

/** Keep headers and tall single paragraphs together. Multi-paragraph labels
 * may continue at a paragraph boundary, even when the first row is short. */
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
        if (r < table.headerRowCount) {
          end = Math.max(end, r + cell.rowSpan);
          continue;
        }
        // A tall label needs only enough leading rows for the paragraph.
        // Keeping the whole merge together can force many blank rows off the page.
        let next = r + 1;
        if (!table.mergeParagraphs.has(cell)) {
          let available = table.rowHeightsPt[r] - table.rowMarginsPt[r].top;
          while (next < r + cell.rowSpan && available - table.rowMarginsPt[next - 1].bottom < cell.heightPt) {
            available += table.rowHeightsPt[next++];
          }
          end = Math.max(end, next);
        }
        for (; next < r + cell.rowSpan; next++) {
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

function blankContinuation(cell: CanvasTableCell) {
  cell.textRuns = [];
  cell.paragraphs = undefined;
  cell.paragraphLayouts = undefined;
  cell.firstLineLeadingPt = undefined;
  cell.heightPt = 0;
}

function measure(table: WordTableSource, start: number, end: number, repeat: number,
  consumed: ReadonlyMap<CanvasTableCell, number>, continued?: CanvasTableCell[]) {
  const split: { source: CanvasTableCell; copy: CanvasTableCell; more: boolean }[] = [];
  const nextParagraphs = new Map<CanvasTableCell, number>();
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
    if ((from || to < parts.length) && table.mergeParagraphs.has(cell)) {
      split.push({ source: cell, copy, more: to < parts.length });
    } else if (from) blankContinuation(copy);
    return copy;
  }));
  const heights = select(table.rowHeightsPt);
  const margins = select(table.rowMarginsPt);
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
  }
  for (let r = 0; r < heights.length; r++) heights[r] += tops[r] + bottoms[r];
  // A merged rectangle only touches the margins and strokes of its visible
  // first and last rows. Interior grid lines in other columns add usable space.
  const separateBorders = cells.some(row => row.some(needsBorderLines));
  const clearance = (row: number, last: number) =>
    margins[row].top + tops[row] + margins[last].bottom + bottoms[last];
  for (const row of cells) for (const cell of row) {
    const first = cell.row;
    const last = first + (cell.rowSpan ?? 1) - 1;
    cell.heightPt += clearance(first, last);
    // A VML outline already consumes its inner half. Standalone grid lines
    // need explicit insets in both the HWPX cell and the Word text box.
    cell.innerPaddingPt = {
      ...cell.innerPaddingPt,
      top: margins[first].top + (separateBorders ? tops[first] : 0),
      bottom: margins[last].bottom + (separateBorders ? bottoms[last] : 0),
    };
  }
  for (const { source, copy, more } of split) {
    const paragraphs = table.mergeParagraphs.get(source)!;
    const first = consumed.get(source) ?? 0;
    const stop = copy.row + (copy.rowSpan ?? 1);
    const available = heights.slice(copy.row, stop).reduce((a, b) => a + b, 0);
    let needed = clearance(copy.row, stop - 1);
    let next = first;
    // On the last fragment retain all remaining text and let flexible rows grow.
    while (next < paragraphs.length && (!more || needed + paragraphs[next].heightPt <= available + 0.01)) {
      needed += paragraphs[next++].heightPt;
    }
    if (more) nextParagraphs.set(source, next);
    if (next === first) blankContinuation(copy);
    else {
      Object.assign(copy, wordCellContent(paragraphs.slice(first, next)));
      copy.heightPt = needed;
      if (first > 0) copy.verticalAlign = "top";
    }
  }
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
  return { data, start, end, above, height, extent: above + height + below, nextParagraphs };
}

export type WordTableFragment = ReturnType<typeof measure>;

/** Fit complete fragments, so the last row is measured with the frame instead of insideH. */
export function* wordTableFragments(
  table: WordTableSource, remaining: number | ((firstGroupHeight: number) => number) = Infinity, page = Infinity
) {
  const groups = rowGroups(table);
  const header = table.headerRowCount;
  const headerMinimum = table.rowHeightsPt.slice(0, header).reduce((a, b) => a + b, 0);
  const body = headerMinimum < page ? groups.findIndex(group => group.start === header) : -1;
  let first = 0;
  let consumed = new Map<CanvasTableCell, number>();
  while (first < groups.length) {
    const start = groups[first].start;
    let newPage = first > 0;
    let repeat = body > 0 && first >= body ? header : 0;
    const candidate = (last: number) => measure(table, start, groups[last].end, repeat, consumed, groups[first].continued);
    // Keep headers with the first body group if they fit together on an empty page.
    let low = !first && body > 0 ? body : first;
    let best = candidate(low);
    if (best.extent > page && (repeat || low > first)) {
      repeat = 0;
      low = first;
      best = candidate(low);
    }
    // A preceding caption may need to move with the first printable group.
    // Resolve its page after measuring headers, merged cells and outer borders.
    let space = newPage ? page : typeof remaining === "number" ? remaining : remaining(best.extent);
    if (!newPage && best.extent > space && space < page) {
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
    // Only the selected page advances the paragraph cursor of each merge.
    consumed = best.nextParagraphs;
    yield { ...best, newPage };
    first = low + 1;
  }
}
