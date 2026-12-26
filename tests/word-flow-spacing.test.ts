import {
  makeIndentReport, makeInlineBreakReport, makeInlinePageReport, makeInlineReport, makeInlineStoryReport,
  makeInlineWrapReport, makeListIndentReport, makeMixedIndentReport, makeWordFlowReport, makeWrappedHeaderReport,
} from "./fixtures/generalization/wordFlowReport.js";
import JSZip from "jszip";
import { measureLeftTabs } from "../src/canvas/parser/wordTabs.js";
import type { CanvasTextRun } from "../src/canvas/types.js";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { HwpxCanvasRenderer } from "../src/canvas/renderer/hwpxCanvasRenderer.js";

async function convert(body: string, styles = "", numbering = "", settings = "") {
  const section = '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>")
    .file("word/styles.xml", "<w:styles>" + styles + "</w:styles>");
  if (numbering) zip.file("word/numbering.xml", numbering);
  if (settings) zip.file("word/settings.xml", "<w:settings>" + settings + "</w:settings>");
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  return { canvasDocument: result.canvasDocument, pages: result.canvasDocument.pages, xml: await pkg.file("Contents/section0.xml")!.async("string") };
}

function paragraph(text: string, before = 0, after = 0, props = "", line = 18) {
  return '<w:p><w:pPr>' + props + '<w:spacing w:lineRule="exact" w:line="' + line * 20 +
    '" w:before="' + before * 20 + '" w:after="' + after * 20 + '"/></w:pPr>' +
    (text ? '<w:r><w:t>' + text + '</w:t></w:r>' : "") + '</w:p>';
}

it("applies the font substitution allowance only on the first export of a positioned paragraph", async () => {
  const body = ["left", "center", "right"].map(align =>
    paragraph("Evening session", 0, 4, '<w:jc w:val="' + align + '"/>')).join("");
  const start = await convert(body);
  const writer = new DocxCanvasRenderer();
  const pipeline = new CanvasPipeline();
  let doc = start.canvasDocument;
  // Exercise width allowance only when a moved paragraph requires VML.
  doc.pages[0].elements.at(-1)!.bounds.y += 6;
  for (let i = 0; i < 5; i++) {
    const bytes = await writer.renderToBuffer(doc);
    const result = await pipeline.convertDocxToHwpx(bytes);
    doc = result.canvasDocument;
    const boxes = doc.pages[0].elements;
    expect(boxes.map(b => [b.bounds.x, b.bounds.width])).toEqual([[30, 368], [26, 368], [22, 368]]);
    expect(boxes.map(b => b.paragraphAlign)).toEqual(["left", "center", "right"]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/lastWidth="36800"/g)).toHaveLength(3);
  }
});

it("limits the first width allowance to available paper without moving the text anchor", async () => {
  const body = ["left", "center", "right"].map(align =>
    paragraph("Briefing", 0, 4, '<w:jc w:val="' + align + '"/>')).join("");
  const section = '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="40" w:right="60"/></w:sectPr>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>");
  const writer = new DocxCanvasRenderer();
  const pipeline = new CanvasPipeline();
  let { canvasDocument } = await pipeline.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  canvasDocument.pages[0].elements.at(-1)!.bounds.y += 6;
  for (let i = 0; i < 2; i++) {
    const bytes = await writer.renderToBuffer(canvasDocument);
    canvasDocument = (await pipeline.convertDocxToHwpx(bytes)).canvasDocument;
    const boxes = canvasDocument.pages[0].elements;
    expect(boxes.map(b => [b.bounds.x, b.bounds.width])).toEqual([[2, 418], [0, 419], [0, 417]]);
  }
});

it.each([["exact", 12], ["exact", 14], ["atLeast", 14], ["atLeast", 20]] as const)(
  "keeps first-line and hanging indents with %s %ipt spacing through positioned Word paragraphs", async (rule, height) => {
    const run = (s: string) => '<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/>' +
      '<w:sz w:val="24"/></w:rPr><w:t>' + s + '</w:t></w:r>';
    const sentence = "Bring the draft and check all details by noon.";
    const body = ["firstLine", "hanging"].map(kind => '<w:p><w:pPr><w:ind w:left="360" w:' + kind +
      '="360"/><w:spacing w:lineRule="' + rule + '" w:line="' + height * 20 + '"/></w:pPr>' +
      (kind === "hanging" ? run("Agenda") + '<w:r><w:br/></w:r>' : "") + run(sentence) + '</w:p>').join("");
    const start = await convert(body);
    const writer = new DocxCanvasRenderer();
    let doc = start.canvasDocument;
    for (let i = 0; i < 3; i++) {
      const bytes = await writer.renderToBuffer(doc);
      const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
      expect(word.match(/<w:ind\b/g)).toHaveLength(2);
      const parsed = await new CanvasPipeline().convertDocxToHwpx(bytes);
      doc = parsed.canvasDocument;
      const boxes = doc.pages[0].elements;
      expect(boxes.map(b => b.paragraphIndent?.firstLinePt)).toEqual([18, -18]);
      expect(boxes.map(b => b.textRuns![0].lineHeightRule)).toEqual([rule, rule]);
      expect(boxes.map(b => b.textRuns![0].lineHeightPt)).toEqual([height, height]);
      for (const [index, box] of boxes.entries()) {
        for (const key of ["x", "y", "width", "height"] as const) {
          expect(box.bounds[key]).toBeCloseTo(start.pages[0].elements[index].bounds[key], 5);
        }
      }
      const pkg = await JSZip.loadAsync(parsed.hwpxBuffer!);
      const header = await pkg.file("Contents/header.xml")!.async("string");
      expect(header).toMatch(/<hc:intent value="3600"/);
      expect(header).toMatch(/<hc:intent value="-3600"/);
      expect(header).toMatch(/<hc:left value="3600"/);
    }
  });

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

it.each([
  ['w:after="240" w:afterLines="-0"', 'w:before="160" w:beforeLines="+00"', 0],
  ['w:after="240" w:afterLines="0"', 'w:before="160"', 8],
  ['w:after="240"', 'w:before="160" w:beforeLines="0"', 12],
  ['w:after="240" w:afterLines="0.2"', 'w:before="160" w:beforeLines=""', 12],
] as const)("resolves each side before collapsing %s and %s in body and cells", async (after, before, gap) => {
  const pair = paragraph("A").replace('w:after="0"', after) + paragraph("B").replace('w:before="0"', before);
  const { pages } = await convert(pair + "<w:tbl><w:tr><w:tc>" + pair + "</w:tc></w:tr></w:tbl>");
  const [a, b, table] = pages[0].elements;
  expect([a.bounds.y, b.bounds.y, table.bounds.y]).toEqual([30, 48 + gap, 66 + gap]);
  const cell = table.tableData!.cells[0][0];
  expect(cell.paragraphLayouts!.map(p => p.spaceBeforePt)).toEqual([0, gap]);
  expect(cell.heightPt).toBe(36 + gap);
});

it("resolves zero line units after style inheritance and keeps later overrides independent", async () => {
  const styles = '<w:style w:type="paragraph" w:styleId="Base"><w:pPr>' +
    '<w:spacing w:line="360" w:lineRule="exact" w:before="160" w:after="240" w:beforeAutospacing="on"/>' +
    '</w:pPr></w:style><w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="Base"/>' +
    '<w:pPr><w:spacing w:beforeLines="0" w:afterLines="0"/></w:pPr></w:style>';
  const child = (attrs: string) => '<w:p><w:pPr><w:pStyle w:val="Child"/><w:spacing ' + attrs +
    '/></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>';
  const { pages } = await convert(paragraph("Start") + child('w:beforeAutospacing="false"') +
    child('w:beforeAutospacing="0" w:after="100"') + child('w:beforeAutospacing="off" w:before="140"') +
    child('w:afterAutospacing="1"') + paragraph("End"), styles);
  // For automatic spacing we keep the existing twip estimate until measured in Word.
  expect(pages[0].elements.map(e => e.bounds.y)).toEqual([30, 48, 66, 91, 117, 147]);
});

it("keeps paragraphs together when clearing inherited spacing makes an exact page fit", async () => {
  const styles = '<w:style w:type="paragraph" w:styleId="Last"><w:pPr><w:spacing w:before="120"/></w:pPr></w:style>';
  const last = paragraph("Last", 0, 0, '<w:pStyle w:val="Last"/>').replace('w:before="0"', 'w:beforeLines="0"');
  const { pages } = await convert(paragraph("First", 0, 0, "", 412) + last, styles);
  expect(pages).toHaveLength(1);
  expect(pages[0].elements[1].bounds.y).toBe(442);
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
  expect(table.cells.flat().map(c => c.innerPaddingPt?.top)).toEqual([3, 12, 0]);
  expect(table.cells.flat().map(c => c.innerPaddingPt?.bottom)).toEqual([5, 5, 5]);
  // An exact 18pt line on a 10pt run adds 6.4pt above the text and leaves
  // 1.6pt below it for bottom and center alignment. Source insets stay intact.
  expect(xml).toContain('<hp:cellMargin left="1700" right="900" top="940" bottom="660"/>');
  expect(xml).toContain('<hp:cellMargin left="1700" right="900" top="1840" bottom="660"/>');
  expect(xml).toContain('<hp:cellMargin left="0" right="900" top="640" bottom="500"/>');
  expect(xml).toContain('vertAlign="CENTER"');
  expect(xml).toContain('vertAlign="BOTTOM"');
});

it("applies RTL style margins before wrapping and preserves explicit all-zero insets", async () => {
  const style = '<w:style w:type="table" w:default="1" w:styleId="Default"><w:tblPr><w:tblCellMar>' +
    '<w:start w:w="460"/><w:end w:w="180"/></w:tblCellMar></w:tblPr></w:style>';
  const row = (props: string) => "<w:tr><w:tc>" + props + paragraph("ABCDE") + "</w:tc></w:tr>";
  const body = '<w:tbl><w:tblPr><w:bidiVisual/></w:tblPr><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid>' +
    row("") + row('<w:tcPr><w:tcMar><w:left w:w="0"/><w:right w:w="0"/></w:tcMar></w:tcPr>') +
    '<w:tr><w:tc><w:tcPr><w:tcMar><w:left w:w="0"/><w:right w:w="0"/></w:tcMar></w:tcPr>' +
    '<w:p><w:r><w:t>ABCDE</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const { pages, xml } = await convert(body, style);
  const table = pages[0].elements[0].tableData!;
  expect(table.cells[0][0].innerPaddingPt).toEqual({ left: 9, right: 23, top: 0, bottom: 0 });
  expect(table.rowHeightsPt).toEqual([36, 18, 12]);
  expect(table.cells[1][0].innerPaddingPt).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
  expect(xml).toContain('<hp:cellMargin left="0" right="0" top="640" bottom="0"/>');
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

it("places surplus first-line leading inside a fixed line without changing paragraph gaps or the row budget", async () => {
  const mixed = '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="400"/></w:pPr>' +
    '<w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>Small</w:t></w:r>' +
    '<w:r><w:rPr><w:sz w:val="30"/></w:rPr><w:t>Big</w:t><w:br/></w:r>' +
    '<w:r><w:rPr><w:sz w:val="40"/></w:rPr><w:t>Next</w:t></w:r></w:p>';
  const { pages, xml } = await convert(mixed + '<w:tbl><w:tr><w:tc><w:tcPr><w:tcMar><w:top w:w="60"/>' +
    '</w:tcMar></w:tcPr>' + mixed + '</w:tc></w:tr></w:tbl>' + paragraph("Tight", 0, 0, "", 9));
  const [body, table, tight] = pages[0].elements;
  expect(body.bounds.height).toBe(40);
  expect(body.firstLineLeadingPt).toBeCloseTo(4);
  const cell = table.tableData!.cells[0][0];
  expect(cell.innerPaddingPt?.top).toBe(3);
  expect(cell.paragraphLayouts![0].spaceBeforePt).toBe(0);
  expect(cell.heightPt).toBe(43);
  expect(tight.bounds.y).toBe(113);
  expect(tight.firstLineLeadingPt ?? 0).toBe(0);
  expect(xml).toContain('<hp:textMargin left="0" right="0" top="400" bottom="0"/>');
  expect(xml).toContain('<hp:cellMargin left="540" right="540" top="700" bottom="0"/>');
});

it("keeps the full bitmap and Word extent for stretched floating and inline pictures", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordFlowReport());
  const pictures = result.canvasDocument.pages.flatMap(p => p.elements.filter(e => e.type === "image"));
  expect(pictures.map(p => p.imageScaleMode)).toEqual(["STRETCH", "STRETCH"]);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const xml = await pkg.file("Contents/section0.xml")!.async("string");
  const tags = xml.match(/<hp:pic\b[\s\S]*?<\/hp:pic>/g)!;
  expect(tags).toHaveLength(3);
  for (const tag of tags) {
    expect(tag).toContain('<hp:curSz width="1800" height="1200"/>');
    expect(tag).toContain('<hp:imgClip left="0" right="150" top="0" bottom="150"/>');
  }
});

