import { gridTrackSizes } from "../geometry/gridTrackSizes.js";
import type { CanvasCellBorders, CanvasCellParagraph, CanvasTableCell, CanvasTableData, CanvasTextRun } from "../types.js";
import { needsBorderLines } from "../geometry/tableEdges.js";
import type { wordBorderGrid } from "./wordTableBorders.js";

// Twip values can differ by floating-point noise after summing rows or
// subtracting insets. Use the same tolerance for pruning and final fitting.
const fitTolerancePt = 1e-6;

export interface MeasuredCellParagraph {
  runs: CanvasTextRun[];
  layout: CanvasCellParagraph;
  heightPt: number;
  firstLineLeadingPt?: number;
  keepHeightPt?: number;
  keepLines?: boolean;
  keepNext?: boolean;
  repeat?: (offset: number) => MeasuredCellParagraph;
  takeLines?: (first: number, available: number) => {
    part: MeasuredCellParagraph; nextLine: number; orphan: boolean; widow: boolean;
  };
}

/** Cell auto spacing and mixed fonts depend on the visible runs. Grow a
 * measured prefix from this page's first line, then refine the cut. Avoid
 * remeasuring the entire remaining paragraph on every continuation page. */
export function cellLineFragments(
  count: number, widowControl: boolean, measure: (first: number, end: number) => MeasuredCellParagraph
): NonNullable<MeasuredCellParagraph["takeLines"]> {
  return (first, available) => {
    let end = first + 1;
    let part = measure(first, end);
    let high = end;
    while (end < count && part.heightPt <= available + fitTolerancePt) {
      high = Math.min(count, end + (end - first));
      const trial = measure(first, high);
      if (trial.heightPt > available + fitTolerancePt) break;
      part = trial;
      end = high;
    }
    while (high - end > 1) {
      const mid = Math.floor((end + high) / 2);
      const trial = measure(first, mid);
      if (trial.heightPt > available + fitTolerancePt) high = mid;
      else {
        part = trial;
        end = mid;
      }
    }
    if (widowControl && end === count - 1 && end - first > 2) {
      end--;
      part = measure(first, end);
    }
    return {
      part, nextLine: end < count ? end : 0,
      orphan: widowControl && end === 1,
      widow: widowControl && end === count - 1,
    };
  };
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

type RepeatedHeader = { cells: CanvasTableCell[][]; rowHeightsPt: number[] };

export interface WordTableSource {
  wordAutoWidth?: boolean;
  rowRules?: Omit<NonNullable<CanvasTableData["wordRowRules"]>[number], "measuredPt">[];
  repeatHeader?: (count: number, offset: number) => RepeatedHeader;
  x: number;
  width: number;
  cells: CanvasTableCell[][];
  colWidthsPt: number[];
  headerRowCount: number;
  rowHeightsPt: number[];
  rowMarginsPt: { top: number; bottom: number }[];
  fixedRows: Set<number>;
  splittableRows: Set<number>;
  borders: ReturnType<typeof wordBorderGrid>;
  mergeBorders: Map<CanvasTableCell, CanvasCellBorders[]>;
  splitParagraphs: Map<CanvasTableCell, MeasuredCellParagraph[]>;
}

/** Keep a short merged label with its leading rows. An oversized group
 * must still expose the row boundaries where either column can continue. */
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
        if ((table.splitParagraphs.get(cell)?.length ?? 0) <= 1) {
          let next = r + 1;
          let available = table.rowHeightsPt[r] - table.rowMarginsPt[r].top;
          while (next < r + cell.rowSpan &&
              cell.heightPt > available - table.rowMarginsPt[next - 1].bottom + fitTolerancePt) {
            available += table.rowHeightsPt[next++];
          }
          end = Math.max(end, next);
        }
        // Keep every possible cut, including the inside of a preferred
        // group. Another sheet can have less room than this one.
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
  const singleRow = (start: number) => ({
    start, end: start + 1, minimum: table.rowHeightsPt[start], continued: continuations.get(start),
  });
  return { groups, singleRow };
}

function blankContinuation(cell: CanvasTableCell) {
  cell.textRuns = [];
  cell.paragraphs = undefined;
  cell.paragraphLayouts = undefined;
  cell.firstLineLeadingPt = undefined;
  cell.heightPt = 0;
}

interface CellCursor {
  paragraph: number;
  line: number;
}

/** Only a selected fragment advances this position. A merged cell can
 * leave a short band empty and start on the next sheet instead. */
function cellFragment(
  parts: MeasuredCellParagraph[], cursor: CellCursor | undefined, room: number, page: number, forceFirst: boolean,
  options?: { nextRoom?: () => number; fillFixed?: boolean; keepWhole?: boolean }
) {
  let { paragraph, line } = cursor ?? { paragraph: 0, line: 0 };
  const visible: MeasuredCellParagraph[] = [];
  let used = 0;
  let widow = false;
  let splitKeep = false;
  while (paragraph < parts.length) {
    const source = parts[paragraph];
    // Move the whole group only if a fresh sheet can hold it. Otherwise
    // use the existing paragraph and line cuts to guarantee progress.
    const group = !line && source.keepHeightPt && used + source.keepHeightPt > room + fitTolerancePt
      ? source.keepHeightPt : 0;
    if (group && (visible.length || !forceFirst) && options?.nextRoom &&
        group <= options.nextRoom() + fitTolerancePt) break;
    // Preserve intact paragraphs unless the selected fixed cells would
    // overflow. A continuation can always use its remaining lines.
    const limit = options?.fillFixed && !source.keepLines ? room - used : page;
    const split = line > 0 || (!options?.keepWhole && source.heightPt > limit + fitTolerancePt && room < Infinity);
    const selection = split ? source.takeLines?.(line, room - used) : undefined;
    const part = selection?.part ?? source;
    if ((visible.length || !forceFirst) && (selection?.orphan || used + part.heightPt > room + fitTolerancePt)) break;
    if (group && group <= page + fitTolerancePt) splitKeep = true;
    visible.push(part);
    used += part.heightPt;
    line = selection?.nextLine ?? 0;
    if (line) {
      widow = !!selection?.widow;
      break;
    }
    paragraph++;
  }
  return { visible, used, widow, splitKeep, next: { paragraph, line }, more: paragraph < parts.length };
}

