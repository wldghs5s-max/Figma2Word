import { ptToHwpu, type CanvasTableData, type CanvasTextRun } from "../types.js";
import { wordTextWidth } from "../parser/wordTextLayout.js";

// Upper envelope of the measured ASCII glyph advances in Hancom's
// Hamchorom Batang and Dotum, regular and bold (U+0020..U+007E, 1/1000 em).
// These are fallback estimates, independent of the fonts on the converter host.
const hancomAscii = [
  300, 333, 339, 686, 626, 853, 761, 320, 320, 320, 550, 550, 320, 550, 320, 550,
  550, 550, 550, 550, 550, 550, 550, 550, 550, 550, 320, 320, 600, 550, 600, 570,
  865, 706, 664, 685, 719, 627, 617, 683, 734, 317, 515, 664, 605, 839, 734, 732,
  660, 705, 683, 627, 664, 731, 706, 910, 705, 705, 626, 338, 550, 329, 562, 550,
  373, 569, 597, 552, 597, 567, 356, 563, 635, 287, 288, 582, 287, 919, 635, 588,
  597, 597, 478, 513, 356, 635, 563, 760, 542, 543, 486, 372, 342, 372, 550,
];

function viewerWidth(run: CanvasTextRun) {
  const size = run.fontSizePt || 10;
  const spacing = Math.max(0, run.letterSpacingPt ?? 0);
  let twips = 0;
  for (const ch of run.text) {
    if (/\p{M}/u.test(ch)) continue;
    const advance = hancomAscii[ch.codePointAt(0)! - 32] ?? 1000;
    // Round outwards at the source grid precision. A rounded-down fraction
    // at the end of a line can push its final glyph to the next line.
    twips += Math.ceil(size * advance / 50 + spacing * 20);
  }
  return twips / 20;
}

function contentWidth(runs: CanvasTextRun[]) {
  // Averaged advances cannot bound wide glyphs (e.g. W or M) when
  // a face is substituted. Check the Latin and Korean fallback metrics
  // per run. Never change the font or scale stored in the document.
  let width = 0;
  for (const run of runs) {
    const withFace = (fontFamily: string) => wordTextWidth([{ ...run, fontFamily,
      highAnsiFontFamily: fontFamily, eastAsiaFontFamily: "맑은 고딕" }]);
    width += Math.max(wordTextWidth([run]), withFace("Arial"), withFace("맑은 고딕"), viewerWidth(run));
  }
  return Math.ceil(width * 100 - 1e-6);
}

export function usesWordAutoWidth(table: CanvasTableData) {
  const hints = table.wordAutoGridPt;
  return table.wordAutoWidth && table.colWidthsPt.length === table.colCount &&
    (!hints || (hints.length === table.colCount && hints.every((w,i) => w === table.colWidthsPt[i])));
}

/** Word can disregard tblGrid when no preferred widths are specified.
 * Hancom needs absolute tracks. Measure the complete tree bottom-up, using
 * integer HWP units. Abandon the trial if any track would need to grow.
 * Keep the source IR intact for edits and subsequent Word exports. */
export function wordAutoWidths(table: CanvasTableData, width: number, bodyTable: boolean) {
  if (!table.wordAutoWidth) return;
  if (!bodyTable && !table.cells.some(row => row.some(cell =>
    cell.paragraphLayouts?.some(layout => layout.nestedTable)))) return;
  const widths = new Map<CanvasTableData, number[]>();
  function fit(grid: CanvasTableData): number | undefined {
    if (!usesWordAutoWidth(grid)) return;
    const original = grid.colWidthsPt.map(ptToHwpu);
    const tracks = new Array<number>(grid.colCount).fill(0);
    const spans: { col: number; count: number; needed: number }[] = [];
    for (const row of grid.cells) for (const cell of row) {
      const paras = cell.paragraphs ?? [cell.textRuns];
      let content = 0;
      for (const [i, runs] of paras.entries()) {
        const layout = cell.paragraphLayouts?.[i];
        if (layout?.nestedTable) {
          const child = fit(layout.nestedTable);
          if (child === undefined) return;
          content = Math.max(content, child);
          continue;
        }
        // Inline objects, hanging indents and tab rulers are width dependent.
        if (layout?.paragraphIndent || runs.some(r => r.inlinePicture || r.listTabWidthPt || r.equation ||
          /[\r\n]/.test(r.text))) return;
        content = Math.max(content, contentWidth(runs));
      }
      const margin = cell.innerPaddingPt;
      const needed = content + ptToHwpu(margin?.left ?? 0) + ptToHwpu(margin?.right ?? 0);
      const count = cell.colSpan ?? 1;
      if (cell.col < 0 || cell.col + count > tracks.length) return;
      if (count === 1) tracks[cell.col] = Math.max(tracks[cell.col], needed);
      else spans.push({col:cell.col, count, needed});
    }
    // Satisfy shorter spans before considering the merged heading above them.
    for (const {col, count, needed} of spans.sort((a,b) => a.count - b.count)) {
      const end = col + count;
      let deficit = needed - tracks.slice(col, end).reduce((a,b) => a+b, 0);
      for (let i = col; i < end && deficit > 0; i++) {
        const add = Math.ceil(deficit / (end - i));
        tracks[i] += add;
        deficit -= add;
      }
    }
    if (tracks.some((w,i) => w <= 0 || w > original[i])) return;
    widths.set(grid, tracks);
    return tracks.reduce((a,b) => a+b, 0);
  }
  if (table.colWidthsPt.reduce((n,w) => n + ptToHwpu(w), 0) !== width) return;
  if (fit(table) !== undefined) return widths;
}