it("includes bottom padding on exact rows and both insets plus half of each border on minimum rows", async () => {
  const edges = ["top", "insideH", "bottom"].map(side =>
    '<w:' + side + ' w:val="single" w:sz="8"/>').join("");
  const row = (rule: string, top: number, bottom: number, height = 36) =>
    '<w:tr><w:trPr><w:trHeight w:val="' + height * 20 + '" w:hRule="' + rule + '"/></w:trPr>' +
    '<w:tc><w:tcPr><w:tcMar><w:top w:w="' + top * 20 + '"/><w:bottom w:w="' + bottom * 20 +
    '"/></w:tcMar></w:tcPr>' + paragraph("Label", 0, 0, "", 12) + '</w:tc></w:tr>';
  const { pages } = await convert('<w:tbl><w:tblPr><w:tblBorders>' + edges + '</w:tblBorders></w:tblPr>' +
    row("exact", 5, 0) + row("exact", 0, 5) + row("exact", 10, 5) + row("atLeast", 5, 5) +
    row("atLeast", 10, 0) + row("auto", 2, 3, 50) + '</w:tbl>' + paragraph("End"));
  const [table, end] = pages[0].elements;
  expect(table.tableData!.rowHeightsPt).toEqual([36, 41, 41, 47, 47, 18]);
  // Rows run from grid centre to grid centre. The outer halves also occupy page space.
  expect(table.bounds.y).toBe(30.5);
  expect(end.bounds.y).toBe(261);
});

it("recomputes leading at page boundaries and leaves automatic line spacing alone", async () => {
  const body = '<w:p><w:pPr><w:spacing w:line="800" w:lineRule="exact"/></w:pPr>' +
    Array.from({ length: 12 }, (_, i) => '<w:r><w:rPr><w:sz w:val="' + (i < 10 ? 40 : 60) +
      '"/></w:rPr>' + (i ? '<w:br/>' : '') + '<w:t>Line</w:t></w:r>').join("") + '</w:p>' +
    '<w:p><w:pPr><w:spacing w:line="480" w:lineRule="auto"/></w:pPr><w:r><w:t>Auto</w:t></w:r></w:p>';
  const { pages } = await convert(body);
  expect(pages.map(p => p.elements[0].firstLineLeadingPt)).toEqual([16, 8]);
  expect(pages[1].elements[1].firstLineLeadingPt).toBeUndefined();
});

it("preserves an uncropped VML picture extent through DOCX re-export", async () => {
  const { DocxCanvasRenderer } = await import("../src/canvas/renderer/docxCanvasRenderer.js");
  const pipeline = new CanvasPipeline();
  const native = await pipeline.convertDocxToHwpx(await makeWordFlowReport());
  const docx = await new DocxCanvasRenderer().renderToBuffer(native.canvasDocument);
  const round = await pipeline.convertDocxToHwpx(docx);
  expect(round.canvasDocument.pages[0].elements.find(e => e.type === "image")).toMatchObject({
    imageScaleMode: "STRETCH", bounds: { width: 18, height: 12 },
  });
  const xml = await (await JSZip.loadAsync(round.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(xml).toContain('<hp:imgClip left="0" right="150" top="0" bottom="150"/>');
});

it("keeps inline pictures in the text flow without grouping the floating cover image", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWordFlowReport());
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const icon = xml.match(/<hp:drawText\b(?:(?!<\/hp:drawText>)[\s\S])*?>Icon<\/hp:t>[\s\S]*?<\/hp:drawText>/)![0];
  expect(icon).toContain('<hp:pic ');
  expect(icon).toContain('treatAsChar="1"');
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(3);
  const floating = xml.match(/<hp:pic\b[\s\S]*?<\/hp:pic>/)![0];
  expect(floating).toContain('treatAsChar="0"');
});

it("keeps text-picture-text in one editable paragraph with a fixed advance across font changes", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeInlineReport());
  const page = result.canvasDocument.pages[0];
  expect(page.elements).toHaveLength(36);
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const boxes = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
  expect(boxes).toHaveLength(12);
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(12);
  for (const [i, box] of boxes.entries()) {
    const [left, image, right] = page.elements.slice(i * 3, i * 3 + 3);
    expect(left.bounds.y).toBe(30 + i * 32);
    expect(image.inlineRow?.id).toBe(left.inlineRow!.id);
    expect(right.inlineRow?.id).toBe(left.inlineRow!.id);
    expect(box.match(/<hp:p\b/g)).toHaveLength(1);
    expect(box).toMatch(/<hp:t>[^<]+<\/hp:t>[\s\S]*?<hp:pic\b[\s\S]*?treatAsChar="1"[\s\S]*?<hp:t> End<\/hp:t>/);
  }
});

it("keeps multi-line text and oversized pictures on the independent layout path", async () => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("Invoice 1048", "Invoice</w:t><w:br/><w:t>1048")
    .replace(/(<wp:extent\b[^>]*cy=")\d+/, (_, prefix) => prefix + 48 * 12700));
  const out = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const [text, picture] = out.canvasDocument.pages[0].elements;
  expect(text.textRuns![0].text).toBe("Invoice\n1048");
  expect(picture.bounds.height).toBe(48);
  expect(picture.inlineRow).toBeUndefined();
  expect(text.inlineRow).toBeUndefined();
});

it("keeps hard breaks, blank lines and alignment around inline pictures without repeating paragraph gaps", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeInlineBreakReport());
  const [page] = result.canvasDocument.pages;
  const images = page.elements.filter(e => e.type === "image");
  expect(new Set(images.map(e => e.inlineRow?.id)).size).toBe(9);
  for (const [i, alignment] of ["left", "center", "right"].entries()) {
    const lines = images.slice(i * 3, i * 3 + 3);
    expect(lines.map(e => e.inlineRow?.align)).toEqual([alignment, alignment, alignment]);
    expect(lines.map(e => page.elements.find(t => t.id === e.inlineRow!.id)!.bounds.y))
      .toEqual([54, 78, 126].map(y => y + 128 * i));
  }
  const sections = page.elements.filter(e => e.textRuns?.[0].text === "Section");
  expect(sections.map(e => [e.bounds.y, e.bounds.width, e.paragraphAlign]))
    .toEqual([[30, 360, "left"], [158, 360, "center"], [286, 360, "right"]]);
  expect(page.elements.at(-1)!.bounds.y).toBe(414);
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const boxes = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
  expect(boxes).toHaveLength(13);
  const mixed = boxes.filter(b => b.includes("<hp:pic "));
  expect(mixed).toHaveLength(9);
  for (const box of mixed) {
    expect(box).toMatch(/<hp:t>(Part [AB]|Last) <\/hp:t>[\s\S]*?<hp:pic\b[\s\S]*?treatAsChar="1"[\s\S]*?<hp:t> End<\/hp:t>/);
  }
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(9);
});

it("paginates a mixed paragraph at its manual line breaks and preserves every picture once", async () => {
  const zip = await JSZip.loadAsync(await makeInlineBreakReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace('w:h="9800"', 'w:h="5360"').replaceAll("<w:br/>", "<w:cr/>"));
  const { canvasDocument: { pages } } = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  expect(pages.map(p => p.elements.filter(e => e.type === "image").length)).toEqual([5, 4]);
  expect(pages[1].elements[0].bounds.y).toBe(54); // The second page starts with the blank line before Last.
  expect(pages[1].elements.at(-1)!.bounds.y).toBe(214);
  const ids = pages.flatMap(p => p.elements.map(e => e.id));
  expect(new Set(ids).size).toBe(ids.length);
});

it("reserves first, last and image-only lines and keeps auto spacing in mixed body text", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeInlineStoryReport());
  const body = result.canvasDocument.pages[0].elements.filter(e => !/^(header|footer)_/.test(e.id));
  expect(body.map(e => e.textRuns?.[0].text ?? "picture"))
    .toEqual(["Start", "picture", "Next", "Body", "One ", "picture", "Two ", "picture"]);
  // The 12pt icon extends above the Arial ascent. Its bottom is the
  // baseline, so Word still reserves the font descent on this line.
  const next = 224 + 12 + 12 * 434 / 2048;
  expect(body.map(e => e.bounds.y)).toEqual([104, 135.2, 152, 200, 224, 224, next, next]);
  expect(body[4].inlineRow!.id).not.toBe(body[6].inlineRow!.id);
});

it("aligns separate picture lines to the top of the header and bottom of the footer", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeInlineStoryReport());
  for (const kind of ["header", "footer"]) {
    const elements = result.canvasDocument.pages[0].elements.filter(e => e.id.startsWith(kind));
    const lines = elements.filter(e => e.type === "text");
    expect(lines.map(e => e.bounds.y)).toEqual(kind === "header" ? [20, 44] : [422, 446]);
    expect(new Set(lines.map(e => e.inlineRow?.id)).size).toBe(2);
    for (const line of lines) {
      expect(elements.filter(e => e.inlineRow?.id === line.inlineRow!.id).map(e => e.type)).toEqual(["text", "image"]);
    }
  }
});

it.each([
  ["keepLines", 5360, [3, 3, 3], "Section", 30],
  ["widowControl", 4400, [3, 3, 3], "Section", 30],
  ["widowControl", 5840, [5, 4], "Last ", 54],
  ['widowControl w:val="0"', 5840, [5, 4], "Last ", 30],
] as const)("applies %s to mixed paragraphs on %i twip pages", async (setting, height, counts, next, y) => {
  const zip = await JSZip.loadAsync(await makeInlineBreakReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace('w:h="9800"', 'w:h="' + height + '"')
    .replaceAll("<w:pPr>", "<w:pPr><w:" + setting + "/>"));
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const pages = result.canvasDocument.pages;
  expect(pages.map(p => p.elements.filter(e => e.type === "image").length)).toEqual(counts);
  expect(pages[1].elements[0].textRuns![0].text).toBe(next);
  expect(pages[1].elements[0].bounds.y).toBe(y);
});

it("retains run formatting across breaks on both sides of a picture", async () => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("Invoice 1048", "Invoice</w:t><w:br/><w:t>1048")
    .replace(" End</w:t>", " End</w:t><w:cr/><w:t>Details</w:t>"));
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const [start, left, image, right, end, next] = result.canvasDocument.pages[0].elements;
  expect([start, left, right, end].map(e => [e.textRuns![0].text, e.textRuns![0].color])).toEqual([
    ["Invoice", "#1F54AB"], ["1048", "#1F54AB"], [" End", "#B71212"], ["Details", "#B71212"],
  ]);
  expect([start, left, right, end, next].map(e => e.bounds.y)).toEqual([30, 54, 54, 78, 110]);
  expect([left.inlineRow!.id, right.inlineRow!.id]).toEqual([image.inlineRow!.id, image.inlineRow!.id]);
});

it("fits mixed Latin and Korean paragraphs to the printable width across inline pictures", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeInlineWrapReport());
  expect(result.canvasDocument.pages).toHaveLength(1);
  const elements = result.canvasDocument.pages[0].elements;
  const images = elements.filter(e => e.type === "image");
  expect(images.map(e => Math.round(e.bounds.y * 10) / 10)).toEqual([35.6, 87.6, 139.6, 191.6, 221.6, 295.6]);
  expect(elements.at(-1)!.bounds.y).toBe(320);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const xml = await pkg.file("Contents/section0.xml")!.async("string");
  const boxes = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
  expect(boxes).toHaveLength(7);
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(6);
  for (const box of boxes.slice(0, 6)) {
    expect(box.match(/<hp:p\b/g)).toHaveLength(1);
    expect(box).toMatch(/<hp:t>[^<]+<\/hp:t>[\s\S]*?<hp:pic\b[\s\S]*?treatAsChar="1"[\s\S]*?<hp:t>[^<]+<\/hp:t>/);
  }
});

