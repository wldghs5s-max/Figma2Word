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

it("respects explicitly disabled Word header and banding flags", async () => {
  const look = '<w:tblLook w:val="0420" w:firstRow="0" w:noHBand="1"/>';
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordStyledTable(look));
  const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells.flat();
  expect(cells.map(c => c.backgroundColor)).toEqual(cells.map((_, i) => i === 7 ? "#FFD17A" : "#F8F4EC"));
  expect(cells[0].textRuns[0].fontWeight).toBe(400);
});
