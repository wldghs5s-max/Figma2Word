import { ptToTwip, type CanvasCellParagraph, type CanvasTableCell, type CanvasTableData, type CanvasTextRun } from "../types.js";
import { usesWordAutoWidth } from "./wordAutoGrid.js";

const sides = ["top", "left", "bottom", "right"] as const;
const styles = { SOLID: "single", DOT: "dotted", DASH: "dashed", DOUBLE_SLIM: "double", NONE: "nil" };

function color(value: string) {
  return /^#?[a-f0-9]{6}$/i.test(value) ? value.replace("#", "") : "auto";
}

function properties(cell: CanvasTableCell, continuation: boolean, width?: number) {
  const span = cell.colSpan ?? 1;
  const grid = span > 1 ? '<w:gridSpan w:val="' + span + '"/>' : "";
  const merge = continuation ? "<w:vMerge/>" : (cell.rowSpan ?? 1) > 1 ? '<w:vMerge w:val="restart"/>' : "";
  const borders = cell.borders && sides.map(side => {
    const b = cell.borders![side];
    const stroke = Math.max(2, Math.round(8 * b.widthPt / (b.style === "DOUBLE_SLIM" ? 3 : 1)));
    return '<w:' + side + ' w:val="' + styles[b.style] + '" w:sz="' + stroke + '" w:color="' + color(b.color) + '"/>';
  }).join("");
  const shade = cell.backgroundColor ? '<w:shd w:val="clear" w:fill="' + color(cell.backgroundColor) + '"/>' : "";
  const pad = cell.innerPaddingPt;
  const margins = pad && sides.map(side =>
    '<w:' + side + ' w:w="' + ptToTwip(pad[side] ?? 0) + '" w:type="dxa"/>').join("");
  const size = width === undefined ? "" : '<w:tcW w:w="' + width + '" w:type="dxa"/>';
  return '<w:tcPr>' + size + grid + merge +
    (borders ? "<w:tcBorders>" + borders + "</w:tcBorders>" : "") + shade +
    (margins ? "<w:tcMar>" + margins + "</w:tcMar>" : "") +
    '<w:vAlign w:val="' + (cell.verticalAlign ?? "top") + '"/></w:tcPr>';
}

/** A VML textbox accepts native Word blocks. Recreate physical continuation
 * cells only on export. The IR holds just one anchor per merged region. */
export function wordNestedTable(
  data: CanvasTableData,
  paragraph: (runs: CanvasTextRun[], layout?: CanvasCellParagraph) => string
): string {
  let width = 0;
  const autoWidth = usesWordAutoWidth(data);
  const edges = [0];
  const grid = data.colWidthsPt.map(w => {
    width += w;
    const edge = ptToTwip(width);
    const span = edge - edges.at(-1)!;
    edges.push(edge);
    return '<w:gridCol w:w="' + span + '"/>';
  });
  const active = new Map<number, CanvasTableCell>();
  const rows = data.cells.map((cells, r) => {
    const byColumn = new Map(cells.map(cell => [cell.col, cell]));
    const parts: string[] = [];
    let first = -1, end = 0;
    for (let col = 0; col < data.colCount;) {
      const carried = active.get(col);
      const cell = carried ?? byColumn.get(col);
      if (!cell) { col++; continue; }
      if (first < 0) first = col;
      const span = cell.colSpan ?? 1;
      end = col + span;
      if (cell.row + (cell.rowSpan ?? 1) > r + 1) active.set(col, cell);
      else active.delete(col);
      const content = carried ? "<w:p/>" : (cell.paragraphs ?? [cell.textRuns])
        .map((runs, i) => paragraph(runs, cell.paragraphLayouts?.[i])).join("");
      parts.push("<w:tc>" + properties(cell, !!carried, autoWidth ? undefined : edges[end] - edges[col]) +
        (content || "<w:p/>") + (content.endsWith("</w:tbl>") ? "<w:p/>" : "") + "</w:tc>");
      col = end;
    }
    const before = first > 0 ? '<w:gridBefore w:val="' + first + '"/>' : "";
    const after = end < data.colCount ? '<w:gridAfter w:val="' + (data.colCount - end) + '"/>' : "";
    const measured = data.rowHeightsPt?.[r];
    const source = data.wordRowRules?.[r];
    const rule = source && source.measuredPt === measured ? source : undefined;
    const height = rule ? rule.heightPt : measured;
    const size = height ? '<w:trHeight w:val="' + ptToTwip(height) +
      '" w:hRule="' + (rule?.exact ? "exact" : "atLeast") + '"/>' : "";
    const keep = source?.cantSplit ? "<w:cantSplit/>" : "";
    const header = r < (data.headerRowCount ?? 0) ? "<w:tblHeader/>" : "";
    return "<w:tr><w:trPr>" + before + after + keep + size + header + "</w:trPr>" + parts.join("") + "</w:tr>";
  });
  const sizing = autoWidth ? "" : '<w:tblW w:w="' + edges.at(-1) + '" w:type="dxa"/><w:tblLayout w:type="fixed"/>';
  return '<w:tbl><w:tblPr>' + sizing +
    '</w:tblPr><w:tblGrid>' + grid.join("") + '</w:tblGrid>' + rows.join("") + '</w:tbl>';
}