it("measures proportional glyphs, equal-width glyphs and spacing in ordinary Word flow", async () => {
  const row = (label: string, font: string, props = "") =>
    '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="' +
    font + '"/><w:sz w:val="24"/>' + props + '</w:rPr><w:t>' + label + '</w:t></w:r></w:p>';
  const { pages } = await convert(row("i".repeat(70), "Arial") + row("W".repeat(40), "Arial") +
    row("i".repeat(51), "Courier New") + row("W".repeat(49), "Courier New") + row("W".repeat(50), "Courier New") +
    row("i".repeat(70), "Arial", '<w:spacing w:val="60"/>') + row("한".repeat(30), "Arial"));
  expect(pages[0].elements.map(e => e.bounds.height)).toEqual([20, 40, 40, 20, 40, 40, 20]);
});

it("flows a single wrapped paragraph across pages without duplicating text, picture runs or styles", async () => {
  const input = await makeInlinePageReport();
  const source = await (await JSZip.loadAsync(input)).file("word/document.xml")!.async("string");
  const result = await new CanvasPipeline().convertDocxToHwpx(input);
  const pages = result.canvasDocument.pages;
  expect(pages.map(p => p.elements.filter(e => e.type === "image").length)).toEqual([4, 3, 1]);
  const elements = pages.flatMap(p => p.elements);
  expect(new Set(elements.map(e => e.id)).size).toBe(elements.length);
  for (const e of elements) {
    expect(e.bounds.y).toBeGreaterThanOrEqual(30);
    expect(e.bounds.y + e.bounds.height).toBeLessThanOrEqual(230);
  }
  const runs = elements.flatMap(e => e.textRuns ?? []);
  const original = [...source.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join("");
  expect(runs.map(r => r.text).join("")).toBe(original);
  expect(runs.filter(r => r.fontWeight === 700).map(r => r.text).join(""))
    .toBe(" Keep the reference sheet for review. ".repeat(8));
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect([...xml.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("")).toBe(original);
  expect(xml).not.toContain("\uFFFC");
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(8);
  expect(xml.match(/<hp:drawText\b/g)).toHaveLength(4);
});

it("keeps a text-only continuation editable as one paragraph per page before the first picture", async () => {
  const zip = await JSZip.loadAsync(await makeInlinePageReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  let index = 0;
  zip.file("word/document.xml", xml.replace(/<w:drawing\b[\s\S]*?<\/w:drawing>/g, drawing => ++index === 8 ? drawing : ""));
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const pages = result.canvasDocument.pages;
  expect(pages.length).toBeGreaterThan(1);
  expect(pages[0].elements.every(e => e.type === "text")).toBe(true);
  const out = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(out.match(/<hp:pic\b/g)).toHaveLength(1);
  expect(out.match(/<hp:drawText\b/g)).toHaveLength(pages.length + 1);
});

it("wraps header and footer pictures within margins and sizes table rows from the same glyph advances", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeWrappedHeaderReport());
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements[0].tableData!.rowHeightsPt).toEqual([44.5, 22.5, 44.5]);
  expect(elements[0].tableData!.cells[0][0].firstLineLeadingPt).toBeCloseTo(5.6);
  // Three rows have four 0.5pt strokes, including the top and bottom frame.
  expect(elements[0].bounds.y).toBe(110.25);
  expect(elements[1].bounds.y).toBe(222);
  for (const [kind, top] of [["header", 20], ["footer", 404]] as const) {
    const story = elements.filter(e => e.id.startsWith(kind));
    expect(story[0].bounds.y).toBe(top);
    expect(story.at(-1)!.bounds.y).toBe(top + 44);
    for (const part of story.slice(0, -1)) {
      expect(part.inlineRow?.id).toBe(story[0].inlineRow!.id);
      expect(part.bounds.x + part.bounds.width).toBeLessThanOrEqual(390);
    }
  }
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(3);
  expect(xml.match(/<hp:drawText\b/g)).toHaveLength(5);
});

it("combines inherited left, right and first-line indents and resets only explicitly overridden sides", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeIndentReport());
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements.map(e => [e.bounds.x, e.bounds.width, e.paragraphIndent?.firstLinePt ?? 0])).toEqual([
    [48, 342, 36], [48, 342, -36], [84, 252, 24], [30, 306, 0],
    [48, 306, 36], [48, 306, -36], [30, 300, 0], [57, 243, 0], [30, 360, 0],
  ]);
  expect(elements.at(-1)!.bounds.y).toBe(414);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  expect(header).toContain('<hc:intent value="7200"');
  expect(header).toContain('<hc:intent value="-7200"');
  expect(header).toContain('<hc:intent value="4800"');
  expect(header).toContain('<hc:left value="7200"');
});

it("aligns list labels with a native hanging tab and uses the continuation indent after manual breaks", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeListIndentReport());
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements.slice(0, 7).map(e => e.bounds.x)).toEqual([30, 66, 66, 30, 66, 30, 30]);
  expect(elements.slice(0, 7).every(e => e.paragraphIndent?.firstLinePt === -36)).toBe(true);
  expect(elements[0].textRuns![0].text).toBe("1. ");
  expect(elements[0].textRuns![0].listTabWidthPt).toBeCloseTo(36 - 12 * (0.556 + 0.278));
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const xml = await pkg.file("Contents/section0.xml")!.async("string");
  expect(xml.match(/<hp:tab\b/g)).toHaveLength(7);
  expect(header).toContain('<hh:tabPr id="1" autoTabLeft="1"');
  const box = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
  const ids = [...box.matchAll(/paraPrIDRef="(\d+)"/g)].map(m => m[1]);
  const props = (id: string) => header.match(new RegExp('<hh:paraPr id="' + id + '"[\\s\\S]*?</hh:paraPr>'))![0];
  expect(props(ids[0])).toContain('tabPrIDRef="1"');
  expect(props(ids[0])).toContain('<hc:intent value="-7200"');
  expect(props(ids[1])).toContain('<hc:left value="7200"');
  expect(props(ids[1])).toContain('<hc:intent value="0"');
});

it("keeps the label tab editable at the hanging indent in Word and after reimport", async () => {
  const pipe = new CanvasPipeline();
  const { canvasDocument } = await pipe.convertDocxToHwpx(await makeListIndentReport());
  const docx = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word.match(/<w:tab\/>/g)).toHaveLength(7);
  expect(word.match(/<w:tabs><w:tab w:val="left" w:pos="720"\/><\/w:tabs>/g)).toHaveLength(7);
  const via = await pipe.convertDocxToHwpx(docx);
  const markers = (doc: typeof canvasDocument) => doc.pages[0].elements.slice(0, 7).map(e => {
    const run = e.textRuns![0];
    return [run.text, run.listTabWidthPt, e.paragraphIndent?.firstLinePt];
  });
  expect(markers(via.canvasDocument)).toEqual(markers(canvasDocument));
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section.match(/<hp:tab\b/g)).toHaveLength(7);
});

it("recognizes a left tab after a label in merged and separate Word runs", async () => {
  const props = '<w:tabs><w:tab w:pos="1440" w:val="left"/></w:tabs><w:ind w:left="1440" w:hanging="900"/>';
  const joined = paragraph("2.1</w:t><w:tab/><w:t>Review notes", 0, 0, props);
  const split = joined.replace("<w:tab/>", "</w:r><w:r><w:tab/></w:r><w:r>");
  const { pages, xml } = await convert(joined + split);
  const runs = pages[0].elements.map(e => e.textRuns!);
  expect(runs.map(r => r.map(t => t.text).join(""))).toEqual(["2.1 Review notes", "2.1 Review notes"]);
  expect(runs[0][0].listTabWidthPt).toBeGreaterThan(0);
  expect(runs[1][1].listTabWidthPt).toBe(runs[0][0].listTabWidthPt);
  expect(runs.every(r => r.at(-1)?.listTabWidthPt === undefined)).toBe(true);
  expect(xml.match(/<hp:tab\b/g)).toHaveLength(2);
});

const leftStops = '<w:tabs><w:tab w:val="left" w:pos="2880"/><w:tab w:pos="1440" w:val="left"/></w:tabs>';
const tabFont = '<w:rFonts w:ascii="Arial" w:eastAsia="맑은 고딕"/>';
const tabToken = "</w:t><w:tab/><w:t>";

it.each(["", "가나"])("does not rescan completed lines for successive tabs separated by %j", separator => {
  // Count visits rather than timing a machine-dependent performance threshold.
  let reads = 0;
  const runs: CanvasTextRun[] = [{ get text() { reads++; return "Start"; }, fontFamily: "Courier New" }];
  const tabs = new Set<number>();
  for (let i = 0; i < 128; i++) {
    if (i && separator) runs.push({ text: separator, fontSizePt: 12, fontFamily: "맑은 고딕" });
    tabs.add(runs.length);
    runs.push({ text: "    " });
  }
  measureLeftTabs(runs, tabs, { positions: [], intervalPt: 36, leftPt: 0, firstLinePt: 0 }, 60);
  const widths = [...tabs].map(i => runs[i].listTabWidthPt);
  expect(widths[0]).toBeCloseTo(36 - 5 * 10 * 1229 / 2048);
  expect(widths.slice(1)).toEqual(Array(127).fill(separator ? 12 : 36));
  expect(reads).toBeLessThan(40);
});

it.each(["body", "table"])("uses the 36pt Word grid when the tab interval is omitted in the %s", async where => {
  const p = paragraph("가나다" + tabToken + tabToken + "끝")
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const control = await convert(body, "", "", '<w:defaultTabStop w:val="720"/>');
  expect(control.xml.match(/<hp:tab width="3600"/g)).toHaveLength(2);
  for (const settings of ["", "<w:zoom w:percent=\"100\"/>"]) {
    const { xml, canvasDocument } = await convert(body, "", "", settings);
    expect(xml).toEqual(control.xml);
    const pkg = await new DocxCanvasRenderer().buildZip(canvasDocument);
    const doc = await pkg.file("word/document.xml")!.async("string");
    expect(doc.match(/<w:tab\/>/g)).toHaveLength(2);
    expect(doc).not.toContain("<w:tabs>");
  }
});