function applyFragment(copy: CanvasTableCell, cursor: CellCursor | undefined, fragment: ReturnType<typeof cellFragment>) {
  if (!fragment.visible.length) return blankContinuation(copy);
  Object.assign(copy, wordCellContent(fragment.visible));
  copy.heightPt = fragment.used;
  if (cursor?.paragraph || cursor?.line) copy.verticalAlign = "top";
}

interface RowSlice {
  row: number;
  cells: CanvasTableCell[];
  height: number;
  next?: CellCursor[];
}

/** The frame, header and shared margins have to fit again on each page.
 * Keep the original row untouched while testing how many later rows fit. */
function sliceRow(
  table: WordTableSource, row: number, available: number, standalone: number, cursors: CellCursor[] | undefined,
  capacity: number, nextCapacity: () => number
): RowSlice | undefined {
  if (row < table.headerRowCount || !table.splittableRows.has(row)) return;
  const { top, bottom } = table.rowMarginsPt[row];
  const room = available - top - bottom;
  // A partial page is an optional start. Keep intact paragraphs and
  // widow protection even when forcing a first line would make progress.
  const partial = available < capacity - fitTolerancePt;
  if (partial && room <= 0) return;
  // A later paragraph can occupy a sheet without the repeated heading.
  // Only veto the whole split if it cannot fit even on that sheet.
  const fullRoom = standalone - top - bottom;
  const nextRoom = () => nextCapacity() - top - bottom;
  const cells: CanvasTableCell[] = [];
  const next: CellCursor[] = [];
  let more = false;
  let height = 0;
  let original = 0;
  for (const [i, cell] of table.cells[row].entries()) {
    const parts = table.splitParagraphs.get(cell);
    // Merge boundaries and progress are keyed by the original anchor.
    if (cell.rowSpan) {
      cells.push(cell);
      next.push({ paragraph: 0, line: 0 });
      continue;
    }
    if (!parts) return;
    if (!cursors && parts.some(p => p.heightPt > fullRoom + fitTolerancePt && !p.takeLines)) return;
    original = Math.max(original, cell.heightPt);
    const cursor = cursors?.[i];
    const fragment = cellFragment(parts, cursor, room, capacity - top - bottom, !partial, { nextRoom });
    if (partial && !fragment.visible.length && parts.length) return;
    const copy = { ...cell };
    applyFragment(copy, cursor, fragment);
    cells.push(copy);
    next.push(fragment.next);
    more ||= fragment.more;
    height = Math.max(height, fragment.used);
  }
  // Do not shrink a row enlarged by its minimum height rather than its text.
  if (!cursors && (!more || table.rowHeightsPt[row] > original + top + bottom + fitTolerancePt)) return;
  return { row, cells, height: height + top + bottom, next: more ? next : undefined };
}

interface MergePiece {
  source: CanvasTableCell;
  cell: CanvasTableCell;
  room: number;
  maxRoom: number;
  more: boolean;
  splitLine: boolean;
  splitKeep: boolean;
  brokenLink?: MeasuredCellParagraph;
  used: number;
  overfull: boolean;
  widow: boolean;
}

/** The original paragraph identifies an edge in its own cell. Equal
 * labels or equal counts of separated paragraphs are not equivalent. */
function brokenLink(parts: MeasuredCellParagraph[], next: CellCursor) {
  if (next.line || next.paragraph >= parts.length) return;
  const previous = parts[next.paragraph - 1];
  return previous?.keepNext ? previous : undefined;
}

/** If preserving each paragraph would clip a fixed merge, try the same
 * line cuts used for oversized cells. Commit only a complete fit without
 * changing the row cuts or any neighboring column. */
function fitFixedLines(parts: MeasuredCellParagraph[], pieces: MergePiece[]) {
  let cursor: CellCursor = { paragraph: 0, line: 0 };
  const page = pieces.reduce((max, p) => Math.max(max, p.room), 0);
  const placements = pieces.map(({ room }) => {
    const start = cursor;
    const fragment = cellFragment(parts, start, room, page, false, { fillFixed: true });
    cursor = fragment.next;
    return { start, fragment };
  });
  if (cursor.paragraph < parts.length) return;
  for (const [i, { cell, source }] of pieces.entries()) {
    const height = cell.heightPt;
    const { start, fragment } = placements[i];
    pieces[i].overfull = false;
    pieces[i].used = fragment.used;
    // Keep a complete fit as the fallback if there is no shared row cut
    // that also avoids leaving a single final line on the next sheet.
    pieces[i].widow = fragment.widow;
    pieces[i].splitKeep = fragment.splitKeep;
    pieces[i].splitLine = !!start.line || !!fragment.next.line;
    pieces[i].brokenLink = brokenLink(parts, fragment.next);
    cell.verticalAlign = source.verticalAlign;
    applyFragment(cell, start, fragment);
    cell.heightPt = height;
  }
}

/** Reserve enough room for the tail before postponing any group. Walking
 * backwards over whole paragraphs finds the earliest safe start per piece
 * in linear time, even when many groups cross a page boundary. */
function fitMergedParagraphs(parts: MeasuredCellParagraph[], pieces: MergePiece[]) {
  if (pieces.length < 2) return;
  if (pieces.some(p => p.overfull)) return fitFixedLines(parts, pieces);
  if (pieces.some(p => p.splitLine) || !parts.some(p => p.keepHeightPt)) return;
  const largest = pieces.reduce((max, p) => Math.max(max, p.maxRoom), 0);
  const earliest = new Array<number>(pieces.length);
  let first = parts.length;
  for (let i = pieces.length - 1; i >= 0; i--) {
    let free = pieces[i].room;
    while (first && parts[first - 1].heightPt <= free + fitTolerancePt) {
      free -= parts[--first].heightPt;
    }
    earliest[i] = first;
  }
  if (first) return;
  for (const [i, { cell, source, room }] of pieces.entries()) {
    let free = room;
    pieces[i].splitKeep = false;
    const start = first;
    while (first < parts.length) {
      const { keepHeightPt, heightPt } = parts[first];
      if (heightPt > free + fitTolerancePt) break;
      const next = pieces[i + 1];
      if (keepHeightPt && keepHeightPt > free + fitTolerancePt && next) {
        if (first >= earliest[i + 1] && keepHeightPt <= next.room + fitTolerancePt) break;
        // A plain keepNext can move text within the available slots.
        // Only a protected group justifies moving other columns when
        // all content already fits the original row cuts.
        if (parts[first].keepLines && keepHeightPt <= largest + fitTolerancePt) pieces[i].splitKeep = true;
      }
      free -= heightPt;
      first++;
    }
    const height = cell.heightPt;
    pieces[i].used = room - free;
    pieces[i].brokenLink = brokenLink(parts, { paragraph: first, line: 0 });
    if (first === start) blankContinuation(cell);
    else Object.assign(cell, wordCellContent(parts.slice(start, first)));
    cell.verticalAlign = start ? "top" : source.verticalAlign;
    cell.heightPt = height;
  }
}

