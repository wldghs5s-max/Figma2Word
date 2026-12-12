import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import type { CanvasTableCell } from "../src/canvas/types.js";
import { makeCellAlignmentReport, makeMixedIndentReport } from "./fixtures/generalization/wordFlowReport.js";

async function tableRoundtrip(input: Buffer) {
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertDocxToHwpx(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const via = await pipeline.convertDocxToHwpx(docx);
  const table = (result: typeof direct) => result.canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  return { source: table(direct), target: table(via), word, section };
}

it("uses real paragraphs in DOCX cells, preserving mixed alignment, collapsed gaps and the intervening empty line", async () => {
  const { source, target, word, section } = await tableRoundtrip(await makeCellAlignmentReport());
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!;
  expect(boxes.map(b => b.match(/<w:p>/g)?.length)).toEqual([3, 3, 2, 3]);
  expect(word).not.toContain("<w:br/>");
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
  expect(target.cells.flat().map(c => c.paragraphLayouts)).toEqual(source.cells.flat().map(c => c.paragraphLayouts));
  expect(target.cells[1][0].paragraphs?.[1]).toEqual([]);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(10);
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  expect(cells.map(c => c.match(/<hp:p\b/g)?.length)).toEqual([3, 3, 2, 3]);
});

it("retains the first-line baseline independently of source cell insets", async () => {
  const { source, target, section } = await tableRoundtrip(await makeCellAlignmentReport());
  const cells = target.cells.flat();
  expect(cells.map(c => c.innerPaddingPt)).toEqual(source.cells.flat().map(c => c.innerPaddingPt));
  expect(cells.map(c => c.firstLineLeadingPt)).toEqual(source.cells.flat().map(c => c.firstLineLeadingPt));
  expect([...section.matchAll(/<hp:cellMargin [^>]*top="(\d+)"/g)].map(m => +m[1])).toEqual([560, 880, 720, 400]);
});

it("distinguishes text leading from picture baseline offsets on alternating fixed lines", async () => {
  const pkg = await JSZip.loadAsync(await makeCellAlignmentReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", body.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, ""));
  const { source, target } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    const layouts = table.cells[0][0].paragraphLayouts!;
    expect(layouts[0].singleLineOffsetPt).toBeCloseTo(8);
    expect(layouts[1].singleLineOffsetPt).toBeCloseTo(10.4);
    expect(layouts[2].singleLineOffsetPt).toBeCloseTo(4);
  }
});

it("distinguishes a manual line break from a new paragraph and measures the hanging indent again", async () => {
  const { source, target, word } = await tableRoundtrip(await makeMixedIndentReport());
  const indents = (cell: CanvasTableCell) => cell.paragraphLayouts?.[0].paragraphIndent;
  expect(target.cells.flat().map(indents)).toEqual(source.cells.flat().map(indents));
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!
    .filter(b => b.includes("<wp:inline") && b.includes("Continuation"));
  expect(boxes.map(b => b.match(/<w:p>/g)?.length)).toEqual([1, 1]);
  expect(boxes.every(b => b.includes("<w:br/>"))).toBe(true);
  for (const cell of target.cells.flat()) {
    expect(cell.paragraphs).toBeUndefined();
    expect(cell.textRuns.map(r => r.text).join("")).toContain("\nContinuation");
    expect(cell.textRuns.filter(r => r.inlinePicture)).toHaveLength(1);
  }
});

it("keeps plain text and empty paragraphs with exact, minimum and proportional heights", async () => {
  const para = (align: string, rule: string, height: number, text: string) =>
    '<w:p><w:pPr><w:spacing w:line="' + height + '" w:lineRule="' + rule + '"/><w:jc w:val="' + align +
    '"/></w:pPr>' + (text ? '<w:r><w:t>' + text + '</w:t></w:r>' : '') + '</w:p>';
  const content = para("center", "atLeast", 360, "Title") + para("left", "exact", 195, "") +
    para("both", "auto", 360, "Description");
  const empty = para("right", "exact", 310, "");
  const body = '<w:document><w:body><w:tbl><w:tr><w:tc>' + content + '</w:tc><w:tc>' + empty +
    '</w:tc></w:tr></w:tbl></w:body></w:document>';
  const source = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
  const { word, target } = await tableRoundtrip(source);
  expect(target.cells[0][0].paragraphLayouts?.map(p => [p.align, p.lineHeightRule, p.lineHeightPt ?? p.lineHeightPct]))
    .toEqual([["center", "atLeast", 18], ["left", "exact", 9.75], ["justify", "auto", 180]]);
  expect(target.cells[0][1].paragraphLayouts?.[0]).toMatchObject({ align: "right", lineHeightPt: 15.5 });
  expect(word).toContain('w:line="360" w:lineRule="auto"');
});

it("positions adjacent fixed lines by their baselines without changing the source heights or exceeding the gap", async () => {
  const line = (height: number, before: number) =>
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="' + height * 20 + '" w:before="' + before * 20 +
    '"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>Line</w:t></w:r></w:p>';
  const xml = '<w:document><w:body><w:tbl><w:tr><w:tc>' + line(20, 0) + line(30, 10) + line(20, 0) +
    '</w:tc></w:tr></w:tbl></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const result = await pipe.convertDocxToHwpx(input);
  const cell = result.canvasDocument.pages[0].elements[0].tableData!.cells[0][0];
  expect(cell.paragraphLayouts?.map(p => [p.lineHeightPt, p.spaceBeforePt])).toEqual([[20, 0], [30, 10], [20, 0]]);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const styles = new Map([...header.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:paraPr>/g)]
    .map(m => [m[1], m[2]]));
  const content = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  const layout = [...content.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(m => {
    const style = styles.get(m[1])!;
    return [Number(style.match(/<hh:lineSpacing type="FIXED" value="(\d+)"/)![1]) / 200,
      Number(style.match(/<hc:prev value="(\d+)"/)![1]) / 200];
  });
  expect(layout).toEqual([[20, 0], [22, 18], [20, 0]]);
});