it("resumes the implicit tab grid from the margin when an edit crosses the last custom stop", async () => {
  const props = '<w:tabs><w:tab w:val="left" w:pos="840"/></w:tabs><w:ind w:left="160"/>';
  const p = paragraph("가나" + tabToken + "끝", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const { canvasDocument } = await convert(p);
  const pkg = await new DocxCanvasRenderer().buildZip(canvasDocument);
  const xml = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", xml.replace("가나", "가나다라마바"));
  const edited = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const section = await (await JSZip.loadAsync(edited.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section).toContain('<hp:tab width="2800"');
});

it.each(["body", "table"])("uses the document tab interval after an exact hit and adjacent tabs in the %s", async where => {
  const p = paragraph("가나다라" + tabToken + tabToken + "끝", 0, 0)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { xml, canvasDocument } = await convert(body, "", "", '<w:defaultTabStop w:val="960"/>');
  expect(xml.match(/<hp:tab width="4800"/g)).toHaveLength(2);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const doc = await JSZip.loadAsync(bytes);
  expect(await doc.file("word/settings.xml")!.async("string")).toContain('<w:defaultTabStop w:val="960"/>');
  expect((await doc.file("word/document.xml")!.async("string")).match(/<w:tab\/>/g)).toHaveLength(2);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section.match(/<hp:tab width="4800"/g)).toHaveLength(2);
});

it.each([
  ["body", 0], ["table", 0], ["body", 8], ["table", 8],
] as const)("keeps default tabs responsive to edits in the exported %s with %ipt left inset", async (where, left) => {
  const props = left ? '<w:ind w:left="' + left * 20 + '"/>' : "";
  const p = paragraph("가나다라" + tabToken + "끝", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const result = await convert(body, "", "", '<w:defaultTabStop w:val="720"/>');
  const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const pkg = await JSZip.loadAsync(bytes);
  const xml = await pkg.file("word/document.xml")!.async("string");
  expect(xml).toContain("가나다라");
  pkg.file("word/document.xml", xml.replace("가나다라", "가"));
  const edited = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const section = await (await JSZip.loadAsync(edited.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section).toContain('<hp:tab width="' + (24 - left) * 100 + '"');
  expect(xml).not.toContain("<w:tabs>");
  if (left) {
    expect(xml).toContain('w:left="160"');
    const again = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(edited.canvasDocument));
    const saved = await again.file("word/document.xml")!.async("string");
    expect(saved).toContain('w:left="160"');
    if (where === "body") {
      expect(xml).toContain("margin-left:30.000pt");
      expect(saved).toContain("margin-left:30.000pt");
    }
  }
});

it.each(["body", "table"])("keeps unused stops without document settings in the %s", async where => {
  const props = '<w:tabs><w:tab w:val="left" w:pos="600"/><w:tab w:val="left" w:pos="1760"/>' +
    '<w:tab w:val="left" w:pos="2560"/></w:tabs>';
  const p = paragraph("가나다라마" + tabToken + "끝", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { canvasDocument } = await convert(body);
  const pkg = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(canvasDocument));
  const xml = await pkg.file("word/document.xml")!.async("string");
  expect(Array.from(xml.matchAll(/<w:tab w:val="left" w:pos="(\d+)"/g), m => Number(m[1])))
    .toEqual([600, 1760, 2560]);
});

it("uses a custom stop first and resumes the document grid after it", async () => {
  const props = '<w:tabs><w:tab w:val="left" w:pos="1060"/></w:tabs><w:ind w:left="160" w:firstLine="80"/>';
  const p = paragraph("가" + tabToken + "나" + tabToken + "다", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const { xml } = await convert(p, "", "", '<w:defaultTabStop w:val="720"/>');
  expect(Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual([2900, 700]);
});

it.each(["body", "table"])("restores a skipped custom stop after shortening text in the %s", async where => {
  const props = '<w:tabs><w:tab w:val="left" w:pos="600"/></w:tabs><w:ind w:left="160"/>';
  const p = paragraph("가나다라마" + tabToken + "한" + tabToken + "끝", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const result = await convert(body, "", "", '<w:defaultTabStop w:val="960"/>');
  const gaps = (s: string) => Array.from(s.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  expect(gaps(result.xml)).toEqual([2800, 3600]);
  const pkg = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument));
  const xml = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", xml.replace("가나다라마", "가"));
  const edited = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const section = await (await JSZip.loadAsync(edited.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(gaps(section)).toEqual([1000, 600]);
  expect(xml.match(/<w:tab w:val="left"[^>]*\/>/g)).toEqual(['<w:tab w:val="left" w:pos="600"/>']);
});

it.each(["0", "-1", "NaN"])("does not infer a tab grid from an invalid interval of %s", async interval => {
  const { xml } = await convert(paragraph("A" + tabToken + "B"), "", "", '<w:defaultTabStop w:val="' + interval + '"/>');
  expect(xml).not.toContain("<hp:tab ");
  expect(xml).toContain("A    B");
});

it.each(["body", "cell"])("retains editable left stops and measured gaps in a Word %s", async where => {
  const prefix = '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>';
  const p = paragraph(["건", "문서", "완료"].join(tabToken), 0, 0, leftStops)
    .replace("<w:r>", prefix);
  const split = p.replaceAll("<w:tab/>", "</w:r><w:r><w:tab/></w:r>" + prefix);
  const content = p + split;
  const body = where === "body" ? content :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + content + '</w:tc></w:tr></w:tbl>';
  const { canvasDocument, xml } = await convert(body);
  const widths = (s: string) => Array.from(s.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  expect(widths(xml)).toEqual([6000, 4800, 6000, 4800]);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const doc = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  expect(doc.match(/<w:tab\/>/g)).toHaveLength(4);
  expect(doc.match(/<w:tabs><w:tab w:val="left" w:pos="1440"\/><w:tab w:val="left" w:pos="2880"\/><\/w:tabs>/g)).toHaveLength(2);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(widths(await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string"))).toEqual(widths(xml));
});

it("skips passed stops, resets after breaks, and leaves literal spaces alone", async () => {
  const p = paragraph("가나다라마바사아" + tabToken + "끝</w:t><w:br/><w:t>가" + tabToken + "끝", 0, 0, leftStops)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="20"/></w:rPr>');
  const { xml } = await convert(p + p.replaceAll("<w:tab/>", "<w:t>    </w:t>"));
  expect(Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual([6400, 6200]);
});

it("advances from the last wrapped line before a tab, including after DOCX export", async () => {
  const props = leftStops + '<w:ind w:right="5500"/>';
  const body = paragraph("ABCDEFGHIJ ABCD" + tabToken + "XYZ", 0, 0, props, 20)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="24"/></w:rPr>') + paragraph("Next");
  const { canvasDocument, xml } = await convert(body);
  expect(xml).toContain('<hp:tab width="4320"');
  expect(canvasDocument.pages[0].elements[1].bounds.y).toBe(90);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(via.canvasDocument.pages[0].elements[0].textRuns!.find(r => r.tabStopPt)?.tabStopPt).toBe(72);
});

it("merges inherited and direct stops by position, including an explicit clear", async () => {
  const styles = '<w:style w:styleId="Base" w:type="paragraph"><w:pPr>' + leftStops + '</w:pPr><w:rPr>' + tabFont + '</w:rPr></w:style>' +
    '<w:style w:styleId="Row" w:type="paragraph"><w:basedOn w:val="Base"/><w:pPr>' +
    '<w:tabs><w:tab w:val="left" w:pos="2160"/></w:tabs></w:pPr></w:style>';
  const props = '<w:pStyle w:val="Row"/><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs>';
  const { xml } = await convert(paragraph("가" + tabToken + "나" + tabToken + "다", 0, 0, props), styles);
  expect(Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual([9800, 2600]);
});

it.each(["body", "cell"])("preserves tab stops relative to the indented %s and resets after a break", async where => {
  const props = leftStops + '<w:ind w:left="365" w:firstLine="195"/>';
  const p = paragraph("가" + tabToken + "나</w:t><w:br/><w:t>가" + tabToken + "다" + tabToken + "끝", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="24"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { canvasDocument, xml } = await convert(body);
  const tabs = (s: string) => Array.from(s.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  expect(tabs(xml)).toEqual([3200, 4175, 6000]);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  const positions = Array.from(word.matchAll(/<w:tab w:val="left" w:pos="(\d+)"/g), m => Number(m[1]));
  // Retain the page ruler for later edits past the final custom stop.
  expect(positions).toEqual([1440, 2880]);
  expect(word).toContain('w:left="365"');
  if (where === "body") expect(word).toContain("margin-left:30.000pt");
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(tabs(section)).toEqual(tabs(xml));
});

it.each([["body", 36], ["cell", 36], ["body", 12], ["cell", 12]] as const)(
  "keeps custom and default tabs across a hanging break in a %s with a %ipt left indent", async (where, left) => {
    const stop = '<w:tab w:val="right" w:pos="1920" w:leader="dot"/>';
    const props = '<w:tabs>' + stop + '</w:tabs><w:ind w:left="' + left * 20 + '" w:hanging="240"/>';
    const line = "ABC" + tabToken + "XYZ";
    const p = paragraph(line + tabToken + "Z</w:t><w:br/><w:t>" + line, 0, 0, props)
      .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
    const body = where === "body" ? p :
      '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
    const { canvasDocument: original, xml } = await convert(body);
    let canvasDocument = original;
    // ABC and XYZ each take 18pt. The next grid line after 96pt is 108pt.
    const widths = [(96 - left + 12 - 36) * 100, 1200, (96 - left - 36) * 100];
    const tabs = (s: string) => Array.from(s.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
    expect(tabs(xml)).toEqual(widths);
    for (let pass = 0; pass < 2; pass++) {
      const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
      const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
      expect(word).toContain("<w:tabs>" + stop + "</w:tabs>");
      expect(word).toContain('w:left="' + left * 20 + '" w:right="0" w:hanging="240"');
      if (where === "body") expect(word).toContain("margin-left:30.000pt");
      const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
      const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
      expect(tabs(section)).toEqual(widths);
      canvasDocument = via.canvasDocument;
    }
  }
);

it.each(["body", "cell"])("uses a hanging label stop and a second centered tab together in a %s", async where => {
  const ruler = '<w:tabs><w:tab w:val="left" w:pos="360"/>' +
    '<w:tab w:val="center" w:pos="1920" w:leader="dot"/></w:tabs>';
  const props = ruler + '<w:ind w:left="360" w:hanging="240"/>';
  const p = paragraph("A" + tabToken + "AB" + tabToken + "XYZ", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { canvasDocument, xml } = await convert(body);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  expect(word).toContain(ruler);
  expect(word.match(/<w:tab\/>/g)).toHaveLength(2);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const round = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  for (const section of [xml, round]) {
    // A ends at 12pt. AB ends at 30pt and XYZ starts at 96 - 9pt.
    expect(Array.from(section.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual([600, 5700]);
  }
});

it.each([["center", 237], ["right", 239]] as const)(
  "preserves the %s alignment anchor at %ipt after rounding the textbox allowance", async (align, width) => {
    const props = '<w:jc w:val="' + align + '"/><w:ind w:right="' + (360 - width) * 20 + '"/>';
    const { canvasDocument, xml } = await convert(paragraph("OK", 0, 0, props, 20));
    const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
    const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
    const saved = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const anchor = (s: string) => {
      const box = s.match(/<hp:rect\b[\s\S]*?<\/hp:rect>/)![0];
      const x = Number(box.match(/horzOffset="(\d+)"/)![1]);
      const w = Number(box.match(/<hp:sz width="(\d+)"/)![1]);
      return x + (align === "right" ? w : w / 2);
    };
    expect(anchor(xml)).toBe(3000 + (align === "right" ? 100 : 50) * width);
    expect(anchor(saved)).toBe(anchor(xml));
  }
);

it("wraps before a tab when only the first line has insufficient width", async () => {
  const props = '<w:tabs><w:tab w:val="left" w:pos="1640"/></w:tabs>' +
    '<w:ind w:left="360" w:firstLine="250" w:right="4580"/>';
  const p = paragraph("ABCDEFGHIJ ABCD" + tabToken + "END", 0, 0, props, 20)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="24"/></w:rPr>');
  const { xml, pages } = await convert(p + paragraph("Next"));
  expect(xml).toContain('<hp:tab width="3520"');
  expect(pages[0].elements[1].bounds.y).toBe(70);
});

it("leaves unrelated tab stops and tab leaders outside list alignment", async () => {
  const props = '<w:tabs><w:tab w:pos="720" w:val="left"/></w:tabs><w:ind w:left="720" w:hanging="720"/>';
  const p = paragraph("X</w:t><w:tab/><w:t>Y", 0, 0, props);
  const body = [p.replace('w:pos="720"', 'w:pos="600"'), p.replace('w:val="left"', 'w:val="right"'),
    p.replace('w:pos', 'w:leader="dot" w:pos'), p.replace("</w:tabs>", '<w:tab w:pos="960" w:val="left"/></w:tabs>'),
    p.replace("X</w:t>", "An unusually long label</w:t>")];
  const { pages, xml } = await convert(body.join(""));
  expect(pages[0].elements).toHaveLength(body.length);
  expect(pages[0].elements.every(e => e.textRuns![0].text.endsWith("    Y"))).toBe(true);
  expect(xml).not.toMatch(/<hp:tab\b/);

  // With no hanging indent, the 36pt custom stop is at the text origin.
  // Advance to the next automatic position (72pt) after the 5.6pt label.
  const regular = await convert(p.replace('w:hanging="720"', 'w:firstLine="0"'));
  expect(regular.xml.match(/<hp:tab width="(\d+)"/g)).toEqual(['<hp:tab width="3040"']);
  expect(regular.pages[0].elements[0].textRuns!.map(r => r.text)).toEqual(["X", " ", "Y"]);
});

it("keeps the first-line offset on mixed text and picture paragraphs and inside table cells", async () => {
  const result = await new CanvasPipeline().convertDocxToHwpx(await makeMixedIndentReport());
  const elements = result.canvasDocument.pages[0].elements;
  const first = elements.filter(e => /^(First|Hanging)/.test(e.textRuns?.[0].text ?? ""));
  expect(first.map(e => e.bounds.x)).toEqual([84, 48, 84, 48]);
  expect(first.map(e => e.paragraphIndent?.firstLinePt)).toEqual([36, -36, 36, -36]);
  expect(first.every(e => e.inlineRow?.leftPt === 48 && e.inlineRow.widthPt === 306)).toBe(true);
  expect(elements.filter(e => e.textRuns?.[0].text === "Continuation").map(e => e.bounds.x)).toEqual([48, 84, 48, 84]);
  const table = elements.find(e => e.tableData)!.tableData!;
  expect(table.rowHeightsPt).toEqual([88.5, 88.5]);
  expect(result.canvasDocument.pages[1].elements[0].textRuns![0].text).toBe("End");
  expect(table.cells.map(row => row[0].paragraphLayouts![0].paragraphIndent)).toEqual([
    { leftPt: 18, rightPt: 36.01, firstLinePt: 36 }, { leftPt: 18, rightPt: 36, firstLinePt: -36 },
  ]);
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(xml.match(/<hp:pic\b/g)).toHaveLength(6);
  expect(xml.match(/<hp:drawText\b/g)).toHaveLength(9);
});

it("uses the following-line width after both automatic and explicit page boundaries", async () => {
  const indent = '<w:ind w:start="1080" w:end="720" w:hanging="720"/>';
  const lines = Array.from({ length: 14 }, (_, i) => "ROW " + (i + 1)).join("</w:t><w:br/><w:t>");
  const { pages } = await convert(paragraph(lines, 0, 0, indent, 40));
  expect(pages.map(p => p.elements[0].paragraphIndent)).toEqual([
    { leftPt: 0, rightPt: 0, firstLinePt: -36 }, { leftPt: 36, rightPt: 0, firstLinePt: 0 },
  ]);
  const forced = await convert(paragraph('A</w:t><w:br w:type="page"/><w:t>B', 0, 0, indent));
  expect(forced.pages.map(p => p.elements[0].bounds.x)).toEqual([48, 84]);
  expect(forced.pages.map(p => p.elements[0].bounds.width)).toEqual([306, 270]);
});

it("keeps the fractional Courier New advance at the wrap boundary without narrowing a fitting line", async () => {
  const row = (count: number, extraTwips: number) => {
    const right = 7200 - count * 144 - extraTwips;
    return '<w:p><w:pPr><w:ind w:right="' + right + '"/><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
      '<w:r><w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="24"/></w:rPr><w:t>' +
      "W".repeat(count - 5) + " cell</w:t></w:r></w:p>";
  };
  const { pages } = await convert(row(41, 0) + row(41, 1) + row(49, 1) + row(49, 2));
  const elements = pages[0].elements;
  expect(elements.map(e => e.bounds.height)).toEqual([40, 20, 40, 20]);
  expect(elements.map(e => e.paragraphIndent?.rightPt ?? 0)).toEqual([0.01, 0, 0.06, 0]);
});

it("respects space and empty list suffixes even when the level has a hanging indent", async () => {
  const zip = await JSZip.loadAsync(await makeListIndentReport());
  const numbering = await zip.file("word/numbering.xml")!.async("string");
  zip.file("word/numbering.xml", numbering
    .replace('<w:lvlText w:val="%1."/>', '<w:suff w:val="space"/><w:lvlText w:val="%1."/>')
    .replace('<w:lvlText w:val="%1.%2"/>', '<w:suff w:val="nothing"/><w:lvlText w:val="%1.%2"/>'));
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(xml).not.toContain("<hp:tab ");
  expect(xml).toContain("<hp:t>1. </hp:t>");
  expect(xml).toContain("<hp:t>1.1</hp:t>");
});

it("keeps automatic spacing on wrapped header and footer pictures without a body page split", async () => {
  const pkg = await JSZip.loadAsync(await makeWrappedHeaderReport());
  for (const name of ["word/header1.xml", "word/footer1.xml"]) {
    const story = await pkg.file(name)!.async("string");
    pkg.file(name, story.replace('w:line="440"', 'w:line="320"').replace('w:lineRule="exact"', 'w:lineRule="auto"')
      .replaceAll('cy="152400"', 'cy="304800"'));
  }
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const kind of ["header", "footer"]) {
    const story = canvasDocument.pages[0].elements.filter(e => e.id.startsWith(kind));
    expect(story[0].inlineRow?.firstLineLeadingPt).toBe(0);
    expect(story[0].autoLineSpacingPct).toEqual([119]);
  }
});

function hangulParagraph(parts: string[], properties = "") {
  const run = (text: string, color = "1F54AB") => '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/>' +
    '<w:sz w:val="24"/><w:color w:val="' + color + '"/></w:rPr><w:t xml:space="preserve">' + text + '</w:t></w:r>';
  return '<w:p><w:pPr>' + properties + '<w:spacing w:after="0" w:line="320" w:lineRule="auto"/></w:pPr>' +
    parts.map((text, i) => run(text, i === 1 ? "B71212" : undefined)).join("") + '</w:p>';
}

function hangulBody(rows: string[], table: boolean) {
  return table ? '<w:tbl><w:tblPr><w:tblW w:w="7200" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid>' +
    rows.map(row => '<w:tr><w:tc><w:tcPr><w:tcW w:w="7200" w:type="dxa"/></w:tcPr>' + row + '</w:tc></w:tr>').join("") + '</w:tbl>' : rows.join("");
}

it.each([false, true])("measures Korean sentence endings and dates without extra lines (table=%s)", async table => {
  const visit = ["신청하신 방문 날짜와 담당자 연락처를 ", "확인합니다."];
  const parts = [visit, visit, ["참가 신청 기간은 2026.12.11.부터 ", "시작합니다."]];
  // Word leaves 4pt or 1pt for the final period, and 5pt after the complete date sentence.
  // The cell already has 216 twips of horizontal padding.
  const right = [1658, 1718, 2135];
  const rows = parts.map((runs, i) => hangulParagraph(runs, '<w:ind w:right="' + (right[i] - (table ? 216 : 0)) + '"/>'));
  const direct = await convert(hangulBody(rows, table));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const via = await new CanvasPipeline().convertDocxToHwpx(output);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  for (const xml of [word, direct.xml, section]) {
    const text = xml.split(/<\/(?:w|hp):p>/).map(p =>
      [...p.matchAll(/<(?:w|hp):t\b[^>]*>([^<]*)<\/(?:w|hp):t>/g)].map(m => m[1]).join("")).filter(Boolean);
    expect(text).toEqual(parts.map(runs => runs.join("")));
    expect(xml).not.toMatch(/<w:br\b|<hp:lineBreak\b/);
  }
  for (const pages of [direct.pages, via.canvasDocument.pages]) {
    expect(pages).toHaveLength(1);
    const elements = pages[0].elements;
    const heights = table ? elements[0].tableData!.rowHeightsPt! : elements.map(e => e.bounds.height);
    expect(heights.map(Math.round)).toEqual([28, 55, 28]);
    const runs = table ? elements[0].tableData!.cells.map(row => row[0].textRuns!) : elements.map(e => e.textRuns!);
    // Viewer fits the word back onto the first line unless the measured
    // Hangul advance includes the spaces before the displaced word.
    expect(runs.map(r => r[0].hwpxHangulRatioPct)).toEqual([undefined, 104, undefined]);
  }
});

it.each([false, true])("reserves the complete Korean word only when Viewer could pull it back (table=%s)", async table => {
  const parts = ["회의 자료와 참석자 명단은 오늘 ", "오후", "까지 보내 주세요"];
  // The prefix including 오후까지 needs 225.09pt in Word and about 215.88pt
  // in Viewer. At 210pt even Viewer cannot recover the entire word.
  const rows = [220, 210, 232].map(width => hangulParagraph(parts,
    '<w:ind w:right="' + ((360 - width) * 20 - (table ? 216 : 0)) + '"/>'));
  const direct = await convert(hangulBody(rows, table));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(output);
  for (const pages of [direct.pages, via.canvasDocument.pages]) {
    const elements = pages[0].elements;
    const rows = table ? elements[0].tableData!.cells.map(row => row[0].textRuns!) : elements.map(e => e.textRuns!);
    expect(rows.map(row => row.map(r => r.text).join(""))).toEqual(Array(3).fill(parts.join("")));
    expect(rows.map(row => [...new Set(row.map(r => r.hwpxHangulRatioPct))])).toEqual([[105], [undefined], [undefined]]);
  }
  const pkg = await JSZip.loadAsync(via.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const ratios = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<hh:ratio hangul="(\d+)"/g)]
    .map(m => [m[1], m[2]]));
  const normal = header.match(/<hh:style [^>]*engName="Normal"[^>]*charPrIDRef="(\d+)"/)![1];
  expect(ratios.get(normal)).toBe("100");
  const starts = [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>회의/g)];
  expect(starts.map(m => ratios.get(m[1]))).toEqual(["105", "100", "100"]);
  expect(section).not.toContain("<hp:lineBreak");
  expect(await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string")).not.toContain("<w:br");
});

it.each([
  ["참가자 이름과 소속을 확인한 뒤 접수처에서 명찰과 자료를 받으시기 바랍니다.", ""],
  ["신청하신 방문 날짜와 담당자 연락처를 확인합니다.", '<w:ind w:right="1718"/>'],
])("does not widen a line whose next word moved to a different page in %s", async (text, indent) => {
  const body = hangulParagraph([text], '<w:widowControl w:val="0"/>' + indent);
  const section = '<w:sectPr><w:pgSz w:w="8400" w:h="1820"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>");
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  for (const result of [direct, via]) {
    expect(result.canvasDocument.pages).toHaveLength(2);
    const runs = result.canvasDocument.pages.flatMap(p => p.elements[0].textRuns!);
    expect(runs.map(r => r.text).join("")).toBe(text);
    expect(runs.every(r => r.hwpxHangulRatioPct === undefined)).toBe(true);
  }
});

it.each([false, true])("keeps short Korean words beyond the 105 percent boundary editable (table=%s)", async table => {
  const sentence = ["한 달 두 달 세 달 네 달 다섯 달 여섯 달 ", "일곱", " 달 여덟 달 아홉 달 열 달"];
  const body = hangulBody([239.9, 241.45, 250, 228].map(width =>
    hangulParagraph(sentence, '<w:ind w:right="' + (Math.round((360 - width) * 20) - (table ? 216 : 0)) + '"/>')), table);
  const direct = await convert(body);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const pages of [direct.pages, via.canvasDocument.pages]) {
    const elements = pages[0].elements;
    const rows = table ? elements[0].tableData!.cells.map(row => row[0].textRuns!) : elements.map(e => e.textRuns!);
    expect(rows.map(row => row.map(r => r.text).join(""))).toEqual(Array(4).fill(sentence.join("")));
    expect(rows.map(row => row[0].hwpxHangulRatioPct)).toEqual([106, 107, 105, undefined]);
  }
  const header = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/header.xml")!.async("string");
  expect(header.match(/<hh:ratio hangul="(\d+)"/)?.[1]).toBe("100");
  expect(header).toContain('<hh:ratio hangul="106"');
  expect(header).toContain('<hh:ratio hangul="107"');
  expect(direct.xml).not.toContain("<hp:lineBreak");
});

it.each([false, true])("keeps both boundaries in a hanging paragraph without splitting the Word run (table=%s)", async table => {
  const start = "국제학술대회 참가자는 기념품수령신청서를 ";
  const rest = "작성한 후 안내소에서 교환권을 받습니다";
  const text = start + rest;
  const rows = [[text], [start, rest], [start.slice(0, 7), text.slice(7)]].map(parts =>
    hangulParagraph(parts, '<w:ind w:left="480" w:hanging="480" w:right="' + (table ? 624 : 840) + '"/>')
      .replaceAll('w:sz w:val="24"', 'w:sz w:val="32"'));
  const direct = await convert(hangulBody(rows, table));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const xml = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  expect(xml).toContain(text);
  expect(xml).not.toContain("<w:br");
  const via = await new CanvasPipeline().convertDocxToHwpx(output);
  const pkg = await JSZip.loadAsync(via.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const ratios = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<hh:ratio hangul="(\d+)"/g)]
    .map(m => [m[1], Number(m[2])]));
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  expect(section).not.toContain("<hp:lineBreak");
  const spans = [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]+)<\/hp:t>/g)];
  expect(spans.map(m => m[2]).join("")).toBe(text.repeat(3));
  const actual = spans.flatMap(m => [...m[2]].filter(c => c !== " ").map(() => ratios.get(m[1])));
  const expected = [...Array(19).fill(103), ...Array(17).fill(105)];
  expect(actual).toEqual([...expected, ...expected, ...expected]);
});

it.each([false, true])("keeps a Korean word together across formatting runs with a paragraph override (table=%s)", async table => {
  // With no mid-word break the red prefix moves with the rest of 확인하시고.
  // Splitting after the third syllable would fit all of the text on two lines.
  const props = ['<w:pStyle w:val="Syllables"/>', '<w:pStyle w:val="Syllables"/><w:wordWrap/>', ""];
  const size = table ? 25 : 26;
  const parts = ["가".repeat(size) + " ", "확인", "하시고", " " + "나".repeat(size)];
  const body = hangulBody(props.map(p => hangulParagraph(parts, p)), table);
  const styles = '<w:style w:type="paragraph" w:styleId="Syllables"><w:pPr><w:wordWrap w:val="0"/></w:pPr></w:style>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body +
    '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>')
    .file("word/styles.xml", "<w:styles>" + styles + "</w:styles>");
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const via = await pipe.convertDocxToHwpx(output);
  for (const result of [direct, via]) {
    const page = result.canvasDocument.pages[0];
    if (table) {
      const data = page.elements[0].tableData!;
      expect(data.cells.map(row => row[0].paragraphLayouts![0].autoLines?.count)).toEqual([2, 3, 3]);
    } else {
      expect(page.elements.map(e => Math.round(e.bounds.height))).toEqual([55, 83, 83]);
    }
    const packageXml = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await packageXml.file("Contents/header.xml")!.async("string");
    const section = await packageXml.file("Contents/section0.xml")!.async("string");
    // At the narrower Viewer advance, a fourth syllable can slip onto
    // the first line. Only the paragraph with syllable breaks needs this.
    const runs = table ? page.elements[0].tableData!.cells.map(row => row[0].textRuns!)
      : page.elements.map(e => e.textRuns!);
    expect(runs.map(r => r[0].hwpxHangulRatioPct)).toEqual([103, undefined, undefined]);
    expect(header).toContain('<hh:ratio hangul="103"');
    expect(header.match(/breakNonLatinWord="KEEP_WORD"/g)).toHaveLength(1);
    expect(section).not.toContain("<hp:lineBreak");
  }
  expect(word.match(/<w:wordWrap w:val="0"/g)).toHaveLength(1);
  expect(word).not.toContain("<w:br");
});

it("allows Viewer to fit a one-line Korean ending without squeezing a real soft wrap", async () => {
  // The closing parenthesis fits by 0.112pt. A square bracket pair
  // exceeds the same 231.1pt measure by 0.464pt.
  const pre = "신청하신 방문 날짜와 담당자 연락처를 ";
  const xml = ["(확인사항)", "[등록완료]"].map(word =>
    hangulParagraph([pre, word], '<w:ind w:right="2578"/>').replaceAll("맑은 고딕", "Apple SD Gothic Neo")).join("");
  const direct = await convert(xml);
  const word = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(word);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  for (const result of [direct.xml, section]) {
    expect([...result.matchAll(/<hp:subList\b[^>]*\blineWrap="(\w+)"/g)].map(m => m[1])).toEqual(["SQUEEZE", "BREAK"]);
    expect(result).not.toContain("<hp:lineBreak");
  }
});

const keepNext = "<w:keepNext/>";
const topicStyles = '<w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:keepNext/></w:pPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Topic"><w:basedOn w:val="Base"/></w:style>';
const topic = '<w:pStyle w:val="Topic"/>';
const manual = (parts: string[]) => parts.join("</w:t><w:br/><w:t>");

it("moves chained headings with their body while dropping only the gap across the page", async () => {
  const lead = paragraph("intro", 0, 4, "", 378);
  const title = paragraph("접수", 7, 6, topic);
  const sub = paragraph("준비물", 4, 5, keepNext);
  const body = paragraph("신청서", 8);
  const direct = await convert(lead + title + sub + body, topicStyles);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const pages of [direct.pages, via.canvasDocument.pages]) {
    expect(pages.map(p => p.elements.map(e => e.textRuns![0].text))).toEqual([["intro"], ["접수", "준비물", "신청서"]]);
    expect(pages[1].elements.map(e => e.bounds.y)).toEqual([30, 54, 80]);
    expect(new Set(pages[1].elements.map(e => e.zIndex)).size).toBe(3);
  }
  expect(direct.xml.match(/pageBreak="1"/g)).toHaveLength(1);
  const off = paragraph("준비물", 4, 5, topic + '<w:keepNext w:val="0"/>');
  const control = await convert(lead + title + off + body, topicStyles);
  expect(control.pages.map(p => p.elements.length)).toEqual([3, 1]);
});

it.each([
  ["", 385, [1, 2]],
  ['<w:widowControl w:val="0"/>', 385, [3, 1]],
  ["", 376, [3, 1]],
  ["<w:keepLines/>", 376, [1, 2]],
  ["<w:pageBreakBefore/>", 385, [2, 1]],
] as const)("uses the following paragraph's actual first-page minimum (%s, %i)", async (props, height, counts) => {
  const body = paragraph("lead", 0, 0, "", height) + paragraph("title", 0, 0, keepNext) +
    paragraph(manual(["one", "two", "three", "four"]), 0, 0, props);
  const result = await convert(body);
  expect(result.pages.map(p => p.elements.length)).toEqual(counts);
  const text = result.pages.flatMap(p => p.elements.flatMap(e => e.textRuns!.map(r => r.text))).join("").replace(/\n/g, "");
  expect(text).toBe("leadtitleonetwothreefour");
});

it.each([
  [keepNext, ["A\nB", "C\nD"]],
  [keepNext + '<w:widowControl w:val="off"/>', ["A\nB\nC", "D"]],
  [keepNext + "<w:keepLines/>", ["A\nB\nC\nD"]],
] as const)("carries only the required trailing lines of a heading (%s)", async (props, expected) => {
  const result = await convert(paragraph("lead", 0, 0, "", 350) +
    paragraph(manual(["A", "B", "C", "D"]), 0, 0, props) + paragraph("next"));
  const text = result.pages.flatMap(p => p.elements.map(e => e.textRuns!.map(r => r.text).join("")));
  expect(text).toEqual(["lead", ...expected, "next"]);
  const last = result.pages[1].elements;
  expect(last.map(e => e.bounds.y)).toEqual([30, 30 + 18 * expected.at(-1)!.split("\n").length]);
});

it("keeps a caption with the first printable table group, including a repeating header", async () => {
  const row = (text: string, header = "") => "<w:tr><w:trPr>" + header + "</w:trPr><w:tc>" + paragraph(text) + "</w:tc></w:tr>";
  const table = "<w:tbl>" + row("col", "<w:tblHeader/>") + row("one") + row("two") + "</w:tbl>";
  const { pages } = await convert(paragraph("lead", 0, 0, "", 380) + paragraph("title", 0, 5, topic) + table, topicStyles);
  expect(pages.map(p => p.elements.map(e => e.type))).toEqual([["text"], ["text", "table"]]);
  expect(pages[1].elements.map(e => e.bounds.y)).toEqual([30, 53]);
  expect(pages[1].elements[1].tableData?.rowCount).toBe(3);
  const fits = await convert(paragraph("lead", 0, 0, "", 365) + paragraph("title", 0, 5, topic) + table, topicStyles);
  expect(fits.pages.map(p => p.elements.at(-1)?.tableData?.rowCount)).toEqual([2, 2]);
});

it("starts an oversized chain on a fresh page and lets it continue without empty pages", async () => {
  const heads = Array.from({ length: 7 }, (_, i) => paragraph("H" + i, 0, 0, keepNext, 60)).join("");
  const { pages } = await convert(paragraph("intro", 0, 0, "", 120) + heads + paragraph("tail", 0, 0, keepNext));
  expect(pages.map(p => p.elements.length)).toEqual([1, 7, 1]);
  expect(pages.map(p => p.elements[0].bounds.y)).toEqual([30, 30, 30]);
});

it("keeps exact twip boundaries when a caption and table or two body lines fill a page", async () => {
  // 206.10 + 223.90 and 206.10 + 2 * 111.95 both use all 430 printable points.
  const lead = paragraph("lead", 0, 0, "", 20);
  const table = '<w:tbl><w:tr><w:trPr><w:trHeight w:hRule="exact" w:val="4478"/></w:trPr><w:tc>' +
    paragraph("cell") + "</w:tc></w:tr></w:tbl>";
  const grid = await convert(lead + paragraph("title", 0, 0, keepNext, 206.1) + table);
  expect(grid.pages.map(p => p.elements.length)).toEqual([1, 2]);
  const rows = await convert(lead + paragraph("title", 0, 0, keepNext, 206.1) +
    paragraph(manual(["A", "B", "C", "D"]), 0, 0, "", 111.95));
  expect(rows.pages.map(p => p.elements.at(-1)!.textRuns![0].text)).toEqual(["lead", "A\nB", "C\nD"]);
});

it("ignores a removed keepNext setting in the paragraph's change history", async () => {
  const old = '<w:pPrChange w:id="1" w:author="editor"><w:pPr><w:keepNext/></w:pPr></w:pPrChange>';
  const title = paragraph("title").replace("</w:pPr>", old + "</w:pPr>");
  const result = await convert(paragraph("lead", 0, 0, "", 400) + title + paragraph("next"));
  expect(result.pages.map(p => p.elements.length)).toEqual([2, 1]);
});

const decimalNumbering = '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0">' +
  '<w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:suff w:val="space"/>' +
  '</w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>';
const decimalList = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';

it.each(["body", "cell"])("keeps the fixed advance and inherited mark style of an empty numbered %s paragraph", async kind => {
  const props = '<w:pStyle w:val="Entry"/>' + decimalList;
  const styles = '<w:style w:type="paragraph" w:styleId="Entry"><w:pPr><w:spacing w:lineRule="exact" w:line="600"/>' +
    '</w:pPr><w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="24"/></w:rPr></w:style>';
  const entry = '<w:p><w:pPr>' + props + '<w:rPr><w:sz w:val="32"/></w:rPr></w:pPr></w:p>';
  const wrap = (part: string) => kind === "body" ? part : "<w:tbl><w:tr><w:tc>" + part + "</w:tc></w:tr></w:tbl>";
  const result = await convert(wrap(entry) + paragraph("Next"), styles, decimalNumbering);
  const [first, next] = result.pages[0].elements;
  const run = (kind === "body" ? first.textRuns : first.tableData!.cells[0][0].textRuns)![0];
  expect(next.bounds.y).toBe(60);
  expect(first.bounds.height).toBe(30);
  expect(run).toMatchObject({ text: "1. ", fontSizePt: 16, fontFamily: "Courier New", lineHeightPt: 30, lineHeightRule: "exact" });
  expect(run.paragraphMark).toBeUndefined();
  expect(result.xml).toContain("1. ");
  const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(via.canvasDocument.pages[0].elements.at(-1)!.bounds.y).toBe(60);
});

it("moves the next line to a new page when a number alone fills the remaining height", async () => {
  const lead = paragraph("lead", 0, 0, "", 400);
  const body = lead + paragraph("", 0, 0, decimalList, 30) + paragraph("next", 0, 0, decimalList);
  const { pages } = await convert(body, "", decimalNumbering);
  expect(pages.map(p => p.elements.map(e => e.textRuns!.map(r => r.text).join(""))))
    .toEqual([["lead", "1. "], ["2. next"]]);
});

it.each(["auto", "atLeast"])("measures a bare list marker like explicit text at %s spacing", async rule => {
  const base = '<w:spacing w:lineRule="' + rule + '" w:line="' + (rule === "auto" ? 312 : 440) + '"/>';
  const font = '<w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="32"/></w:rPr>';
  const bare = '<w:p><w:pPr>' + decimalList + base + font + '</w:pPr></w:p>';
  const typed = '<w:p><w:pPr>' + base + '</w:pPr><w:r>' + font + '<w:t xml:space="preserve">1. </w:t></w:r></w:p>';
  const metrics = async (p: string) => {
    const { pages } = await convert(p + paragraph("Next"), "", decimalNumbering);
    return pages[0].elements.map(e => [e.bounds, e.textRuns![0].fontSizePt, e.firstLineLeadingPt]);
  };
  expect(await metrics(bare)).toEqual(await metrics(typed));
});

it.each(["empty", "body", "cell", "override"])("applies an explicit number format only to the marker (%s)", async kind => {
  const size = kind === "override" ? 17 : 15;
  const format = '<w:rPr><w:sz w:val="' + size * 2 + '"/><w:color w:val="305A6F"/><w:b/><w:i w:val="0"/></w:rPr>';
  const level = decimalNumbering.match(/<w:lvl\b[\s\S]*?<\/w:lvl>/)![0].replace("</w:lvl>", format + "</w:lvl>");
  const numbering = kind === "override" ? decimalNumbering.replace("</w:num>",
    '<w:lvlOverride w:ilvl="0">' + level + '</w:lvlOverride></w:num>') :
    decimalNumbering.replace(/<w:lvl\b[\s\S]*?<\/w:lvl>/, level);
  const font = '<w:rPr><w:i/><w:sz w:val="20"/><w:color w:val="993300"/></w:rPr>';
  const item = paragraph(kind === "empty" ? "" : "Note", 0, 0, decimalList + font, 26)
    .replace("<w:r>", "<w:r>" + font);
  const body = kind === "cell" ? "<w:tbl><w:tr><w:tc>" + item + "</w:tc></w:tr></w:tbl>" : item;
  const { canvasDocument } = await convert(body, "", numbering);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const round = await new CanvasPipeline().convertDocxToHwpx(bytes);
  for (const doc of [canvasDocument, round.canvasDocument]) {
    const element = doc.pages[0].elements[0];
    const runs = (kind === "cell" ? element.tableData!.cells[0][0].textRuns : element.textRuns)!;
    expect(runs[0]).toMatchObject({ text: "1. ", fontSizePt: size, color: "#305A6F", fontWeight: 700, lineHeightPt: 26 });
    expect(runs[0].italic).toBeFalsy();
    if (kind !== "empty") expect(runs[1]).toMatchObject({ text: "Note", fontSizePt: 10, color: "#993300", italic: true });
  }
});

it("ignores a previous number style captured in the revision history", async () => {
  const history = '<w:rPr><w:rPrChange w:id="1" w:author="author"><w:rPr><w:sz w:val="44"/>' +
    '<w:b/><w:color w:val="E00000"/></w:rPr></w:rPrChange></w:rPr>';
  const numbering = decimalNumbering.replace("</w:lvl>", history + "</w:lvl>");
  const item = paragraph("Entry", 0, 0, decimalList, 30)
    .replace("<w:r>", '<w:r><w:rPr><w:sz w:val="24"/><w:color w:val="0044BB"/></w:rPr>');
  const { pages } = await convert(item, "", numbering);
  expect(pages[0].elements[0].textRuns![0]).toMatchObject({ text: "1. ", fontWeight: 400, fontSizePt: 12, color: "#0044BB" });
});

it("counts a numbered caption, cell and following paragraph once each across a move", async () => {
  const list = decimalList;
  const body = paragraph("lead", 0, 0, "", 400) + paragraph("title", 0, 0, keepNext + list) +
    "<w:tbl><w:tr><w:tc>" + paragraph("cell", 0, 0, list) + "</w:tc></w:tr></w:tbl>" + paragraph("next", 0, 0, list);
  const { pages } = await convert(body, "", decimalNumbering);
  const [title, table, after] = pages[1].elements;
  expect([title.textRuns, table.tableData!.cells[0][0].textRuns, after.textRuns]
    .map(runs => runs!.map(r => r.text).join(""))).toEqual(["1. title", "2. cell", "3. next"]);
});

it.each([true, false])("moves a heading and an inline picture paragraph together only when linked (%s)", async link => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  const row = xml.match(/<w:p>.*?<\/w:p>/s)![0].replace("<w:pPr>", "<w:pPr>" + (link ? keepNext : ""));
  const content = paragraph("lead", 0, 0, "", 380) + paragraph("title", 0, 0, keepNext) + row + paragraph("body");
  zip.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?(?=<w:sectPr>)/, "<w:body>" + content));
  const direct = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const word = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(word);
  for (const doc of [direct.canvasDocument, via.canvasDocument]) {
    expect(doc.pages).toHaveLength(2);
    const text = doc.pages.map(p => p.elements.flatMap(e => e.textRuns?.map(r => r.text) ?? []).join(""));
    expect(text[0].includes("title")).toBe(!link);
    expect(text[1].includes("Invoice 1048")).toBe(link);
    expect(text[1]).toContain("body");
  }
  const pics = direct.canvasDocument.pages.map(p => p.elements.filter(e => e.type === "image"));
  expect(pics.map(p => p.length)).toEqual(link ? [0, 1] : [1, 0]);
  expect(pics[link ? 1 : 0][0].bounds.y).toBeGreaterThanOrEqual(link ? 48 : 428);
});

it("splits only the last page of a long linked paragraph and retains every formatted line once", async () => {
  const labels = Array.from({ length: 25 }, (_, i) => "줄" + (i + 1));
  const runs = labels.map((text, i) => '<w:r><w:rPr><w:color w:val="' + (i % 2 ? "334455" : "556677") +
    '"/></w:rPr>' + (i ? "<w:br/>" : "") + "<w:t>" + text + "</w:t></w:r>").join("");
  const linked = paragraph("", 0, 0, keepNext, 20).replace("</w:p>", runs + "</w:p>");
  const { pages } = await convert(paragraph("lead", 0, 0, "", 340) + linked + paragraph("next"));
  expect(pages.map(p => p.elements.map(e => e.bounds.height))).toEqual([[340, 80], [380], [40, 18]]);
  const parts = [pages[0].elements[1], pages[1].elements[0], pages[2].elements[0]];
  const spans = parts.flatMap(e => e.textRuns!.filter(r => r.text.trim()));
  expect(spans.map(r => r.text.trim())).toEqual(labels);
  expect(spans.map(r => r.color)).toEqual(labels.map((_, i) => i % 2 ? "#334455" : "#556677"));
});

it("keeps the last two measured inline lines with the following paragraph", async () => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  const linked = xml.match(/<w:p>.*?<\/w:p>/s)![0].replace("<w:pPr>", "<w:pPr>" + keepNext)
    .replace("Invoice 1048", manual(["A", "B", "C", "D"]));
  const body = paragraph("lead", 0, 0, "", 330) + linked + paragraph("next");
  zip.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?(?=<w:sectPr>)/, "<w:body>" + body));
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const pages = result.canvasDocument.pages;
  expect(pages.map(p => p.elements.flatMap(e => e.textRuns?.map(r => r.text) ?? []).join("")))
    .toEqual(["leadAB", "CD Endnext"]);
  expect(pages.map(p => p.elements.filter(e => e.type === "image").length)).toEqual([0, 1]);
  expect(pages[1].elements.at(-1)!.bounds.y).toBe(30 + 2 * 24 + 8);
});