function horizontalInsets(cells: CanvasTableCell[][]) {
  // A rule sits on the grid line. The widest stroke on each side sets that row's clearance.
  const tops = cells.map(() => 0);
  const bottoms = cells.map(() => 0);
  for (const row of cells) for (const cell of row) {
    const last = cell.row + (cell.rowSpan ?? 1) - 1;
    const top = cell.borders!.top.widthPt / 2;
    const bottom = cell.borders!.bottom.widthPt / 2;
    tops[cell.row] = Math.max(tops[cell.row], top);
    bottoms[last] = Math.max(bottoms[last], bottom);
  }
  return { tops, bottoms };
}

function measure(table: WordTableSource, start: number, end: number, repeat: number,
  consumed: ReadonlyMap<CanvasTableCell, CellCursor>, page: number, continued?: CanvasTableCell[], slice?: RowSlice,
  headingRows?: RepeatedHeader, tracked?: ReadonlySet<CanvasTableCell>,
  alignment?: { keepRooms?: ReadonlyMap<CanvasTableCell, number>; deferred?: CanvasTableCell }) {
  let pieces: MergePiece[] | undefined;
  const split: { source: CanvasTableCell; copy: CanvasTableCell; more: boolean }[] = [];
  const nextMerged = new Map<CanvasTableCell, CellCursor>();
  let carryLastRow = false;
  const select = <T>(rows: T[], heading = rows) => [...heading.slice(0, repeat), ...rows.slice(start, end)];
  const rows = select(table.cells, headingRows?.cells);
  const heights = select(table.rowHeightsPt, headingRows?.rowHeightsPt);
  if (slice) {
    const index = repeat + slice.row - start;
    rows[index] = slice.cells;
    heights[index] = slice.height;
  }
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
    // The last row itself may be spread over multiple sheets. Likewise a
    // new slice of the anchor row still starts at offset zero in the merge.
    const more = to < parts.length || (!!slice?.next && slice.row < cell.row + parts.length);
    if (from || more || consumed.has(cell) || cell.row + parts.length === end) {
      split.push({ source: cell, copy, more });
    }
    return copy;
  }));
  const margins = select(table.rowMarginsPt);
  const fixed = (r: number) => table.fixedRows.has(r < repeat ? r : start + r - repeat);
  table.borders.finish(cells);

  const { tops, bottoms } = horizontalInsets(cells);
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
  const innerPage = page - tops[0] - bottoms[bottoms.length - 1];
  const heading = heights.slice(0, repeat).reduce((a, b) => a + b, 0);
  for (const { source, copy, more } of split) {
    const paragraphs = table.splitParagraphs.get(source)!;
    const cursor = consumed.get(source);
    const stop = copy.row + (copy.rowSpan ?? 1);
    const inset = clearance(copy.row, stop - 1);
    const available = heights.slice(copy.row, stop).reduce((a, b) => a + b, 0) - inset;
    const capacity = innerPage - heading - inset;
    // A tall label can outlive all its neighboring rows. On the last
    // row use the free page space before carrying any remaining lines.
    const last = stop === heights.length;
    let room = more ? available : Infinity;
    if (!more && last && source.row >= table.headerRowCount &&
        table.splittableRows.has(end - 1) && source.heightPt > capacity + fitTolerancePt) {
      room = innerPage - heights.slice(0, copy.row).reduce((a, b) => a + b, 0) - inset;
    }
    // A trial cannot predict the final row cuts, repeated headings or
    // the other column's height. Repack only the selected rectangles.
    // A deferred paragraph can be taller than this sheet's body under
    // its headings. Leave it intact for the next sheet's actual capacity.
    const keepRooms = alignment?.keepRooms;
    const fragment = cellFragment(paragraphs, cursor, room, capacity, !more, alignment && {
      nextRoom: keepRooms && (() => keepRooms.get(source) ?? 0),
      keepWhole: more && source === alignment.deferred,
    });
    if (tracked?.has(source)) {
      // A later piece can receive rows from its predecessor. Evaluate
      // linked groups against the full body below this sheet's repeated
      // heading, but never reclaim the ordinary rows before the merge.
      const maxRoom = cursor ? Math.max(available, capacity) : available;
      (pieces ??= []).push({ source, cell: copy, room: available, maxRoom, used: fragment.used, more: more || fragment.more,
        splitLine: !!cursor?.line || !!fragment.next.line, splitKeep: fragment.splitKeep,
        brokenLink: brokenLink(paragraphs, fragment.next), widow: fragment.widow,
        overfull: fragment.used > available + fitTolerancePt &&
          heights.slice(copy.row, stop).every((_, i) => fixed(copy.row + i)) });
    }
    applyFragment(copy, cursor, fragment);
    copy.heightPt += inset;
    if (more || last) nextMerged.set(source, fragment.next);
    if (!more && fragment.more) carryLastRow = true;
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
    if (cell.heightPt <= available + fitTolerancePt) continue;
    while (stop > cell.row && fixed(stop - 1)) stop--;
    if (stop > cell.row) heights[stop - 1] += cell.heightPt - available;
  }
  // Budget a cut in the final row before quantizing the grid. Subtracting
  // its raw height from a rounded extent can invent a fraction of a point
  // of overhead and make a full-page paragraph appear indivisible.
  const lastRow = heights.length - 1;
  let lastRowRoom = innerPage - tops[lastRow] - bottoms[lastRow];
  for (let i = 0; i < lastRow; i++) lastRowRoom -= heights[i];
  const rowHeightsPt = gridTrackSizes(heights);
  for (const row of cells) for (const cell of row) {
    const total = cell.rowSpan
      ? rowHeightsPt.slice(cell.row, cell.row + cell.rowSpan).reduce((a, b) => a + b, 0)
      : rowHeightsPt[cell.row];
    cell.heightPt = Math.round(total * 100) / 100;
  }
  const data = {
    ...(table.wordAutoWidth ? { wordAutoWidth: true, wordAutoGridPt: [...table.colWidthsPt] } : {}),
    ...(table.rowRules && !start && end === table.cells.length && !slice && !repeat && !continued && {
      wordRowRules: table.rowRules.map((rule, i) => ({ ...rule, measuredPt: rowHeightsPt[i] })),
    }),
    rowCount: cells.length,
    headerRowCount: repeat || Math.max(0, Math.min(end, table.headerRowCount) - start),
    colCount: table.colWidthsPt.length,
    colWidthsPt: table.colWidthsPt,
    rowHeightsPt,
    cells,
  } satisfies CanvasTableData;
  const height = Math.round(rowHeightsPt.reduce((a, b) => a + b, 0) * 100) / 100;
  const above = tops[0];
  const below = bottoms[bottoms.length - 1];
  const bodyTop = heading + (tops[repeat] ?? 0);
  return { data, start, end, above, bodyTop, height, extent: above + height + below, lastRowRoom, nextMerged, carryLastRow, pieces };
}

