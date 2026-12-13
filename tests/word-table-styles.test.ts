import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { makeWordStyledTable } from "./fixtures/generalization/wordStyledTable.js";

it("preserves inherited Word table fills, header lettering and direct overrides in editable HWPX cells", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordStyledTable());
  const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells;
  expect(cells.map(row => row.map(cell => cell.backgroundColor))).toEqual([
    ["#245489", "#245489", "#245489"], ["#B6DDD3", "#B6DDD3", "#B6DDD3"],
    ["#F8F4EC", "#FFD17A", "#F8F4EC"], ["#B6DDD3", "#B6DDD3", "#B6DDD3"], ["#F8F4EC", "#F8F4EC", "#F8F4EC"],
  ]);
  expect(cells[0].map(c => c.textRuns[0].fontWeight)).toEqual([700, 700, 400]);
  expect(cells[0][0].textRuns[0].color).toBe("#FFFFFF");
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const fills = new Map([...header.matchAll(/<hh:borderFill\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:borderFill>/g)]
    .map(m => [m[1], m[2].match(/faceColor="(#[\dA-F]+)"/i)?.[1]]));
  const actual = [...section.matchAll(/<hp:tc\b[^>]*\bborderFillIDRef="(\d+)"/g)].map(m => fills.get(m[1]));
  expect(actual).toEqual(cells.flat().map(c => c.backgroundColor));
});

it.each(["band1Horz", "firstRow"])("does not move %s formatting onto the preceding empty table rule", async type => {
  const source = await makeWordStyledTable();
  const zip = await JSZip.loadAsync(source);
  const styles = await zip.file("word/styles.xml")!.async("string");
  const tag = '<w:tblStylePr w:type="' + type + '">';
  zip.file("word/styles.xml", styles.replaceAll(tag, '<w:tblStylePr w:type="lastCol" />' + tag));
  const pipeline = new CanvasPipeline();
  const cells = async (bytes: Buffer) =>
    (await pipeline.convertDocxToHwpx(bytes)).canvasDocument.pages[0].elements[0].tableData!.cells
      .map(row => row.map(cell => [cell.backgroundColor, cell.textRuns[0].color, cell.textRuns[0].fontWeight]));
  expect(await cells(await zip.generateAsync({ type: "nodebuffer" }))).toEqual(await cells(source));
});

it.each([["Heading1", 18], ["Heading2", 14], ["Heading3", 12]] as const)(
  "keeps conditional cell formatting when %s needs a fallback size", async (id, size) => {
    const defaults = '<w:docDefaults><w:rPrDefault><w:rPr><w:color w:val="113355"/></w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="exact" w:before="120" w:after="200"/>' +
      '</w:pPr></w:pPrDefault></w:docDefaults>';
    const styles = defaults + '<w:style w:type="paragraph" w:styleId="' + id + '"/>' +
      '<w:style w:type="table" w:styleId="Grid"><w:tblStylePr w:type="firstRow">' +
      '<w:pPr><w:spacing w:beforeLines="0" w:afterLines="0"/></w:pPr>' +
      '<w:rPr><w:color w:val="224466"/></w:rPr></w:tblStylePr></w:style>';
    const row = '<w:tr><w:tc><w:p><w:pPr><w:pStyle w:val="' + id + '"/></w:pPr>' +
      '<w:r><w:t>Title</w:t></w:r></w:p></w:tc></w:tr>';
    const table = '<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/><w:tblLook w:firstRow="1"/></w:tblPr>' +
      '<w:tblGrid><w:gridCol w:w="4800"/></w:tblGrid>' + row + row + '</w:tbl>';
    const zip = new JSZip().file("word/styles.xml", "<w:styles>" + styles + "</w:styles>")
      .file("word/document.xml", "<w:document><w:body>" + table + "</w:body></w:document>");
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells;
    expect(cells.map(([c]) => c.heightPt)).toEqual([18, 34]);
    expect(cells.map(([c]) => c.textRuns[0].color)).toEqual(["#224466", "#113355"]);
    expect(cells[0][0].textRuns[0]).toMatchObject({ fontWeight: 700, fontSizePt: size });
  },
);

it("respects explicitly disabled Word header and banding flags", async () => {
  const look = '<w:tblLook w:val="0420" w:firstRow="0" w:noHBand="1"/>';
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordStyledTable(look));
  const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells.flat();
  expect(cells.map(c => c.backgroundColor)).toEqual(cells.map((_, i) => i === 7 ? "#FFD17A" : "#F8F4EC"));
  expect(cells[0].textRuns[0].fontWeight).toBe(400);
});

const fixedLayout = '<w:tblLayout w:type="fixed"/>';
const autoLayout = '<w:tblLayout w:type="autofit"/>';

async function inheritedWidths(parent: string, child: string, direct: string, options: {
  defaultStyle?: boolean; conditional?: string; percentage?: boolean;
} = {}) {
  const { defaultStyle, conditional = "", percentage } = options;
  const base = '<w:style w:type="table" w:styleId="Base"><w:tblPr>' + parent + "</w:tblPr>" + conditional + "</w:style>";
  const derived = '<w:style w:type="table" w:styleId="Child"' + (defaultStyle ? ' w:default="1"' : "") +
    '><w:basedOn w:val="Base"/><w:tblPr>' + child + "</w:tblPr></w:style>";
  const props = (defaultStyle ? "" : '<w:tblStyle w:val="Child"/>') + direct +
    (percentage ? '<w:tblW w:type="pct" w:w="75%"/>' : "");
  const cells = (percentage ? [1000, 1250, 2750] : [1080, 1350, 2970]).map((w, i) =>
    '<w:tc><w:tcPr><w:tcW w:type="' + (percentage ? "pct" : "dxa") + '" w:w="' + w + '"/></w:tcPr>' +
    '<w:p><w:r><w:t>R' + i + "</w:t></w:r></w:p></w:tc>").join("");
  const xml = "<w:document><w:body><w:tbl><w:tblPr>" + props + "</w:tblPr><w:tr>" + cells +
    '</w:tr></w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:left="600" w:right="600"/>' +
    "</w:sectPr></w:body></w:document>";
  const pkg = new JSZip().file("word/document.xml", xml).file("word/styles.xml", "<w:styles>" + base + derived + "</w:styles>");
  const result = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  return result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt;
}

it.each([false, true])("inherits the base table layout without a grid (default style %s)", async defaultStyle => {
  for (const percentage of [false, true]) {
    expect(await inheritedWidths(fixedLayout, "", "", { defaultStyle, percentage })).toEqual([54, 67.5, 148.5]);
  }
});

it("lets child and direct layouts override the parent independently", async () => {
  expect(await inheritedWidths(autoLayout, fixedLayout, "")).toEqual([54, 67.5, 148.5]);
  expect(await inheritedWidths(fixedLayout, autoLayout, "")).toEqual([120, 120, 120]);
  expect(await inheritedWidths(fixedLayout, "", autoLayout)).toEqual([120, 120, 120]);
  expect(await inheritedWidths("", autoLayout, fixedLayout)).toEqual([54, 67.5, 148.5]);
});

it("does not promote conditional row formatting to a table layout", async () => {
  const conditional = '<w:tblStylePr w:type="firstRow"><w:tblPr>' + fixedLayout + "</w:tblPr></w:tblStylePr>";
  expect(await inheritedWidths("", "", '<w:tblLook w:firstRow="1"/>', { conditional })).toEqual([120, 120, 120]);
});