it("inherits signed run spacing through defaults, paragraph and character styles including explicit zero", async () => {
  const tracked = (twips: number) => '<w:spacing w:val="' + twips + '"/>';
  const style = (type: string, name: string, props: string) =>
    '<w:style w:type="' + type + '" w:styleId="' + name + '">' + props + '</w:style>';
  const styles = '<w:docDefaults><w:rPrDefault><w:rPr>' + tracked(9) + '</w:rPr></w:rPrDefault></w:docDefaults>' +
    style("paragraph", "Wide", '<w:pPr><w:spacing w:after="80"/></w:pPr><w:rPr>' + tracked(30) + '</w:rPr>') +
    style("paragraph", "Child", '<w:basedOn w:val="Wide"/>') +
    style("character", "Tight", '<w:rPr>' + tracked(-15) + '</w:rPr>') +
    style("character", "Reset", '<w:basedOn w:val="Tight"/><w:rPr>' + tracked(0) + '</w:rPr>');
  const run = (name: string, props = "") => '<w:r><w:rPr>' + props + '</w:rPr><w:t>' + name + '</w:t></w:r>';
  const tight = '<w:rStyle w:val="Tight"/>';
  const body = paragraph("Default") + '<w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr>' +
    run("P") + run("C", tight) + run("R", '<w:rStyle w:val="Reset"/>') +
    run("D", tight + tracked(0)) + run("S", tight + tracked(17)) + '</w:p>';
  const { pages } = await convert(body, styles);
  expect(pages[0].elements.flatMap(e => e.textRuns!.map(r => r.letterSpacingPt))).toEqual([.45, 1.5, -.75, 0, 0, .85]);
});