export type WordTableFragment = ReturnType<typeof measure> & { continuation: number };

interface BufferedPage {
  part: WordTableFragment & { newPage: boolean };
  page: number;
  space: number;
  repeat: number;
  omittedHeader: number;
  headingRows?: RepeatedHeader;
}

/** The first and last rows of each piece contribute padding. Work
 * backwards to find how much text must already have been placed at
 * each row, even if every future sheet has the largest body height. */
function paddedMergePrefixes(
  table: WordTableSource, start: number, span: number, parts: MeasuredCellParagraph[], room: number, body: number,
  ruleBefore: (row: number) => number
) {
  const offsets = [0];
  for (let r = start; r < start + span; r++) {
    const join = r === start ? 0 : ruleBefore(r);
    offsets.push(offsets[offsets.length - 1] + table.rowHeightsPt[r] + join);
  }
  const breaks = [0];
  let height = 0;
  let groupEnd = 0;
  for (const part of parts) {
    // For a label requiring internal line cuts, use the measured line
    // path instead of treating a partial paragraph as a whole one.
    if (part.takeLines && !part.keepLines && part.heightPt > room + fitTolerancePt) return;
    if (part.keepHeightPt && part.keepHeightPt <= room + fitTolerancePt) groupEnd = height + part.keepHeightPt;
    height += part.heightPt;
    if (height >= groupEnd - fitTolerancePt) breaks.push(height);
  }
  const needed = new Array<number>(span + 1);
  needed[span] = height;
  const candidates: { end: number; cost: number }[] = [];
  let first = 0;
  for (let i = span - 1; i > 0; i--) {
    // Each possible end needs its suffix plus the bottom margin. The
    // top margin depends only on i. A sliding minimum visits each end
    // once, without trying every pair of physical rows.
    const end = i + 1;
    const cost = needed[end] - offsets[end] + table.rowMarginsPt[start + i].bottom;
    while (candidates.length > first && candidates[candidates.length - 1].cost >= cost) candidates.pop();
    candidates.push({ end, cost });
    // A new piece starts below the previous row's rule. Only the rules
    // between rows that remain together contribute to its usable height.
    const origin = offsets[i] + ruleBefore(start + i);
    while (first < candidates.length && offsets[candidates[first].end] - origin > body + fitTolerancePt) first++;
    const min = origin + table.rowMarginsPt[start + i].top + (candidates[first]?.cost ?? Infinity);
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (breaks[mid] < min - fitTolerancePt) low = mid + 1;
      else high = mid;
    }
    needed[i] = breaks[low] ?? Infinity;
  }
  return needed;
}

/** Resolve borders and page capacities once for all attempts to realign
 * a closed set of merges. Only the paragraph and row constraints vary. */
function mergeAlignment(
  table: WordTableSource, frames: BufferedPage[], plan: ReturnType<typeof rowGroups>,
  tracked: ReadonlySet<CanvasTableCell>
) {
  if (!frames.some(f => f.part.pieces?.some(p => p.overfull || p.widow || p.splitKeep))) return;
  if (frames.some(f => f.part.continuation)) return;
  const begin = frames[0].part.start;
  const limit = frames[frames.length - 1].part.end;
  if (plan.singleRow(begin).continued || (limit < table.cells.length && plan.singleRow(limit).continued)) return;
  // Resolve the unbroken grid once for this closed block. At the outside
  // of a merge, measure adds the half stroke and then removes it as an
  // inset. Inside it, both halves are usable, even for rules in other columns.
  const grid = table.cells.slice(begin, limit).map((row, r) =>
    row.map(cell => ({ ...cell, row: r, borders: { ...cell.borders! } })));
  table.borders.finish(grid);
  const { tops, bottoms } = horizontalInsets(grid);
  const ruleBefore = (r: number) => bottoms[r - begin - 1] + tops[r - begin];
  const largest = new Map<CanvasTableCell, number>();
  for (const { part } of frames) for (const { source, maxRoom } of part.pieces ?? []) {
    largest.set(source, Math.max(largest.get(source) ?? 0, maxRoom));
  }
  let maxBody = 0;
  for (let { part, space, repeat, headingRows } of frames) {
    for (let r = 0; r < repeat; r++) space -= headingRows?.rowHeightsPt[r] ?? table.rowHeightsPt[r];
    for (let r = part.start; r < table.headerRowCount; r++) space -= table.rowHeightsPt[r];
    maxBody = Math.max(maxBody, space);
  }
  return { table, frames, plan, tracked, begin, limit, ruleBefore, largest, maxBody };
}

/** Intersect the allowed row boundaries across merged cells, then verify
 * a complete replacement on the original sheets. */
