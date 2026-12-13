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