it.each(["body", "cell"])("wraps inherited spacing like direct formatting in a %s", async place => {
  const track = '<w:spacing w:val="60"/>';
  const styles = '<w:style w:type="paragraph" w:styleId="Tracked"><w:rPr>' + track + '</w:rPr></w:style>';
  const layout = async (direct: boolean) => {
    const p = '<w:p><w:pPr>' + (direct ? "" : '<w:pStyle w:val="Tracked"/>') +
      '<w:spacing w:line="400" w:lineRule="exact"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="24"/>' +
      (direct ? track : "") + '</w:rPr><w:t>' + "i".repeat(70) + '</w:t></w:r></w:p>';
    const content = place === "body" ? p : '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid>' +
      '<w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
    const { pages } = await convert(content + paragraph("End"), styles);
    const [first, next] = pages[0].elements;
    const runs = first.tableData?.cells[0][0].textRuns ?? first.textRuns;
    return [first.bounds.height, next.bounds.y, runs?.[0].letterSpacingPt];
  };
  const direct = await layout(true);
  expect(direct[0]).toBeGreaterThanOrEqual(40);
  expect(await layout(false)).toEqual(direct);
});

it.each(["body", "cell"])("measures right, center and decimal fields across runs in the %s", async where => {
  const props = '<w:tabs><w:tab w:val="right" w:pos="1440"/><w:tab w:val="center" w:pos="2880"/>' +
    '<w:tab w:val="decimal" w:pos="4320"/></w:tabs><w:ind w:left="240" w:firstLine="120"/>';
  const font = '<w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>';
  const p = paragraph("AB" + tabToken + "C</w:t></w:r><w:r>" + font +
    "<w:t>D" + tabToken + "EF" + tabToken + "123.45</w:t><w:br/><w:t>G" + tabToken + "HI", 0, 0, props)
    .replace("<w:r>", "<w:r>" + font);
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const result = await convert(body);
  const widths = (xml: string) => Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  // The 6pt Courier characters anchor the end of CD, the middle of EF and the point after 123.
  expect(widths(result.xml)).toEqual([3000, 6600, 4800, 4200]);
  const kinds = (xml: string) => Array.from(xml.matchAll(/<hp:tab\b[^>]*\btype="(\d+)"/g), m => Number(m[1]));
  expect(kinds(result.xml)).toEqual([2, 3, 4, 2]);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  expect(word).toContain(props.split("<w:ind")[0]);
  expect(word.match(/<w:tab\/>/g)).toHaveLength(4);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const xml = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(widths(xml)).toEqual(widths(result.xml));
  expect(kinds(xml)).toEqual(kinds(result.xml));
});

