import { makeWordFlowReport } from "./fixtures/generalization/wordFlowReport.js";
import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

async function convert(body: string, styles = "") {
  const section = '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>")
    .file("word/styles.xml", "<w:styles>" + styles + "</w:styles>");
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  return { pages: result.canvasDocument.pages, xml: await pkg.file("Contents/section0.xml")!.async("string") };
}

function paragraph(text: string, before = 0, after = 0, props = "", line = 18) {
  return '<w:p><w:pPr>' + props + '<w:spacing w:lineRule="exact" w:line="' + line * 20 +
    '" w:before="' + before * 20 + '" w:after="' + after * 20 + '"/></w:pPr>' +
    (text ? '<w:r><w:t>' + text + '</w:t></w:r>' : "") + '</w:p>';
}

it("collapses adjacent paragraph gaps and drops them at automatic page boundaries", async () => {
  const body = Array.from({ length: 42 }, (_, i) => paragraph("ROW " + (i + 1), i ? 8 : 0, 10)).join("");
  const { pages, xml } = await convert(body);
  expect(pages.map(page => page.elements.length)).toEqual([15, 15, 12]);
  pages.forEach((page, index) => page.elements.forEach((e, i) => {
    expect(e.bounds.y).toBe(30 + i * 28);
    expect(e.textRuns![0].text).toBe("ROW " + (index * 15 + i + 1));
  }));
  expect(xml.match(/pageBreak="1"/g)).toHaveLength(2);
  expect(xml.match(/<hp:t>ROW \d+<\/hp:t>/g)).toHaveLength(42);
});

it("measures empty paragraphs using their line rule and keeps both gaps around a table", async () => {
  const table = "<w:tbl><w:tr><w:tc>" + paragraph("cell") + "</w:tc></w:tr></w:tbl>";
  const { pages } = await convert(paragraph("A", 3, 6) + paragraph("", 12, 10, "", 25) +
    paragraph("B", 4, 7) + table + paragraph("C", 5));
  expect(pages[0].elements.map(e => e.bounds.y)).toEqual([33, 98, 123, 146]);
});

it("applies contextual spacing by paragraph style in body and cells, respecting direct overrides", async () => {
  const style = '<w:style w:type="paragraph" w:styleId="List"><w:pPr><w:contextualSpacing/></w:pPr></w:style>';
  const list = '<w:pStyle w:val="List"/>';
  const items = paragraph("A", 0, 8, list) + paragraph("B", 10, 8, list) +
    paragraph("C", 5, 9, list + '<w:contextualSpacing w:val="0"/>') + paragraph("D", 3);
  const { pages } = await convert(items + "<w:tbl><w:tr><w:tc>" + items + "</w:tc></w:tr></w:tbl>", style);
  const elements = pages[0].elements;
  expect(elements.map(e => e.bounds.y)).toEqual([30, 48, 71, 98, 116]);
  const cell = elements.at(-1)!.tableData!.cells[0][0];
  expect(cell.paragraphLayouts!.map(p => p.spaceBeforePt)).toEqual([0, 0, 5, 9]);
  expect(cell.heightPt).toBe(86);
});

it("honors inherited pageBreakBefore and does not repeat space before after a break within a run", async () => {
  const style = '<w:style w:type="paragraph" w:styleId="Title"><w:pPr><w:pageBreakBefore/></w:pPr></w:style>';
  const { pages } = await convert(paragraph("A", 0, 30) +
    paragraph('B</w:t><w:br w:type="page"/><w:t>C', 7, 10, '<w:pStyle w:val="Title"/>') +
    paragraph("D", 4, 0, '<w:pStyle w:val="Title"/><w:pageBreakBefore w:val="0"/>'), style);
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[30], [37], [30, 58]]);
});

