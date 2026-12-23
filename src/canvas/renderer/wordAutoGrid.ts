import { ptToHwpu, type CanvasTableData, type CanvasTextRun } from "../types.js";
import { wordTextWidth } from "../parser/wordTextLayout.js";

function contentWidth(runs: CanvasTextRun[]) {
  // Averaged advances cannot bound wide glyphs (e.g. W or M) when
  // a face is substituted. Check the Latin and Korean fallback metrics
  // per run. Never change the font or scale stored in the document.
  let width = 0;
  for (const run of runs) {
    const withFace = (fontFamily: string) => wordTextWidth([{ ...run, fontFamily,
      highAnsiFontFamily: fontFamily, eastAsiaFontFamily: "맑은 고딕" }]);
    width += Math.max(wordTextWidth([run]), withFace("Arial"), withFace("맑은 고딕"));
  }
  return Math.ceil(width * 100 - 1e-6);
}

/** Word can disregard tblGrid when no preferred widths are specified.
 * Hancom needs absolute tracks. Measure the complete tree bottom-up, using
 * integer HWP units. Abandon the trial if any track would need to grow.
 * Keep the source IR intact for edits and subsequent Word exports. */
export function nestedAutoWidths(table: CanvasTableData, width: number) {
  if (!table.wordAutoWidth || !table.cells.some(row => row.some(cell =>
    cell.paragraphLayouts?.some(layout => layout.nestedTable)))) return;
  const widths = new Map<CanvasTableData, number[]>();
  function fit(grid: CanvasTableData): number | undefined {
    if (!grid.wordAutoWidth || grid.colWidthsPt.length !== grid.colCount) return;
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