function alignMergedRows(
  context: NonNullable<ReturnType<typeof mergeAlignment>>,
  { existing, growable }: {
    existing?: ReadonlySet<MeasuredCellParagraph>;
    growable?: ReadonlyMap<CanvasTableCell, number>;
  } = {}
) {
  const { table, frames, plan, tracked, begin, limit, ruleBefore, largest, maxBody } = context;
  const spare = new Map<CanvasTableCell, number>();
  const spent = new Map<CanvasTableCell, number>();
  const paddedCells = new Set<CanvasTableCell>();
  const limits = new Map<number, { cell: CanvasTableCell; maxSpent: number }[]>();
  const blocked = new Set<number>();
  // Auto and minimum rows already include the measured heights of
  // neighboring cells. Prefer a cut that fits these tracks unchanged.
  for (let r = Math.max(table.headerRowCount, begin); r < limit; r++) {
    for (const cell of table.cells[r]) {
      if (!cell.rowSpan) continue;
      const parts = table.splitParagraphs.get(cell);
      if (!parts) return;
      const stop = r + cell.rowSpan;
      const lastFlexible = growable?.get(cell);
      // Every interior cut leaves the last row available. The measured
      // page extent alone bounds this cell, so no prefix limits are used.
      if (lastFlexible === stop - 1) continue;
      const capacity = existing ? 0 : largest.get(cell) ?? 0;
      let height = 0;
      let padded = false;
      for (let j = r; j < stop; j++) {
        const join = j === r ? 0 : ruleBefore(j);
        height += table.rowHeightsPt[j] + join;
        const margin = table.rowMarginsPt[j];
        if (margin.top || margin.bottom || join) padded = true;
      }
      const needed = padded ? paddedMergePrefixes(table, r, cell.rowSpan, parts, capacity, maxBody, ruleBefore) : undefined;
      if (needed) paddedCells.add(cell);
      const top = needed ? table.rowMarginsPt[r].top : 0;
      const bottom = needed ? table.rowMarginsPt[stop - 1].bottom : 0;
      const slack = height - top - bottom - parts.reduce((sum, p) => sum + p.heightPt, 0);
      if (slack < -fitTolerancePt && lastFlexible === undefined) return;
      spare.set(cell, Math.max(0, slack));
      let i = 0;
      let text = 0;
      let groupEnd = 0;
      let rows = 0;
      for (let end = r + 1; end < stop; end++) {
        rows += table.rowHeightsPt[end - 1] + (end === r + 1 ? 0 : ruleBefore(end - 1));
        const prefix = rows - top - (needed ? table.rowMarginsPt[end - 1].bottom : 0);
        // Find the first boundary whose suffix fits below this row.
        // A linked group that fits a slot counts as a single paragraph.
        // Larger groups still permit ordinary paragraph cuts.
        if (needed) {
          text = needed[end - r];
        } else {
          while (i < parts.length && (text + slack < rows - fitTolerancePt || text < groupEnd - fitTolerancePt)) {
            const part = parts[i++];
            if (part.keepHeightPt && part.keepHeightPt <= capacity + fitTolerancePt) {
              groupEnd = text + part.keepHeightPt;
            }
            text += part.heightPt;
          }
        }
        // Defer the suffix fit to measure while the final piece still
        // has a row that can grow. A cut past that row loses this option.
        if (lastFlexible !== undefined && end <= lastFlexible) continue;
        if (text <= prefix + fitTolerancePt) {
          // A cut that works at the start may no longer fit after earlier
          // sheets have left some of the merge empty. Record only cuts
          // whose paragraph prefix needs part of that remaining space.
          if (prefix - text < slack - fitTolerancePt) {
            const list = limits.get(end) ?? [];
            list.push({ cell, maxSpent: prefix - text });
            limits.set(end, list);
          }
          continue;
        }
        // A paragraph taller than every possible slot already needs line
        // cuts. Let measure check just the selected cut with its real cursor
        // and widow rules, without laying out every possible row prefix.
        const part = needed ? undefined : parts[i - 1];
        if (!part?.takeLines || part.keepLines ||
            part.heightPt <= (largest.get(cell) ?? Infinity) + fitTolerancePt) blocked.add(end);
      }
    }
  }
  const replacement: BufferedPage["part"][] = [];
  let movedFixedCut = false;
  // A cut through a merge uses the continuation row's own border, which
  // can be wider or narrower than either of the neighboring cuts.
  const bottomInset = (row: number) => {
    let width = 0;
    const continued = plan.singleRow(row).continued ?? [];
    for (const cell of [...table.cells[row], ...continued]) {
      const borders = table.mergeBorders.get(cell)?.[row - cell.row] ?? cell.borders!;
      width = Math.max(width, table.borders.outerEdge(borders.bottom).widthPt);
    }
    return width / 2;
  };
  let start = begin;
  let cursors = new Map<CanvasTableCell, CellCursor>();
  for (const { part, page, space, repeat, omittedHeader, headingRows } of frames) {
    let deferred: CanvasTableCell | undefined;
    let preferFirstExtension = false;
    let free = space;
    for (let r = 0; r < repeat; r++) free -= headingRows?.rowHeightsPt[r] ?? table.rowHeightsPt[r];
    const lastCut = (until: number, frame?: ReturnType<typeof measure>) => {
      let end = start;
      let body = 0;
      for (let r = start; r < until; r++) {
        body += table.rowHeightsPt[r] + (r === start ? 0 : ruleBefore(r));
        if (body > free + fitTolerancePt) break;
        const cut = r + 1;
        if (cut <= table.headerRowCount || blocked.has(cut) ||
            limits.get(cut)?.some(({ cell, maxSpent }) => (spent.get(cell) ?? 0) > maxSpent + fitTolerancePt)) continue;
        // Only the deferred paragraph can acquire a new leading fragment.
        if (cut > part.end && plan.singleRow(cut).continued?.some(cell =>
          cell.row >= part.end && cell !== deferred)) continue;
        if (frame) {
          const below = bottomInset(r);
          const [height] = gridTrackSizes([frame.bodyTop + body + below]);
          if (frame.above + height + below > space + fitTolerancePt) continue;
        }
        // If the next sheet already splits this paragraph, leave it as
        // many rows as possible before its existing line break.
        if (preferFirstExtension && cut > part.end) return cut;
        end = cut;
      }
      return end;
    };
    const candidate = (end: number, headings = repeat) => measure(table, start, end, headings, cursors, page,
      plan.singleRow(start).continued, undefined, headingRows, tracked, { keepRooms: existing ? undefined : largest, deferred });
    // A single paragraph may have moved its entire merge to the next
    // sheet. Allow its empty leading rows to finish the overlapping label,
    // leaving the adjustable row and at least one row on the next sheet.
    let until = part.end;
    const following = frames[replacement.length + 1];
    if (growable && following) {
      for (const cell of table.cells[part.end]) {
        const last = growable.get(cell);
        if (last !== undefined && table.splitParagraphs.get(cell)?.length === 1) {
          deferred = cell;
          until = Math.min(last, following.part.end - 1);
          preferFirstExtension = following.part.end < limit && !!following.part.nextMerged.get(cell)?.line;
          break;
        }
      }
    }
    let end = lastCut(until);
    // If the overlapping label has no legal cut, a fully fixed merge on
    // the last sheet may still have spare leading rows. Its prefix limits
    // above already reserve enough space for the whole paragraph below.
    if (end === start && !existing && !growable && following?.part.end === limit &&
        plan.singleRow(part.end).continued?.some(cell => tracked.has(cell) && cell.row + cell.rowSpan! < limit)) {
      let row = part.end;
      while (row < limit && table.fixedRows.has(row)) row++;
      if (row === limit) {
        deferred = table.cells[part.end].find(cell => cell.rowSpan === limit - part.end &&
          tracked.has(cell) && table.splitParagraphs.get(cell)?.length === 1);
        if (deferred) {
          end = lastCut(limit - 1);
          movedFixedCut = end > part.end;
        }
      }
    }
    if (end === start) return;
    let next = candidate(end);
    // The optimistic body fit excludes the frame and repeated heading
    // rules. Reuse their measured top clearance to check shorter prefixes
    // in one scan, then lay out the text only once more at the chosen cut.
    if (next.extent > space + fitTolerancePt && part.end < limit) {
      end = lastCut(end - 1, next);
      if (end === start) return;
      next = candidate(end);
    }
    if (next.extent > space + fitTolerancePt || next.carryLastRow !== part.carryLastRow) return;
    if (part.carryLastRow) {
      // The remaining sheets reuse the original row. Rejoin it only
      // at the very same line of the same paragraph in the same cell.
      if (end !== part.end || part.nextMerged.size !== 1 || next.nextMerged.size !== 1) return;
      const [[source, cursor]] = part.nextMerged;
      const resumed = next.nextMerged.get(source);
      if (!growable?.has(source) || !cursor.line ||
          resumed?.paragraph !== cursor.paragraph || resumed.line !== cursor.line) return;
    }
    for (const p of next.pieces ?? []) {
      if (p.widow) return;
      if (existing || growable) {
        if (p.brokenLink && !existing?.has(p.brokenLink)) return;
        if (p.splitLine) {
          // Redistribute lines only where this same paragraph already
          // crossed the boundary. Check incoming lines at the prior cut.
          if (existing || !growable?.has(p.source) || table.splitParagraphs.get(p.source)?.length !== 1) return;
          if (next.nextMerged.get(p.source)?.line && !part.nextMerged.get(p.source)?.line) return;
        }
      }
      if (growable) {
        if (p.overfull) return;
        // room describes the original tracks. For an eligible merge
        // the page extent above already includes any final row growth.
        const lastFlexible = growable.get(p.source);
        if (lastFlexible !== undefined && (end <= lastFlexible || end === limit)) continue;
      }
      const inner = paddedCells.has(p.source) && p.more && end < limit
        ? table.rowMarginsPt[end - 1].bottom + table.rowMarginsPt[end].top + ruleBefore(end) : 0;
      const empty = (spent.get(p.source) ?? 0) + Math.max(0, p.room - p.used) + inner;
      // Other merges must still fit their original tracks, even when
      // measure could enlarge a row without reporting clipping.
      if (p.used > p.room + fitTolerancePt ||
          empty > (spare.get(p.source) ?? 0) + fitTolerancePt) return;
      spent.set(p.source, empty);
    }
    // A group that needed the whole page can now be shorter. Retry its
    // page-specific headings only on the closed tail. Keep the accepted
    // body if a rule, line break or minimum height would displace it.
    if (omittedHeader && growable && end === limit && start > part.start) {
      const headed = candidate(end, omittedHeader);
      const pieces = next.pieces;
      if (pieces && headed.extent <= space + fitTolerancePt && !headed.carryLastRow &&
          next.data.rowHeightsPt.every((height, r) => headed.data.rowHeightsPt[omittedHeader + r] === height) &&
          headed.pieces?.length === pieces.length && headed.pieces.every((p, i) => {
            const body = pieces[i];
            return body.source === p.source && body.room === p.room && body.used === p.used &&
              !p.overfull && !p.splitLine && !p.widow && !p.more;
          })) {
        next = headed;
      }
    }
    replacement.push({ ...next, newPage: part.newPage, continuation: 0 });
    cursors = next.nextMerged;
    start = end;
  }
  if (start !== limit) return;
  // The first cut may already have separated a pair in another column.
  // Validate the whole fixed-height layout, including the earlier sheets.
  if (movedFixedCut && replacement.some(part =>
    part.pieces?.some(p => p.brokenLink || p.splitLine || p.overfull))) return;
  return replacement;
}