it("resolves table and conditional cell margins per side and keeps explicit zero and alignment in HWPX", async () => {
  const style = '<w:style w:type="table" w:styleId="Base"><w:tblPr><w:tblCellMar>' +
    '<w:top w:w="240"/><w:left w:w="340"/><w:bottom w:w="120"/><w:right w:w="160"/>' +
    '</w:tblCellMar></w:tblPr><w:tcPr><w:vAlign w:val="center"/></w:tcPr></w:style>' +
    '<w:style w:type="table" w:styleId="Derived"><w:basedOn w:val="Base"/>' +
    '<w:tblPr><w:tblCellMar><w:bottom w:w="100"/></w:tblCellMar></w:tblPr>' +
    '<w:tblStylePr w:type="firstRow"><w:tcPr><w:tcMar><w:top w:w="60"/></w:tcMar>' +
    '<w:vAlign w:val="bottom"/></w:tcPr></w:tblStylePr></w:style>';
  const row = (props: string) => "<w:tr><w:tc><w:tcPr>" + props + "</w:tcPr>" + paragraph("Text") + "</w:tc></w:tr>";
  const body = '<w:tbl><w:tblPr><w:tblStyle w:val="Derived"/><w:tblLook w:firstRow="1"/>' +
    '<w:tblCellMar><w:right w:w="180"/></w:tblCellMar></w:tblPr>' + row("") + row("") +
    row('<w:tcMar><w:top w:type="nil"/><w:start w:w="0"/></w:tcMar><w:vAlign w:val="top"/>') + '</w:tbl>';
  const { pages, xml } = await convert(body, style);
  const table = pages[0].elements[0].tableData!;
  expect(table.rowHeightsPt).toEqual([26, 35, 23]);
  expect(table.cells.flat().map(c => c.verticalAlign)).toEqual(["bottom", "center", "top"]);
  expect(xml).toContain('<hp:cellMargin left="1700" right="900" top="300" bottom="500"/>');
  expect(xml).toContain('<hp:cellMargin left="0" right="900" top="0" bottom="500"/>');
  expect(xml).toContain('vertAlign="CENTER"');
  expect(xml).toContain('vertAlign="BOTTOM"');
});

it("applies RTL style margins before wrapping and preserves explicit all-zero insets", async () => {
  const style = '<w:style w:type="table" w:default="1" w:styleId="Default"><w:tblPr><w:tblCellMar>' +
    '<w:start w:w="460"/><w:end w:w="180"/></w:tblCellMar></w:tblPr></w:style>';
  const row = (props: string) => "<w:tr><w:tc>" + props + paragraph("ABCDE") + "</w:tc></w:tr>";
  const body = '<w:tbl><w:tblPr><w:bidiVisual/></w:tblPr><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid>' +
    row("") + row('<w:tcPr><w:tcMar><w:left w:w="0"/><w:right w:w="0"/></w:tcMar></w:tcPr>') + '</w:tbl>';
  const { pages, xml } = await convert(body, style);
  const table = pages[0].elements[0].tableData!;
  expect(table.cells[0][0].innerPaddingPt).toEqual({ left: 9, right: 23, top: 0, bottom: 0 });
  expect(table.rowHeightsPt).toEqual([36, 18]);
  expect(xml).toContain('<hp:cellMargin left="0" right="0" top="0" bottom="0"/>');
});

it("keeps the register boundaries, running content, pictures and appendix of a mixed report", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordFlowReport());
  const pages = result.canvasDocument.pages;
  const tables = pages.flatMap(p => p.elements.flatMap(e => e.tableData ? [e.tableData] : []));
  expect(pages.map(p => p.bounds.width)).toEqual([420, 420, 420, 420, 490]);
  expect(tables.map(t => t.rowCount)).toEqual([9, 17, 5]);
  expect(tables.map(t => t.cells[0][0].colSpan)).toEqual([2, 2, 2]);
  const items = tables.flatMap(t => t.cells.slice(1).map(row => row[0].textRuns[0].text));
  expect(items).toEqual(Array.from({ length: 28 }, (_, i) => "Item-" + String(i + 1).padStart(2, "0")));
  expect(pages[1].elements.filter(e => e.textRuns?.at(-1)?.text.startsWith("Task-"))
    .map(e => e.textRuns![0].text)).toEqual(["1. ", "1.1 ", "2. "]);
  expect(pages[1].elements.flatMap(e => e.textRuns ?? []).find(r => r.text === "highlights")?.fontWeight).toBe(700);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const xml = await pkg.file("Contents/section0.xml")!.async("string");
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(3);
  expect(xml.match(/<hp:tbl\b/g)).toHaveLength(3);
  expect(xml.match(/<hp:t>REPORT<\/hp:t>/g)).toHaveLength(5);
  expect(xml.match(/Item-\d+/g)).toEqual(items);
  expect(xml).toContain("Landscape appendix");
  for (const page of pages) {
    const footer = page.elements.find(e => e.id.startsWith("footer_"));
    expect(footer!.textRuns!.map(r => r.text).join("")).toBe("Page " + page.pageNumber + "/5");
  }
});