it("keeps skipped non-left stops and realigns decimal fields after a Word edit", async () => {
  const props = '<w:tabs><w:tab w:val="right" w:pos="240"/><w:tab w:val="decimal" w:pos="1600"/></w:tabs>';
  const p = paragraph("ABCD" + tabToken + "0123", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  const result = await convert(p);
  expect(result.xml).toContain('<hp:tab width="3200"');
  const zip = await new DocxCanvasRenderer().buildZip(result.canvasDocument);
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain(props);
  zip.file("word/document.xml", xml.replace("0123", "1.23"));
  const via = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section).toContain('<hp:tab width="5000"');
});

it.each(["body", "cell"])("retains Word tab leaders and the measured gaps in a %s", async where => {
  const line = paragraph("가나다라마바사아" + tabToken + "끝</w:t><w:br/><w:t>가" + tabToken + "끝", 0, 0,
    leftStops.replaceAll('w:val="left"', 'w:leader="dot" w:val="left"'))
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="20"/></w:rPr>');
  const styles = ["hyphen", "underscore", "heavy", "middleDot"];
  const extra = styles.map(leader => paragraph("가" + tabToken + "나다", 0, 0,
    '<w:tabs><w:tab w:val="right" w:pos="1440" w:leader="' + leader + '"/></w:tabs>')
    .replace("<w:r>", '<w:r><w:rPr>' + tabFont + '<w:sz w:val="20"/></w:rPr>')).join("");
  const body = where === "body" ? line + extra :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + line + extra + '</w:tc></w:tr></w:tbl>';
  const result = await convert(body);
  const widths = (xml: string) => Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  expect(widths(result.xml)).toEqual([6400, 6200, 4200, 4200, 4200, 4200]);
  const fills = (xml: string) => Array.from(xml.matchAll(/<hp:tab\b[^>]*\bleader="(\d+)"/g), m => Number(m[1]));
  expect(fills(result.xml)).toEqual([3, 3, 2, 1, 1, 3]);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  expect(Array.from(word.matchAll(/w:leader="([^"]+)"/g), m => m[1])).toEqual(["dot", "dot", ...styles]);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const xml = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(widths(xml)).toEqual(widths(result.xml));
  expect(fills(xml)).toEqual(fills(result.xml));
});

it("stops the leader at the end of its own field and leaves a default stop plain", async () => {
  const p = paragraph("A" + tabToken + "B" + tabToken + "C" + tabToken + "D", 0, 0,
    '<w:tabs><w:tab w:val="left" w:pos="720" w:leader="dot"/>' +
    '<w:tab w:val="right" w:pos="1440" w:leader="hyphen"/></w:tabs>')
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  const { xml } = await convert(p);
  const tabs = Array.from(xml.matchAll(/<hp:tab width="(\d+)" leader="(\d+)" type="(\d+)"/g),
    ([, width, fill, kind]) => [Number(width), Number(fill), Number(kind)]);
  expect(tabs).toEqual([[3000, 3, 1], [2400, 2, 2], [3600, 0, 1]]);
});

it.each(["body", "cell"])("reads the Word decimal symbol before measuring grouped amounts in a %s", async where => {
  const props = '<w:tabs><w:tab w:val="decimal" w:pos="2520"/></w:tabs>';
  const font = '<w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>';
  const p = paragraph("AA" + tabToken + "1.234</w:t></w:r><w:r>" + font +
    "<w:t>,50</w:t><w:br/><w:t>AA" + tabToken + "1.234", 0, 0, props)
    .replace("<w:r>", "<w:r>" + font);
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const result = await convert(body, "", "", '<w:decimalSymbol w:val="&#44;"/>');
  const widths = (xml: string) => Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  // With a comma decimal separator, the period belongs to the integer in both rows.
  expect(widths(result.xml)).toEqual([8400, 8400]);
  const zip = await new DocxCanvasRenderer().buildZip(result.canvasDocument);
  expect(await zip.file("word/settings.xml")!.async("string")).toContain('<w:decimalSymbol w:val=","/>');
  const via = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const xml = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(widths(xml)).toEqual(widths(result.xml));
});

it("reads a numeric Arabic decimal separator and ignores invalid or commented settings", async () => {
  const p = paragraph("A" + tabToken + "10٫25", 0, 0, '<w:tabs><w:tab w:val="decimal" w:pos="1440"/></w:tabs>')
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  for (const symbol of ["&#x66B;", " ", "xx"]) {
    const result = await convert(p, "", "", '<!--<w:decimalSymbol w:val=","/>--><w:decimalSymbol w:val="' + symbol + '"/>');
    const valid = symbol === "&#x66B;";
    expect(result.canvasDocument.wordDecimalSymbol).toBe(valid ? "٫" : undefined);
    expect(result.xml).toContain('<hp:tab width="' + (valid ? 5400 : 3600) + '"');
  }
});

it.each(["body", "cell"])("retains an aligned tab in a justified %s paragraph", async where => {
  const props = '<w:tabs><w:tab w:val="right" w:pos="1440" w:leader="dot"/></w:tabs><w:jc w:val="both"/>';
  const p = paragraph("AB" + tabToken + "CD", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { xml, canvasDocument } = await convert(body);
  // The 72pt stop must leave room for two 12pt fields.
  expect(xml).toContain('<hp:tab width="4800" leader="3" type="2"/>');
  const zip = await new DocxCanvasRenderer().buildZip(canvasDocument);
  const word = await zip.file("word/document.xml")!.async("string");
  expect(word).toContain('<w:jc w:val="both"');
  expect(word).toContain("<w:tab/>");
});

it.each(["center", "right"])("keeps the ruler origin and editable tabs in %s paragraphs", async align => {
  const props = '<w:tabs><w:tab w:val="right" w:pos="1440" w:leader="dot"/></w:tabs>' +
    '<w:ind w:left="240" w:firstLine="120"/><w:jc w:val="' + align + '"/>';
  const p = paragraph("AB" + tabToken + "CD", 0, 0, props)
    .replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>');
  const cell = '<w:tbl><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const { xml, canvasDocument } = await convert(p + cell);
  const writer = new DocxCanvasRenderer();
  const bytes = await writer.renderToBuffer(canvasDocument);
  const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
  expect(word.match(/<w:tab\/>/g)).toHaveLength(2);
  expect(word.match(/<w:tab w:val="right" w:pos="1440" w:leader="dot"\/>/g)).toHaveLength(2);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  const box = via.canvasDocument.pages[0].elements[0];
  expect([box.paragraphAlign, box.bounds.x, box.bounds.width]).toEqual([align, 30, 360]);
  const reloaded = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  // 72pt ruler less 12pt indent, 6pt first-line offset and two 12pt fields.
  for (const section of [xml, reloaded]) {
    expect(section.match(/<hp:tab width="3000" leader="3" type="2"\/>/g)).toHaveLength(2);
  }
});

it.each([["left", 30], ["center", 27.5], ["right", 25]] as const)(
  "keeps the original Calibri fallback width for an unedited %s heading", async (align, x) => {
    // 203.27pt in Gill Sans fits only after Word adds its 5pt allowance.
    const title = "COMPANY TRAINING INFORMATION";
    const body = paragraph("Please review the training schedule before the event.") +
      paragraph(title, 0, 0, '<w:contextualSpacing/><w:jc w:val="' + align + '"/>');
    const section = '<w:sectPr><w:pgSz w:w="5200" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr>';
    const source = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>")
      .file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri"/>' +
        '<w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>');
    const pipeline = new CanvasPipeline();
    const writer = new DocxCanvasRenderer();
    const check = async (bytes: Buffer, substituted = false) => {
      const result = await pipeline.convertDocxToHwpx(bytes);
      const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
      const header = await pkg.file("Contents/header.xml")!.async("string");
      expect(header.includes('substFont face="Gill Sans"')).toBe(substituted);
      return result.canvasDocument;
    };
    const start = await check(await source.generateAsync({ type: "nodebuffer" }));
    const bytes = await writer.renderToBuffer(start);
    let doc = await check(bytes);
    for (let i = 0; i < 2; i++) {
      const box = doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text === title))!;
      expect([box.bounds.x, box.bounds.width]).toEqual([x, 205]);
      doc = await check(await writer.renderToBuffer(doc));
    }
    const pkg = await JSZip.loadAsync(bytes);
    const xml = await pkg.file("word/document.xml")!.async("string");
    for (const edited of [
      xml.replace(/;width:205\.000pt/g, ";width:206pt"),
      xml.replace(/<v:rect /g, '<v:rect o:spid="_x0000_s1028" '),
      xml.replace(title, "TRAINING"),
      // An 8pt allowance cannot be generated for a 197pt paragraph.
      xml.replace("_cw20000_20500", "_cw19700_20500"),
    ]) {
      expect(edited).not.toEqual(xml);
      const changed = await check(await pkg.file("word/document.xml", edited).generateAsync({ type: "nodebuffer" }), true);
      await check(await writer.renderToBuffer(changed), true);
    }
    const renamed = await check(bytes);
    renamed.pages[0].elements.find(e => e.textRuns?.some(r => r.text === title))!.name = "Independent shape";
    const hwpx = await new HwpxCanvasRenderer().buildZip(renamed);
    expect(await hwpx.file("Contents/header.xml")!.async("string")).toContain('substFont face="Gill Sans"');
    await check(await writer.renderToBuffer(renamed), true);
    const resized = doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text === title))!;
    resized.bounds.width += 1;
    await check(await writer.renderToBuffer(doc), true);
  },
);