/** A short strip at the start of a merge may hold only the first
 * paragraph, or none at all. Retry with the remaining text measured
 * in the final rectangle before accepting a broken link. */
function retryMergedRows(
  table: WordTableSource, frames: BufferedPage[], plan: ReturnType<typeof rowGroups>,
  tracked: ReadonlySet<CanvasTableCell>
) {
  // Reflow only the prefix through the first partial last row. The
  // caller keeps all later sheets, including their exhausted neighbors.
  const carry = frames.findIndex(f => f.part.carryLastRow);
  if (carry >= 0) frames = frames.slice(0, carry + 1);
  const context = mergeAlignment(table, frames, plan, tracked);
  if (!context) return;
  const aligned = alignMergedRows(context);
  if (aligned) return aligned;

  const clipped = frames.some(f => f.part.pieces?.some(p => p.overfull));
  if (!clipped && !frames.some(f => f.part.pieces?.some(p => p.splitKeep))) return;
  // Whole paragraphs can also overflow when neither cell has keepNext.
  // The new final sheet may start earlier than the original one.
  const final = frames[frames.length - 1].part;
  let row = final.end - 1;
  while (row > context.begin && table.fixedRows.has(row)) row--;
  const growable = new Map<CanvasTableCell, number>();
  for (const { source, splitLine } of final.pieces ?? []) {
    const stop = source.row + (source.rowSpan ?? 1);
    const beforeFixedRows = splitLine && stop === row + 1 && table.splitParagraphs.get(source)?.length === 1;
    if (row > source.row && (stop === final.end || beforeFixedRows)) growable.set(source, row);
  }
  // A whole merge followed by fixed rows has no fragment in final.pieces.
  // It can still give its leading rows to the preceding sheet if the
  // deferred paragraph ends on the last adjustable row.
  if (row > final.start && row + 1 < final.end) {
    for (const cell of table.cells[final.start]) {
      if (cell.rowSpan === row + 1 - final.start && tracked.has(cell) &&
          table.splitParagraphs.get(cell)?.length === 1) growable.set(cell, row);
    }
  }
  if (growable.size) {
    const expanded = alignMergedRows(context, { growable });
    if (expanded) return expanded;
  }
  // If there is no shared cut preserving all links, a whole-paragraph
  // cut can still remove clipping without separating any new pair.
  if (!clipped) return;
  const existing = new Set<MeasuredCellParagraph>();
  for (const { part } of frames) for (const piece of part.pieces ?? []) {
    if (piece.splitLine) return;
    if (piece.brokenLink) existing.add(piece.brokenLink);
  }
  if (!existing.size) return;
  const fixed = alignMergedRows(context, { existing });
  if (fixed || !growable.size) return fixed;
  // Permit only those same breaks while fitting the other column.
  return alignMergedRows(context, { existing, growable });
}