it("preserves pages occupied solely by blank lines across both exports", async () => {
  const blanks = paragraph("", 0, 0, "", 215).repeat(4);
  const { canvasDocument, pages, xml } = await convert(blanks + paragraph("Tail", 8));
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [], [30]]);
  expect(xml.match(/pageBreak="1"/g)).toHaveLength(2);
  expect(xml.match(/<hp:t>Tail<\/hp:t>/g)).toHaveLength(1);
  const bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const again = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(again.canvasDocument.pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [], [30]]);
});

it("honors pageBreakBefore after a blank line without doubling a break at the top", async () => {
  const breakBefore = "<w:pageBreakBefore/>";
  const body = paragraph("", 0, 0, breakBefore) + paragraph("", 0, 0, breakBefore) + paragraph("Tail", 0, 0, breakBefore);
  const { pages } = await convert(body);
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [], [30]]);
});

it("moves a kept heading and its body together after leading blank paragraphs", async () => {
  const { pages } = await convert(paragraph("", 0, 0, "", 400) +
    paragraph("Caption", 0, 3, "<w:keepNext/>") + paragraph("Tail"));
  expect(pages.map(p => p.elements.map(e => [e.textRuns![0].text, e.bounds.y]))).toEqual([
    [], [["Caption", 30], ["Tail", 51]],
  ]);
});

it("starts a table on the next page when blank lines fill the body", async () => {
  const table = "<w:tbl><w:tr><w:tc>" + paragraph("cell") + "</w:tc></w:tr></w:tbl>";
  const { pages } = await convert(paragraph("", 0, 0, "", 215).repeat(2) + table);
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [30]]);
  expect(pages[1].elements[0].tableData).toBeDefined();
});

it("allows an exact fit after blank lines and ignores the trailing empty paragraph", async () => {
  const { pages } = await convert(paragraph("", 0, 0, "", 412) + paragraph("Tail") + paragraph(""));
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[442]]);
});

it("keeps the space and gaps between a heading and its next paragraph across a page break", async () => {
  const keep = "<w:keepNext/>";
  const body = paragraph("Prior", 0, 0, "", 380) + paragraph("Caption", 0, 4, keep) +
    paragraph("", 2, 6, keep) + paragraph("Tail", 3);
  const { pages } = await convert(body);
  expect(pages.map(p => p.elements.map(e => [e.textRuns![0].text, e.bounds.y]))).toEqual([
    [["Prior", 30]], [["Caption", 30], ["Tail", 76]],
  ]);
});

it("moves a kept empty line with a following table even when neither page has earlier elements", async () => {
  const table = "<w:tbl><w:tr><w:tc>" + paragraph("cell") + "</w:tc></w:tr></w:tbl>";
  const { pages } = await convert(paragraph("", 0, 0, "", 410) + paragraph("", 0, 4, "<w:keepNext/>") + table);
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [52]]);
});

it("does not move an initial kept line onto a fresh page solely to drop its own leading gap", async () => {
  const { pages } = await convert(paragraph("", 404, 0, "<w:keepNext/>") + paragraph("Tail"));
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[], [30]]);
  const control = await convert(paragraph("Spacer", 404, 0, "<w:keepNext/>") + paragraph("Tail"));
  expect(control.pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[434], [30]]);
});

it("does not treat a kept blank inside a leading group as a preceding paragraph", async () => {
  const keep = "<w:keepNext/>";
  const { pages } = await convert(paragraph("Caption", 8, 0, keep, 394) + paragraph("", 0, 0, keep) + paragraph("Tail"));
  expect(pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[38], [30]]);
});