function trackedMerges(table: WordTableSource, plan: ReturnType<typeof rowGroups>) {
  const end = (cell: CanvasTableCell) => cell.row + (cell.rowSpan ?? 1);
  const tracked = new Set<CanvasTableCell>();
  const flexible: CanvasTableCell[] = [];
  for (const cell of table.mergeBorders.keys()) {
    const parts = table.splitParagraphs.get(cell);
    const fixedEnd = table.fixedRows.has(end(cell) - 1);
    if (parts?.some(p => p.keepHeightPt || (fixedEnd && p.takeLines))) tracked.add(cell);
    else if (!fixedEnd && parts?.length) flexible.push(cell);
  }
  if (!tracked.size) return tracked;
  // An adjacent merge may start inside a protected label and end on a
  // later sheet. Wait for its adjustable tail even without keepNext.
  // Select direct overlaps before adding any, so a chain of ordinary
  // labels cannot make the whole table wait.
  const overlaps = flexible.filter(cell => plan.singleRow(cell.row).continued?.some(other =>
    tracked.has(other) && end(other) < end(cell)));
  for (const cell of overlaps) tracked.add(cell);
  return tracked;
}

/** Fit complete fragments, so the last row is measured with the frame instead of insideH. */
export function* wordTableFragments(
  table: WordTableSource, remaining: number | ((required: (space: number, next: boolean) => number) => number) = Infinity,
  capacity: number | ((offset: number) => number) = Infinity
) {
  // Page and field lookups include sheets waiting for a merge to close.
  const pending = new Map<CanvasTableCell, MergePiece[]>();
  const buffered: BufferedPage[] = [];
  let ahead = 0;
  const height = (offset: number) => typeof capacity === "number" ? capacity : capacity(ahead + offset);
  // A heading merged into the body cannot be copied on its own. Work
  // backwards so an overlapping merge can shorten the repeatable prefix
  // again. This affects repetition only, not which rows are headings.
  const marked = table.headerRowCount;
  let header = marked;
  for (let r = marked - 1; r >= 0; r--) {
    if (table.cells[r].some(cell => r + (cell.rowSpan ?? 1) > header)) header = r;
  }
  if (header < marked) table = { ...table, headerRowCount: header };
  // A heading merged into the body is marked only where it first appears.
  // Count it after selecting the final row cuts, including replacement pages.
  const finish = (part: BufferedPage["part"], repeat: number) => {
    if (header < marked && part.start < marked) {
      part.data.headerRowCount = repeat + Math.min(marked, part.end) - part.start;
    }
    return part;
  };
  const plan = rowGroups(table);
  const tracked = trackedMerges(table, plan);
  let groups = plan.groups;
  const initialHeaderHeight = table.rowHeightsPt.slice(0, header).reduce((a, b) => a + b, 0);
  const body = groups.findIndex(group => group.start === header);
  let first = 0;
  let cursors: CellCursor[] | undefined;
  let continuation = 0;
  let consumed = new Map<CanvasTableCell, CellCursor>();
  while (first < groups.length) {
    const start = groups[first].start;
    let newPage = first > 0 || continuation > 0;
    // Measure the next heading once before trying row cuts on that sheet.
    const headingRows = body > 0 && first >= body ? table.repeatHeader?.(header, ahead + 1) : undefined;
    const headerMinimum = headingRows?.rowHeightsPt.reduce((a, b) => a + b, 0) ?? initialHeaderHeight;
    // The caller advances only after we yield. A continuation can already
    // target the next sheet, so its successor is two sheets ahead.
    let offset = newPage ? 1 : 0;
    let checkedNext = false;
    const followingHeight = () => {
      checkedNext = true;
      return height(offset + 1);
    };
    let splitStart: number | undefined;
    const trialGroup = (page: number, low: number, repeat: number, space = page, append = false) => {
      let slice: RowSlice | undefined;
      const candidate = (last: number) => measure(table, start, groups[last].end, repeat, consumed, page,
        groups[first].continued, slice, headingRows, tracked);
      let best = candidate(low);
      const group = groups[low];
      if ((cursors || best.extent > page + fitTolerancePt) && group.end === group.start + 1) {
        // A row that fits on its own still takes precedence over a repeated header.
        const alone = repeat || low > first ? measure(table, group.start, group.end, 0, consumed, page, group.continued) : best;
        if (cursors || group.start === splitStart || alone.extent > page + fitTolerancePt) {
          const room = space === page ? best.lastRowRoom : best.lastRowRoom - (page - space);
          // Previous body rows consume space only on this sheet. A paragraph
          // that fits below the headings on a fresh sheet can wait for it.
          const capacity = append ? alone.lastRowRoom - (repeat || !first ? headerMinimum : 0) : best.lastRowRoom;
          const nextCapacity = () => followingHeight() - (page - capacity);
          slice = sliceRow(table, group.start, room, alone.lastRowRoom, cursors, capacity, nextCapacity);
          if (slice) best = candidate(low);
        }
      }
      return { repeat, low, best, slice, candidate };
    };
    const prepare = (page: number) => {
      // Preserve a short single label as a unit unless its leading rows
      // actually exceed this sheet, possibly due to another, overlapping merge.
      const index = first === 0 && body > 0 ? body : first;
      const group = groups[index];
      if (group.start >= header && group.end > group.start + 1) {
        const alone = measure(table, group.start, group.end, 0, consumed, page, group.continued);
        if (alone.carryLastRow || alone.extent > page + fitTolerancePt) {
          const rows = Array.from({ length: group.end - group.start }, (_, i) => plan.singleRow(group.start + i));
          groups = groups.slice(0, index).concat(rows, groups.slice(index + 1));
        }
      }
      // Try the whole original heading once. The first body row may need
      // to split beside a merge that began in one of those leading rows.
      if (header < marked && !first && !cursors) {
        const firstBody = groups.findIndex(group => group.start === marked);
        if (firstBody > 0) {
          const initial = trialGroup(page, firstBody, 0);
          if (initial.best.extent <= page + fitTolerancePt) return initial;
        }
      }
      // Try the first body group with its header. On a shorter continuation
      // sheet, dropping the repeat can also change the cut in the current row.
      if (body > 0 && headerMinimum < page - fitTolerancePt && (!first || first >= body)) {
        const group = trialGroup(page, first || body, first ? header : 0);
        if (group.best.extent <= page + fitTolerancePt) return group;
      }
      return trialGroup(page, first, 0);
    };
    const originalGroups = groups;
    let page = height(offset);
    let part = prepare(page);
    let space = page;
    if (!newPage) {
      // If we already needed a split under the original heading, moving
      // that heading must not strand it on a taller page just because the
      // data alone (without its heading) could fill the destination.
      if (part.slice?.next && header && part.low === body) splitStart = part.slice.row;
      // The next sheet can fit a different heading/body group. Check it
      // before moving a caption, without keeping splits from a shorter sheet.
      const minimumFor = (target: number, targetOffset = 0) => {
        // Two equal-height pages need not be followed by equal running areas.
        const changed = checkedNext && targetOffset !== offset;
        offset = targetOffset;
        if (target !== page || changed) {
          checkedNext = false;
          groups = originalGroups;
          page = target;
          part = prepare(page);
        }
        return part.best.extent;
      };
      // A short first sheet can only hold part of the heading. If the
      // next one fits a body group too, avoid printing the heading twice.
      // On a fresh page the normal full-page fallback still takes priority.
      const initial = page;
      let minimum = part.best.extent;
      if (body > 0 && part.best.end <= header) {
        const next = height(1);
        if (next > initial + fitTolerancePt) {
          const together = minimumFor(next, 1);
          if (part.best.end > header && together <= next + fitTolerancePt) minimum = together;
          minimumFor(initial);
        }
      }
      // A full-page slice is an upper bound, not a minimum. Only try a
      // shorter start for a row that already needs more than one sheet.
      // Never commit a trial cursor while measuring a movable caption.
      const startIn = (room: number) => {
        if (!part.slice?.next || room >= part.best.extent - fitTolerancePt ||
            groups[part.low].continued || table.cells[part.slice.row].some(cell => cell.rowSpan)) return part;
        const shorter = trialGroup(page, part.low, part.repeat, room);
        return shorter.slice?.next && shorter.best.extent <= room + fitTolerancePt ? shorter : part;
      };
      const required = (room: number, next: boolean) => {
        minimumFor(next ? height(1) : initial, next ? 1 : 0);
        if (!next && minimum > part.best.extent) return minimum;
        return startIn(room).best.extent;
      };
      space = typeof remaining === "number" ? remaining : remaining(required);
      const current = height(0);
      minimumFor(current);
      const selected = startIn(space);
      const needed = current === initial && minimum > part.best.extent ? minimum : selected.best.extent;
      if (needed > space + fitTolerancePt && space < current - fitTolerancePt) {
        newPage = true;
        space = height(1);
        minimumFor(space, 1);
      } else part = selected;
    }
    const { repeat, candidate } = part;
    let { low, best, slice } = part;

    // The unbordered heights bound the search. Avoid measuring every prefix of a long table.
    let high = low;
    let minimum = repeat ? headerMinimum : 0;
    for (let i = first; !slice?.next && i < groups.length; i++) {
      minimum += slice && i === low ? slice.height : groups[i].minimum;
      if (minimum > space + fitTolerancePt) break;
      high = Math.max(high, i);
    }
    // A single-page table usually fits at the upper bound on the first try.
    let mid = high;
    while (low < high) {
      const trial = candidate(mid);
      if (trial.extent <= space + fitTolerancePt) {
        low = mid;
        best = trial;
      } else high = mid - 1;
      mid = Math.ceil((low + high) / 2);
    }
    // The whole-row search stops before an oversized row. Try its first
    // slice in the remainder without advancing through a merge or replacing
    // a previous slice on this same sheet.
    const next = groups[low + 1];
    if (next && !slice && !best.carryLastRow && !best.nextMerged.size && best.extent < space - fitTolerancePt &&
        next.end === next.start + 1 && !next.continued && table.splittableRows.has(next.start) &&
        !table.cells[next.start].some(cell => cell.rowSpan)) {
      const extra = trialGroup(page, low + 1, repeat, space, true);
      if (extra.slice?.next && extra.best.extent <= space + fitTolerancePt) {
        ({ low, best, slice } = extra);
      }
    }
    // Commit each merged cell's paragraph and line only for the selected page.
    consumed = best.nextMerged;
    // Wait only for merges that may need reflow. The caller emits text,
    // pictures and anchors together, so finish the cuts before yielding.
    for (const piece of best.pieces ?? []) {
      const list = pending.get(piece.source) ?? [];
      list.push(piece);
      if (piece.more) pending.set(piece.source, list);
      else {
        fitMergedParagraphs(table.splitParagraphs.get(piece.source)!, list);
        pending.delete(piece.source);
      }
    }
    const selected = { ...best, newPage, continuation };
    if (pending.size || buffered.length) {
      const omittedHeader = !repeat && header === marked && body > 0 && first >= body ? header : 0;
      buffered.push({ part: selected, page, space, repeat, omittedHeader, headingRows });
      if (newPage) ahead++;
      if (!pending.size) {
        // A partial final row has a cursor on the following page. Replaying
        // it as a whole row would emit the remaining text twice.
        const aligned = slice?.next ? undefined : retryMergedRows(table, buffered, plan, tracked);
        for (const [i, frame] of buffered.entries()) yield finish(aligned?.[i] ?? frame.part, frame.repeat);
        buffered.length = 0;
        ahead = 0;
      }
    } else yield finish(selected, repeat);
    // A label-only continuation repeats the physical row and frame but
    // leaves all ordinary cells exhausted. No previous text is replayed.
    cursors = slice?.next;
    if (best.carryLastRow) {
      const last = best.end - 1;
      groups[low] = plan.singleRow(last);
      cursors = table.cells[last].map(cell => ({
        paragraph: table.splitParagraphs.get(cell)?.length ?? 0, line: 0,
      }));
    }
    continuation = cursors ? continuation + 1 : 0;
    first = cursors ? low : low + 1;
  }
  for (const frame of buffered) yield finish(frame.part, frame.repeat);
}
