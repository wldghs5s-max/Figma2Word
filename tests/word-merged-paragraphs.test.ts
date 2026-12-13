import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const run = (text: string, props = "") => `<w:r><w:rPr>${props}</w:rPr><w:t>${text}</w:t></w:r>`;
const paragraph = (runs = "", props = "", linePt = 20) =>
  `<w:p><w:pPr>${props}<w:spacing w:lineRule="exact" w:line="${linePt * 20}"/></w:pPr>${runs}</w:p>`;

// Word fits 16 rows of 20pt content plus 6pt horizontal rules in 430pt.
// Leave one ordinary row after the merge to detect a misplaced continuation.
async function splitCell(content: string, {
  start = 15, span = 4, header = false, margins = (_row: number): string => "",
} = {}) {
  const borders = ["top", "insideH", "bottom"].map(side => `<w:${side} w:val="double" w:sz="16"/>`).join("");
  const rows = Array.from({ length: start + span + 1 }, (_, i) => {
    const rowProps = header && i === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
    const continued = i > start && i < start + span;
    const merge = i === start ? '<w:vMerge w:val="restart"/>' : continued ? "<w:vMerge/>" : "";
    const left = i === start ? content : continued ? "<w:p/>" : paragraph(run("Label " + i));
    return `<w:tr>${rowProps}<w:tc><w:tcPr>${merge}${margins(i)}<w:vAlign w:val="center"/></w:tcPr>${left}</w:tc>` +
      `<w:tc>${paragraph(run("Value " + i))}</w:tc></w:tr>`;
  });
  const pkg = new JSZip().file("word/document.xml",
    `<w:document><w:body><w:tbl><w:tblPr><w:tblBorders>${borders}</w:tblBorders></w:tblPr>` +
    '<w:tblGrid><w:gridCol w:w="3600"/><w:gridCol w:w="3600"/></w:tblGrid>' + rows.join("") +
    '</w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" ' +
    'w:left="600" w:right="600"/></w:sectPr></w:body></w:document>');
  pkg.file("word/numbering.xml", '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0">' +
    '<w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:suff w:val="space"/>' +
    '</w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>');
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  return [direct, via];
}

it("splits a merged cell at a paragraph boundary without moving the adjoining rows or losing runs", async () => {
  const content = paragraph(run("First")) + paragraph(run("Second") + run("!", "<w:b/>"), '<w:jc w:val="right"/>') +
    paragraph(run("Third"));
  for (const result of await splitCell(content)) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([16, 4]);
    expect(tables.flatMap(t => t.cells.map(row => row.at(-1)!.textRuns[0].text)))
      .toEqual(Array.from({ length: 20 }, (_, i) => "Value " + i));
    const first = tables[0].cells[15][0];
    const rest = tables[1].cells[0][0];
    expect(first.textRuns.map(r => r.text).join("")).toBe("First");
    expect(rest).toMatchObject({ rowSpan: 3, heightPt: 78 });
    expect(rest.paragraphs?.map(p => p.map(r => r.text).join(""))).toEqual(["Second!", "Third"]);
    expect(rest.paragraphs?.[0].at(-1)?.fontWeight).toBe(700);
    expect(rest.paragraphLayouts?.map(p => p.align)).toEqual(["right", "left"]);
    const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const cells = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    const text = (cell: string) => [...cell.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
    expect(text(cells[30])).toBe("First");
    expect(text(cells[32])).toBe("Second!Third");
    expect(cells.map(text).join("").match(/First|Second|Third/g)).toEqual(["First", "Second", "Third"]);
  }
});

it("retains an empty paragraph and continues list numbering once in the merged continuation", async () => {
  const list = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';
  const content = paragraph(run("North"), list) + paragraph() + paragraph(run("South"), list);
  for (const result of await splitCell(content)) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([16, 4]);
    expect(tables[0].cells[15][0].textRuns.map(r => r.text).join("")).toBe("1. North");
    const rest = tables[1].cells[0][0];
    expect(rest.paragraphs?.map(p => p.map(r => r.text).join(""))).toEqual(["", "2. South"]);
    expect(rest.paragraphLayouts?.map(p => p.lineHeightPt)).toEqual([20, 20]);
    const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)![32];
    expect(cell.match(/<hp:t\/>/g)).toHaveLength(1);
    const styles = [...cell.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)];
    expect(styles).toHaveLength(2);
    const style = header.match(/<hh:paraPr\b[\s\S]*?<\/hh:paraPr>/g)!.find(s => s.includes(' id="' + styles[1][1] + '"'));
    // The new page starts with an empty line. Only South's own leading applies.
    expect(Number(style!.match(/<hc:prev value="(\d+)"/)![1])).toBe(Math.round(rest.paragraphLayouts![1].singleLineOffsetPt! * 200));
  }
});

// The merged rows provide 52pt, of which the two outer half-rules use 6pt.
it.each([[23, 2], [24, 1]])("fits %ipt paragraphs against the visible rules of a merged cell", async (linePt, fit) => {
  const labels = ["First", "Second", "Third", "Fourth"];
  const content = labels.map(label => paragraph(run(label), "", linePt)).join("");
  for (const result of await splitCell(content, { start: 14, span: 6 })) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([16, 5]);
    const first = tables[0].cells[14][0];
    const rest = tables[1].cells[0][0];
    expect(first).toMatchObject({ rowSpan: 2, heightPt: 52, verticalAlign: "center" });
    expect(first.textRuns.map(r => r.text).join("")).toBe(labels.slice(0, fit).join("\n"));
    expect(rest).toMatchObject({ rowSpan: 4, heightPt: 104, verticalAlign: "top" });
    expect(rest.paragraphs?.map(p => p[0].text)).toEqual(labels.slice(fit));
  }
});

it("keeps the original alignment when the first paragraph only fits on the next page", async () => {
  const heights = [24, 18, 20];
  const content = heights.map(h => paragraph(run("Line " + h), "", h)).join("");
  for (const result of await splitCell(content)) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([16, 4]);
    expect(tables[0].cells[15][0]).toMatchObject({ col: 0, heightPt: 26, textRuns: [] });
    const rest = tables[1].cells[0][0];
    expect(rest).toMatchObject({ rowSpan: 3, verticalAlign: "center" });
    expect(rest.paragraphs?.map(p => p[0].text)).toEqual(["Line 24", "Line 18", "Line 20"]);
    expect(rest.paragraphLayouts?.map(p => p.lineHeightPt)).toEqual(heights);
  }
});

it("uses the first and last visible rows' own padding for each part of a merge", async () => {
  const margins = (r: number) => {
    if (r === 14) return '<w:tcMar><w:top w:w="80"/><w:bottom w:w="80"/></w:tcMar>';
    if (r === 16) return '<w:tcMar><w:top w:w="160"/></w:tcMar>';
    return "";
  };
  const content = ["One", "Two", "Three", "Four"].map(s => paragraph(run(s))).join("");
  for (const result of await splitCell(content, { start: 14, span: 6, margins })) {
    const [a, b] = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(a.rowHeightsPt?.slice(14)).toEqual([34, 26]);
    expect(b.rowHeightsPt).toEqual([34, 26, 26, 26, 26]);
    expect(a.cells[14][0]).toMatchObject({ heightPt: 60, innerPaddingPt: { top: 7, bottom: 3 } });
    expect(a.cells[14][1].innerPaddingPt).toMatchObject({ top: 7, bottom: 7 });
    expect(b.cells[0][0]).toMatchObject({ heightPt: 112, innerPaddingPt: { top: 11, bottom: 3 } });
    expect(a.cells[14][0].paragraphs?.map(p => p[0].text)).toEqual(["One", "Two"]);
    expect(b.cells[0][0].paragraphs?.map(p => p[0].text)).toEqual(["Three", "Four"]);
  }
});

it("continues a single merge across three pages below each repeated header", async () => {
  const labels = Array.from({ length: 24 }, (_, i) => "Part " + i);
  const content = labels.map(label => paragraph(run(label))).join("");
  for (const result of await splitCell(content, { start: 14, span: 22, header: true })) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([16, 16, 7]);
    for (const table of tables) {
      expect(table.cells[0].map(c => c.textRuns[0].text)).toEqual(["Label 0", "Value 0"]);
    }
    const fragments = tables.map((t, i) => t.cells[i === 0 ? 14 : 1][0]);
    expect(fragments.map(c => c.rowSpan)).toEqual([2, 15, 5]);
    expect(fragments.map(c => c.paragraphs?.length)).toEqual([2, 19, 3]);
    expect(fragments.flatMap(c => c.paragraphs!.map(p => p[0].text))).toEqual(labels);
    expect(tables.flatMap(t => t.cells.slice(1).map(row => row.at(-1)!.textRuns[0].text)))
      .toEqual(Array.from({ length: 36 }, (_, i) => "Value " + (i + 1)));
    const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:tbl\b[^>]*repeatHeader="1"/g)).toHaveLength(3);
    expect(xml.match(/Part \d+/g)).toEqual(labels);
  }
});

async function mergedTablePaths(rows: string, columns: number, height = 200, props = "") {
  const grid = '<w:gridCol w:w="' + 7200 / columns + '"/>';
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body><w:tbl>" + props + "<w:tblGrid>" +
    grid.repeat(columns) + '</w:tblGrid>' + rows + '</w:tbl>' +
    '<w:sectPr><w:pgSz w:w="8400" w:h="' + (height + 60) * 20 + '"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>');
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  return Promise.all([direct, via].map(async ({ canvasDocument, hwpxBuffer }) => {
    const frames = canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData));
    const tables = frames.map(e => e.tableData!);
    const xml = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(new Set(frames.map(e => e.id)).size).toBe(frames.length);
    return { frames, tables, xml };
  }));
}

// The body fits ten 20 pt rows. Merged labels and neighboring tall cells
// can reach their page boundaries at different offsets within the same row.
async function mergedPages({ size = 26, count = 24, tall = -1, lead = 0, noSplit = false, outer = false } = {}) {
  const items = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + (i + 1));
  const lines = (values: string[]) => paragraph(run(values.join("</w:t><w:br/><w:t>")), '<w:widowControl w:val="0"/>');
  const row = (a: string, b: string, props = "") =>
    '<w:tr>' + (noSplit ? "<w:trPr><w:cantSplit/></w:trPr>" : "") + '<w:tc><w:tcPr>' + props +
    '<w:vAlign w:val="center"/></w:tcPr>' + a + '</w:tc><w:tc>' + b + '</w:tc></w:tr>';
  const left = items("Label", count);
  const long = items("Value", 24);
  const rows = row(paragraph(run("Start")), paragraph(run("Intro"))).repeat(lead) +
    Array.from({ length: size }, (_, i) => row(
      i ? "<w:p/>" : (outer ? paragraph(run("Prefix")) : "") + lines(left) + (outer ? paragraph(run("Suffix")) : ""),
      i === tall ? lines(long) : paragraph(run("Side" + (i + 1))),
      i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>'
    )).join("") + row(paragraph(run("Last")), paragraph(run("End")));
  const paths = await mergedTablePaths(rows, 2);
  for (const { frames, xml } of paths) {
    expect(xml.match(/Label\d+/g)).toEqual(left);
    expect(xml.match(/Value\d+/g) ?? []).toEqual(tall >= 0 ? long : []);
    expect(xml.match(/Side\d+/g)).toEqual(items("Side", size).filter((_, i) => i !== tall));
    expect(xml.match(/Last/g)).toHaveLength(1);
    if (outer) expect(xml.match(/Prefix|Suffix/g)).toEqual(["Prefix", "Suffix"]);
    if (!noSplit) expect(frames.every(e => e.bounds.y + e.bounds.height <= 230.01)).toBe(true);
  }
  return paths;
}

it("flows one long paragraph across a vertical merge and resumes it at the top", async () => {
  for (const { tables } of await mergedPages()) {
    expect(tables.map(t => t.rowCount)).toEqual([10, 10, 7]);
    const labels = tables.map(t => t.cells[0][0]);
    expect(labels.map(c => c.rowSpan)).toEqual([10, 10, 6]);
    expect(labels.map(c => c.verticalAlign)).toEqual(["center", "top", "top"]);
    expect(labels.map(c => c.textRuns.map(r => r.text).join("").split("\n").length)).toEqual([10, 10, 4]);
  }
});

it("retains the paragraphs around a long merged paragraph without repeating either", async () => {
  for (const { tables } of await mergedPages({ outer: true })) {
    expect(tables.map(t => t.rowCount)).toEqual([10, 10, 7]);
    expect(tables.map(t => t.cells[0][0].paragraphLayouts!.length)).toEqual([2, 1, 2]);
  }
});

it.each([0, 1, 3])("can split a tall neighboring cell at merge row %i", async tall => {
  for (const { tables } of await mergedPages({ size: 4, count: 1, tall })) {
    expect(tables.every(t => t.cells[0][0].col === 0)).toBe(true);
    expect(tables.flatMap(t => t.cells.flat().filter(c => c.col === 0 && c.textRuns.length))).toHaveLength(2);
  }
});

it.each([0, 11])("tracks the neighboring row separately from a long merged label at %i", async tall => {
  for (const { tables } of await mergedPages({ tall })) expect(tables.length).toBeGreaterThanOrEqual(5);
});

it("continues an oversized label beyond the original height of a short merge", async () => {
  for (const { tables } of await mergedPages({ size: 3 })) {
    expect(tables.length).toBeGreaterThanOrEqual(3);
    expect(tables.at(-1)!.cells.at(-1)![0].textRuns[0].text).toBe("Last");
  }
});

it("keeps a two-line merged label together if it can fit intact on a fresh page", async () => {
  for (const { tables } of await mergedPages({ size: 3, count: 2, lead: 9 })) {
    expect(tables.map(t => t.rowCount)).toEqual([9, 4]);
  }
});

it("respects cantSplit on a tall neighbor inside a merge", async () => {
  for (const { frames } of await mergedPages({ size: 4, count: 1, tall: 1, noSplit: true })) {
    expect(frames.some(e => e.bounds.height === 480)).toBe(true);
  }
});

it("continues only the unfinished label when a second merge ends on the same row", async () => {
  const label = Array.from({ length: 24 }, (_, i) => "Line" + (i + 1)).join("</w:t><w:br/><w:t>");
  const merged = (text?: string) => '<w:tc><w:tcPr>' + (text ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>") +
    '</w:tcPr>' + (text ? paragraph(run(text)) : "<w:p/>") + '</w:tc>';
  const cell = (text: string) => "<w:tc>" + paragraph(run(text)) + "</w:tc>";
  const rows = [
    merged(label) + cell("Intro") + cell("Side1"),
    merged() + merged("Once</w:t><w:br/><w:t>Only") + cell("Side2"),
    merged() + merged() + cell("Side3"),
  ].map(cells => "<w:tr>" + cells + "</w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 3)) {
    expect(xml.match(/Intro|Once|Only|Side\d/g)).toEqual(["Intro", "Side1", "Once", "Only", "Side2", "Side3"]);
    expect(tables.map(t => t.rowCount)).toEqual([3, 1, 1]);
    expect(tables.map(t => t.cells[0].map(c => c.col))).toEqual(Array(3).fill([0, 1, 2]));
  }
});

it("keeps the repeated heading beside a long merge even when another label starts lower", async () => {
  const cell = (text: string, merge = "") => "<w:tc><w:tcPr>" + merge + "</w:tcPr>" +
    (text ? paragraph(run(text), '<w:widowControl w:val="0"/>') : "<w:p/>") + "</w:tc>";
  const merged = (count: number) => cell(Array(count).fill("Line").join("</w:t><w:br/><w:t>"),
    '<w:vMerge w:val="restart"/>');
  const rest = cell("", "<w:vMerge/>");
  const header = "<w:tr><w:trPr><w:tblHeader/></w:trPr>" + cell("Heading") + cell("Left") + cell("Right") + "</w:tr>";
  const rows = [merged(19) + cell("First") + cell("A"), rest + merged(9) + merged(6), rest.repeat(3)]
    .map(cells => "<w:tr>" + cells + "</w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(header + rows, 3, 150)) {
    expect(tables.every(t => t.rowCount > 1 && t.cells[0][0].textRuns[0].text === "Heading")).toBe(true);
    expect(xml.match(/Line(?=<\/hp:t>)/g)).toHaveLength(34);
  }
});

it.each([false, true])("splits a tall row across a header merge and repeats only complete heading rows (prefix %s)", async prefix => {
  const cell = (s: string, merge = "") => "<w:tc><w:tcPr>" + merge + "</w:tcPr>" +
    (s ? paragraph(run(s), '<w:widowControl w:val="0"/>') : "<w:p/>") + "</w:tc>";
  const head = (a: string, b: string) => "<w:tr><w:trPr><w:tblHeader/></w:trPr>" + a + b + "</w:tr>";
  const labels = Array.from({ length: 12 }, (_, i) => "Entry" + i);
  const field = '<w:fldSimple w:instr="PAGE">' + run("88") + '</w:fldSimple>';
  const rows = (prefix ? head("<w:tc>" + paragraph(field) + "</w:tc>", cell("Column")) : "") +
    head(cell("Label", '<w:vMerge w:val="restart"/>'), cell("Title")) +
    "<w:tr>" + cell("", "<w:vMerge/>") + cell(labels.join("</w:t><w:br/><w:t>")) + "</w:tr>";
  for (const { tables, frames, xml } of await mergedTablePaths(rows, 2, 120)) {
    expect(frames.every(e => e.bounds.height <= 120)).toBe(true);
    expect(frames.map(e => e.bounds.height)).toEqual(prefix ? [120, 120, 80] : [120, 120, 20]);
    expect(xml.match(/Entry\d+/g)).toEqual(labels);
    expect(xml.match(/(?:Label|Title)(?=<\/hp:t>)/g)).toEqual(["Label", "Title"]);
    expect(tables.map(t => t.headerRowCount)).toEqual(prefix ? [2, 1, 1] : [1, 0, 0]);
    expect(tables.slice(1).every(t => !t.cells.at(-1)![0].textRuns.length)).toBe(true);
    if (prefix) expect(tables.map(t => t.cells[0][0].textRuns[0].text)).toEqual(["1", "2", "3"]);
  }
});

it("continues a long label merged down from the heading without duplicating its neighbors", async () => {
  const items = Array.from({ length: 15 }, (_, i) => "Key" + i);
  const label = paragraph(run(items.join("</w:t><w:br/><w:t>")), '<w:widowControl w:val="0"/>');
  const rows = '<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' +
    label + "</w:tc><w:tc>" + paragraph(run("Title")) + "</w:tc></w:tr>" +
    "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>" + paragraph(run("Value")) + "</w:tc></w:tr>";
  for (const { frames, xml } of await mergedTablePaths(rows, 2, 120)) {
    expect(frames.map(e => e.bounds.height)).toEqual([120, 120, 60]);
    expect(xml.match(/Key\d+/g)).toEqual(items);
    expect(xml.match(/(?:Title|Value)(?=<\/hp:t>)/g)).toEqual(["Title", "Value"]);
  }
});

it("keeps the empty column of a heading merge when a later merged label continues", async () => {
  const first = '<w:tcPr><w:vMerge w:val="restart"/></w:tcPr>';
  const empty = '<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>';
  const cell = (text: string) => "<w:tc>" + paragraph(run(text)) + "</w:tc>";
  const items = Array.from({ length: 15 }, (_, i) => "Code" + i);
  const rows = "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>" + first + paragraph(run("Group")) +
    "</w:tc>" + cell("Heading") + cell("Right") + "</w:tr>" +
    "<w:tr>" + empty + "<w:tc>" + first + items.map(s => paragraph(run(s))).join("") + "</w:tc>" + cell("One") + "</w:tr>" +
    "<w:tr>" + empty + empty + cell("Two") + "</w:tr>";
  for (const { tables, xml } of await mergedTablePaths(rows, 3, 120)) {
    expect(tables.map(t => t.cells[0].map(c => c.col))).toEqual([[0, 1, 2], [0, 1, 2], [0, 1, 2]]);
    const codes = tables.flatMap(t => t.cells.flat().filter(c => c.col === 1).flatMap(c => c.textRuns.map(r => r.text)));
    expect(codes.join("").match(/Code\d+/g)).toEqual(items);
    expect(xml.match(/Code\d+/g)).toEqual(items);
  }
});

it("keeps the heading flag on visible parts of a tall heading without replaying its merged label", async () => {
  const items = Array.from({ length: 13 }, (_, i) => "Head" + i);
  const heading = paragraph(run(items.join("</w:t><w:br/><w:t>")), '<w:widowControl w:val="0"/>');
  const rows = '<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' +
    paragraph(run("Label")) + "</w:tc><w:tc>" + heading + "</w:tc></w:tr>" +
    "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>" + paragraph(run("Body")) + "</w:tc></w:tr>";
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 120)) {
    expect(tables.map(t => t.headerRowCount)).toEqual([1, 1, 1]);
    expect(xml.match(/Head\d+/g)).toEqual(items);
    expect(xml.match(/(?:Label|Body)(?=<\/hp:t>)/g)).toEqual(["Label", "Body"]);
  }
});

it.each([
  { first: 3, group: 2, count: 7, expected: [3, 4] },
  { first: 3, group: 3, count: 7, expected: [3, 4] },
  { first: 2, group: 3, count: 6, expected: [2, 4] },
  { first: 3, group: 2, count: 8, expected: [4, 4] },
  { first: 2, group: 2, count: 7, expected: [4, 3] },
])("fits $group kept paragraphs at $first in a merge with $count labels", async ({ first, group, count, expected }) => {
  const labels = Array.from({ length: count }, (_, i) => "Label" + i);
  const content = labels.map((s, i) => paragraph(run(s), i >= first && i < first + group - 1 ? "<w:keepNext/>" : "")).join("");
  const neighbors = Array.from({ length: 8 }, (_, i) => "Right" + i);
  const rows = neighbors.map((s, i) =>
    '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run(s)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 80)) {
    expect(tables.map(t => t.rowHeightsPt)).toEqual([[20, 20, 20, 20], [20, 20, 20, 20]]);
    const cells = tables.map(t => t.cells[0][0]);
    expect(cells.map(c => c.rowSpan)).toEqual([4, 4]);
    expect(cells.map(c => c.paragraphLayouts?.length)).toEqual(expected);
    expect(xml.match(/Label\d/g)).toEqual(labels);
    expect(xml.match(/Right\d/g)).toEqual(neighbors);
  }
});

it.each([
  { rows: 12, at: 3, count: 11, delta: 0, expected: [3, 4, 4] },
  { rows: 12, at: 3, count: 11, delta: 1, expected: [4, 4, 3] },
  { rows: 12, at: 3, count: 12, delta: 0, expected: [4, 4, 4] },
  { rows: 16, at: 7, count: 15, delta: -1, expected: [4, 3, 4, 4] },
  { rows: 14, at: 3, count: 13, delta: 0, expected: [3, 4, 4, 2] },
])("checks every later fragment before keeping a merged group at $at of $count ($delta twip)", async ({
  rows, at, count, delta, expected,
}) => {
  const labels = Array.from({ length: count }, (_, i) => "L" + i);
  const content = labels.map((s, i) =>
    paragraph(run(s), i === at || i === at + 1 ? "<w:keepNext/>" : "", i === count - 1 ? 20 + delta / 20 : 20)).join("");
  const heading = '<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>' + paragraph(run("Head")) + '</w:tc><w:tc>' +
    paragraph('<w:fldSimple w:instr="PAGE">' + run("8") + '</w:fldSimple>') + '</w:tc></w:tr>';
  const neighbors = Array.from({ length: rows }, (_, i) => "R" + i);
  const body = neighbors.map((s, i) =>
    '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run(s)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(heading + body, 2, 100)) {
    expect(tables.map(t => t.cells[0][1].textRuns[0].text)).toEqual(expected.map((_, i) => String(i + 1)));
    expect(tables.map(t => t.cells[1][0].rowSpan)).toEqual(expected.map((_, i) => Math.min(4, rows - i * 4)));
    expect(tables.map(t => t.cells[1][0].paragraphLayouts?.length)).toEqual(expected);
    expect(xml.match(/L\d+/g)).toEqual(labels);
    expect(xml.match(/R\d+/g)).toEqual(neighbors);
  }
});

it.each([
  { count: 4, size: 2, page: 60, expected: [3, 1] },
  { count: 72, size: 3, page: 697.9, expected: [34, 34, 4] },
  { count: 12, size: 3, page: 80, expected: [4, 4, 4] },
  { count: 8, size: 2, page: 80, expected: [4, 4] },
])("keeps all $count lines inside their fixed merged cells at $page pt", async ({ count, size, page, expected }) => {
  const items = Array.from({ length: count }, (_, i) => "Code" + i);
  const groups = Array.from({ length: count / size }, (_, i) => items.slice(i * size, (i + 1) * size));
  const content = groups.map(group => paragraph(run(group.join("</w:t><w:br/><w:t>")),
    '<w:widowControl w:val="0"/>')).join("");
  const neighbors = items.map((_, i) => "Item" + i);
  const rows = neighbors.map((s, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run(s)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, page)) {
    expect(tables.map(t => t.rowCount)).toEqual(expected);
    expect(xml.match(/Code\d+/g)).toEqual(items);
    expect(xml.match(/Item\d+/g)).toEqual(neighbors);
    for (const table of tables) {
      const cell = table.cells[0][0];
      const lines = cell.textRuns.map(r => r.text).join("").split("\n");
      expect(lines.length * 20).toBe(cell.heightPt);
      expect(cell.paragraphLayouts?.every(p => p.lineHeightPt === 20)).toBe(true);
    }
  }
});

it.each([
  { count: 3, props: '<w:widowControl w:val="0"/><w:keepLines/>', expected: [2, 4] },
  { count: 3, props: "<w:widowControl/>", expected: [2, 4] },
  { count: 4, props: '<w:widowControl w:val="0"/>', expected: [2, 6] },
  { count: 2, props: '<w:widowControl w:val="0"/>', expected: [2, 2] },
])("leaves the original merged cut intact for $count paragraphs with $props", async ({ count, props, expected }) => {
  const items = Array.from({ length: count * 2 }, (_, i) => "Line" + i);
  const content = Array.from({ length: count }, (_, i) =>
    paragraph(run(items.slice(i * 2, i * 2 + 2).join("</w:t><w:br/><w:t>")), props)).join("");
  const rows = Array.from({ length: 6 }, (_, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 60)) {
    expect(xml.match(/Line\d+/g)).toEqual(items);
    expect(tables.map(t => t.cells[0][0].textRuns.map(r => r.text).join("").split("\n").length)).toEqual(expected);
  }
});

it.each([
  { rows: 11, spare: 1, group: [2, 2, 2, 4], room: 100, rule: "<w:keepLines/>", expected: [5, 2, 4] },
  { rows: 17, spare: 2, group: [2, 3, 5, 5], room: 160, rule: "<w:keepLines/>", expected: [7, 5, 5] },
  { rows: 69, spare: 1, group: [16, 17, 17, 18], room: 697.9, rule: "<w:keepLines/>", expected: [34, 17, 18] },
  { rows: 7, spare: 1, group: 3, room: 100, rule: "<w:keepLines/>", expected: [4, 3] },
  { rows: 8, spare: 2, group: 3, room: 100, rule: "<w:keepLines/>", expected: [5, 3] },
  { rows: 17, spare: 1, group: 4, room: 220, rule: "<w:keepLines/>", expected: [9, 8] },
  { rows: 65, spare: 1, group: 4, room: 697.9, rule: "<w:keepLines/>", expected: [33, 32] },
  { rows: 72, group: 3, room: 697.9, rule: "<w:keepLines/>", expected: [33, 33, 6] },
  { rows: 6, group: 3, room: 100, rule: "<w:widowControl/>", expected: [3, 3] },
  { rows: 6, group: 3, room: 100, rule: '<w:widowControl w:val="0"/>', expected: [5, 1] },
  { rows: 72, group: 3, room: 697.9, rule: "<w:widowControl/>", expected: [33, 33, 6] },
  { rows: 16, group: 2, room: 140, rule: "<w:keepLines/>", expected: [6, 6, 4] },
  { rows: 20, group: 4, room: 180, rule: "<w:keepLines/>", expected: [8, 8, 4] },
  { rows: 72, group: 3, room: 697.9, rule: '<w:widowControl w:val="0"/>', expected: [34, 34, 4] },
])("aligns $rows fixed rows to $group-line paragraphs with $rule", async ({
  rows, group, room, rule, expected, spare = 0,
}) => {
  const labels = Array.from({ length: rows - spare }, (_, i) => "Label" + i);
  const groups = Array.isArray(group) ? group : Array.from({ length: labels.length / group }, () => group);
  let start = 0;
  const content = groups.map(size => {
    const lines = labels.slice(start, start + size);
    start += size;
    return paragraph(run(lines.join("</w:t><w:br/><w:t>")), rule);
  }).join("");
  expect(start).toBe(labels.length);
  const sides = Array.from({ length: rows }, (_, i) => "Right" + i);
  const body = sides.map((s, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run(s)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(body, 2, room)) {
    expect(tables.map(t => t.rowCount)).toEqual(expected);
    expect(xml.match(/Label\d+/g)).toEqual(labels);
    expect(xml.match(/Right\d+/g)).toEqual(sides);
    let first = 0;
    for (const [page, t] of tables.entries()) {
      const cell = t.cells[0][0];
      expect(cell.rowSpan ?? 1).toBe(t.rowCount);
      expect(cell.heightPt).toBe(t.rowCount * 20);
      const last = first + t.rowCount - (page ? 0 : spare);
      expect(cell.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(first, last));
      first = last;
    }
  }
});

it.each([
  { middle: 4, expected: [6, 9] },
  { middle: 7, expected: [10, 5] },
  { middle: 15, expected: [9, 6] },
])("checks the paragraph cuts of both merged columns around a $middle-line label", async ({ middle, expected }) => {
  const labels = (prefix: string, groups: number[], rule = "<w:keepLines/>") => {
    let index = 0;
    return groups.map(n => paragraph(run(Array.from({ length: n }, () => prefix + index++)
      .join("</w:t><w:br/><w:t>")), rule)).join("");
  };
  const merged = (start: boolean, content: string) => "<w:tc><w:tcPr>" +
    (start ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>") + "</w:tcPr>" +
    (start ? content : "<w:p/>") + "</w:tc>";
  const left = labels("Left", [3, 3, 3, 3, 3]);
  const right = middle === 15 ? labels("Right", [15], "<w:widowControl/>") :
    labels("Right", middle === 4 ? [3, 3, 4, 2, 3] : [3, 7, 2, 3]);
  const rows = Array.from({ length: 15 }, (_, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr>' +
    merged(!i, left) + merged(!i, right) + "</w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2)) {
    expect(tables.map(t => t.rowCount)).toEqual(expected);
    for (const key of ["Left", "Right"]) {
      expect(xml.match(new RegExp(key + "\\d+", "g"))).toEqual(Array.from({ length: 15 }, (_, i) => key + i));
    }
    if (middle !== 7) for (const table of tables) {
      for (const cell of table.cells[0]) expect(cell.textRuns.map(r => r.text).join("").split("\n")).toHaveLength(table.rowCount);
    }
  }
});

it.each([
  { capacity: 5, total: 13, rule: "<w:widowControl/>", expected: [3, 5, 5] },
  { capacity: 34, total: 100, rule: "<w:widowControl/>", expected: [32, 34, 34] },
  { capacity: 5, total: 13, rule: '<w:widowControl w:val="0"/>', expected: [5, 5, 3] },
  { capacity: 5, total: 14, rule: "<w:widowControl/>", expected: [5, 5, 4] },
])("keeps a short label whole before a long one in $total rows with $rule", async ({
  capacity, total, rule, expected,
}) => {
  const labels = Array.from({ length: total }, (_, i) => "Item" + i);
  const cuts = [0, capacity - 2, capacity + 1, total];
  const content = cuts.slice(1).map((end, i) =>
    paragraph(run(labels.slice(cuts[i], end).join("</w:t><w:br/><w:t>")), rule)).join("");
  const rows = labels.map((_, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, capacity * 20)) {
    expect(tables.map(t => t.rowCount)).toEqual(expected);
    expect(xml.match(/Item\d+/g)).toEqual(labels);
    expect(xml.match(/Side\d+/g)).toEqual(labels.map((_, i) => "Side" + i));
    let index = 0;
    for (const t of tables) {
      const cell = t.cells[0][0];
      expect(cell.heightPt).toBe(t.rowCount * 20);
      expect(cell.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(index, index + t.rowCount));
      index += t.rowCount;
    }
  }
});

type LinkedLabel = { sizes: number[]; links?: number[]; canSplit?: boolean };

async function checkLinkedRows(capacity: number, counts: number[], labels: LinkedLabel[], lengths: number[][]) {
  const total = counts.reduce((a, b) => a + b, 0);
  const text = (col: number, i: number) => (col ? "B" : "A") + i;
  const content = labels.map(({ sizes, links, canSplit }, col) => {
    let n = 0;
    return sizes.map((size, i) => {
      const lines = Array.from({ length: size }, () => text(col, n++));
      const props = (links?.includes(i) ? "<w:keepNext/>" : "") +
        (canSplit ? '<w:widowControl w:val="0"/>' : "<w:keepLines/>");
      return paragraph(run(lines.join("</w:t><w:br/><w:t>")), props);
    }).join("");
  });
  const rows = Array.from({ length: total }, (_, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr>' +
    content.map(label => "<w:tc><w:tcPr>" + (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') +
      "</w:tcPr>" + (i ? "<w:p/>" : label) + "</w:tc>").join("") +
    "<w:tc>" + paragraph(run("Row" + i)) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, labels.length + 1, capacity * 20)) {
    expect(tables.map(t => t.rowCount)).toEqual(counts);
    expect(xml.match(/Row\d+/g)).toEqual(Array.from({ length: total }, (_, i) => "Row" + i));
    labels.forEach(({ sizes }, col) => {
      const expected = Array.from({ length: sizes.reduce((a, b) => a + b, 0) }, (_, i) => text(col, i));
      expect(xml.match(col ? /B\d+/g : /A\d+/g)).toEqual(expected);
      let first = 0;
      tables.forEach((t, page) => {
        const cell = t.cells[0][col];
        const end = first + lengths[col][page];
        expect(cell.rowSpan ?? 1).toBe(counts[page]);
        expect(cell.heightPt).toBe(counts[page] * 20);
        expect(cell.textRuns.map(r => r.text).join("").split("\n")).toEqual(expected.slice(first, end));
        first = end;
      });
      expect(first).toBe(expected.length);
    });
  }
}

it.each([
  { sizes: [1, 2, 3], links: [0], counts: [4, 3], lines: [3, 3] },
  { sizes: [3, 2, 2], links: [1], counts: [3, 4], lines: [3, 4] },
  { sizes: [3, 2, 2], links: [], counts: [5, 2], lines: [5, 2] },
  { sizes: [3, 2, 2], links: [0, 1], counts: [5, 2], lines: [5, 2] },
  { sizes: [3, 1, 4, 1, 4], links: [1, 3], counts: [3, 5, 5], lines: [3, 5, 5] },
])("respects links $links within fixed labels $sizes", async ({ sizes, links, counts, lines }) => {
  await checkLinkedRows(5, counts, [{ sizes, links }], [lines]);
});

it("keeps a linked group intact when line-level recovery would split its first paragraph", async () => {
  await checkLinkedRows(5, [4, 4], [{ sizes: [4, 3, 1], links: [1], canSplit: true }], [[4, 4]]);
});

it.each([
  { right: 14, links: [8, 9], counts: [9, 6], lines: [8, 6] },
  { right: 15, links: [8, 9], counts: [6, 9], lines: [6, 9] },
  { right: 15, links: Array.from({ length: 10 }, (_, i) => i), counts: [9, 6], lines: [9, 6] },
])("checks the available space for $right linked labels alongside another merge ($counts)", async ({
  right, links, counts, lines,
}) => {
  await checkLinkedRows(10, counts, [
    { sizes: [3, 3, 3, 3, 3] }, { sizes: Array.from({ length: right }, () => 1), links },
  ], [counts, lines]);
});

it("accounts for space spent deferring a linked group before choosing the next shared cut", async () => {
  await checkLinkedRows(5, [4, 3, 5], [
    { sizes: [4, 3, 2, 3] }, { sizes: Array.from({ length: 11 }, () => 1), links: [3, 7] },
  ], [[4, 3, 5], [3, 3, 5]]);
});

it("retains the row cuts for an unprotected link that fits without clipping", async () => {
  await checkLinkedRows(5, [5, 2], [{ sizes: [3, 2, 2], links: [1], canSplit: true }], [[5, 2]]);
});

it.each([
  { pages: 2, marked: "all", linked: false, counts: [4, 4] },
  { pages: 2, marked: "all", linked: true, counts: [4, 4] },
  { pages: 2, marked: "5", linked: false, counts: [4, 4] },
  { pages: 2, marked: "4", linked: true, counts: [5, 3] },
  { pages: 3, marked: "all", linked: true, counts: [4, 4, 4] },
  { pages: 3, marked: "9", linked: false, counts: [5, 3, 4] },
  { pages: 3, marked: "5,9", linked: false, counts: [4, 4, 4] },
  { pages: 4, marked: "all", linked: false, counts: [4, 4, 4, 4] },
])("reserves the visible merge margins on $pages sheets ($marked, linked $linked)", async ({
  pages, marked, linked, counts,
}) => {
  const labels = Array.from({ length: pages * 3 }, (_, i) => "Label" + i);
  const block = (lines: string[], keepNext = false) => paragraph(run(lines.join("</w:t><w:br/><w:t>")),
    (keepNext ? "<w:keepNext/>" : "") + "<w:keepLines/>");
  const content = Array.from({ length: pages }, (_, i) => {
    const lines = labels.slice(i * 3, i * 3 + 3);
    return linked && i ? block(lines.slice(0, 1), true) + block(lines.slice(1)) : block(lines);
  }).join("");
  const top = (i: number) => marked === "all" || marked.split(",").includes(String(i)) ? 5 : 0;
  const bottom = marked === "all" ? 5 : 0;
  const neighbors = Array.from({ length: pages * 4 }, (_, i) => "Row" + i);
  const rows = neighbors.map((id, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="' + (20 - bottom) * 20 + '" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') +
    '<w:tcMar><w:top w:type="dxa" w:w="' + top(i) * 20 + '"/><w:bottom w:type="dxa" w:w="' + bottom * 20 +
    '"/></w:tcMar></w:tcPr>' + (i ? "<w:p/>" : content) +
    "</w:tc><w:tc>" + paragraph(run(id), "", 10) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 100)) {
    expect(tables.map(t => t.rowCount)).toEqual(counts);
    expect(xml.match(/Label\d+/g)).toEqual(labels);
    expect(xml.match(/Row\d+/g)).toEqual(neighbors);
    let first = 0;
    for (const [i, t] of tables.entries()) {
      const cell = t.cells[0][0];
      expect(cell.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(i * 3, i * 3 + 3));
      expect(cell.heightPt - top(first) - bottom).toBeGreaterThanOrEqual(60);
      first += t.rowCount;
    }
  }
});

it.each([
  { neighbor: [5, 4], counts: [5, 4], lines: [5, 4] },
  { neighbor: [3, 6], counts: [6, 3], lines: [3, 6] },
  { neighbor: [2, 6, 1], counts: [6, 3], lines: [2, 7] },
])("only reuses a broken link if the same paragraphs stay separated beside $neighbor", async ({
  neighbor, counts, lines,
}) => {
  await checkLinkedRows(6, counts, [
    { sizes: [3, 1, 1, 4], links: [0, 2] }, { sizes: neighbor },
  ], [[5, 4], lines]);
});

it("recovers both fixed columns at an existing separation without breaking another link", async () => {
  await checkLinkedRows(5, [4, 4], [
    { sizes: [3, 1, 4], links: [1] }, { sizes: [4, 4] },
  ], [[4, 4], [4, 4]]);
});

it("does not introduce a new broken link in another merged column just to fit its neighbor", async () => {
  await checkLinkedRows(6, [6, 3], [
    { sizes: [3, 1, 1, 4], links: [0, 2] }, { sizes: [5, 1, 3], links: [0] },
  ], [[5, 4], [6, 3]]);
});

const leadingRowCases = [
  { prefix: 1, group: [1, 4], capacity: 5, header: false, keep: true, expected: [4, 5] },
  { prefix: 1, group: [1, 4], capacity: 5, header: true, keep: true, expected: [4, 5] },
  { prefix: 2, group: [2, 2, 3], capacity: 7, header: true, keep: true, expected: [5, 7] },
  { prefix: 3, group: [2, 5], capacity: 8, header: false, keep: true, expected: [6, 7] },
  { prefix: 1, group: [1, 4], capacity: 5, header: false, keep: false, expected: [5, 4] },
  { prefix: 1, group: [1, 5], capacity: 5, header: true, keep: true, expected: [5, 5] },
].flatMap(test => ["exact", "atLeast", "auto"].map(rule => ({ ...test, rule })));

it.each(leadingRowCases)("fits $group after $prefix $rule rows (header $header, keep $keep)", async ({
  prefix, group, capacity, header, keep, expected, rule,
}) => {
  const heading = header ? 1 : 0;
  let n = 0;
  const content = [3, ...group].map((size, i) =>
    paragraph(run(Array.from({ length: size }, () => "Item" + n++).join("</w:t><w:br/><w:t>")),
      (keep && i > 0 && i < group.length ? "<w:keepNext/>" : "") + "<w:keepLines/>")).join("");
  const labels = Array.from({ length: n }, (_, i) => "Item" + i);
  const rows = Array.from({ length: n + prefix + heading }, (_, index) => {
    const i = index - heading;
    const props = i < prefix ? "" : i === prefix ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>";
    const left = i < prefix ? paragraph(run(i < 0 ? "Head" : "Lead" + i)) : i === prefix ? content : "<w:p/>";
    const heightRule = i >= 0 && i < prefix ? rule : "exact";
    const height = heightRule === "auto" ? "" : '<w:trHeight w:val="400" w:hRule="' + heightRule + '"/>';
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") +
      height + "</w:trPr><w:tc><w:tcPr>" + props + "</w:tcPr>" + left +
      "</w:tc><w:tc>" + paragraph(run(i < 0 ? "Side" : "Row" + i)) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, (capacity + heading) * 20)) {
    expect(tables.map(t => t.rowCount - heading)).toEqual(expected);
    expect(xml.match(/Item\d+/g)).toEqual(labels);
    expect(xml.match(/Row\d+/g)).toEqual(Array.from({ length: prefix + n }, (_, i) => "Row" + i));
    expect(xml.match(/Lead\d+/g)).toEqual(Array.from({ length: prefix }, (_, i) => "Lead" + i));
    expect(tables[0].rowHeightsPt?.slice(heading, heading + prefix)).toEqual(Array(prefix).fill(20));
    const last = tables[1].cells[heading][0];
    expect(last.rowSpan).toBe(expected[1]);
    expect(last.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(-expected[1]));
  }
});

it.each([
  { row: 1, rule: "atLeast", tall: false, keep: true, first: 4 },
  { row: 2, rule: "auto", tall: false, keep: true, first: 4 },
  { row: 8, rule: "atLeast", tall: false, keep: true, first: 4 },
  { row: 1, rule: "auto", tall: true, keep: true, first: 4 },
  { row: 2, rule: "atLeast", tall: true, keep: true, first: 4 },
  { row: 9, rule: "auto", tall: true, keep: true, first: 5 },
  { row: 2, rule: "atLeast", tall: true, keep: false, first: 5 },
  { row: 9, rule: "auto", tall: true, keep: false, first: 6 },
])("respects a measured $rule row inside a merge (row $row, tall $tall, keep $keep)", async ({
  row, rule, tall, keep, first,
}) => {
  // The leading row belongs only to the first page. The adjacent column
  // sets the height of one row in the merge, including any extra line.
  const count = tall ? 10 : 9;
  const gap = tall ? 4 : 3;
  const mid = "</w:t><w:br/><w:t>";
  const text = Array.from({ length: 2 * gap + 2 }, (_, i) => "Label" + i);
  const block = (lines: string[], link = false) =>
    paragraph(run(lines.join(mid)), "<w:keepLines/>" + (link ? "<w:keepNext/>" : ""));
  const label = block(text.slice(0, gap)) + block([text[gap]], keep) + block(text.slice(gap + 1));
  const side = Array.from({ length: count }, (_, i) => "Side" + i);
  const rows = side.map((name, i) => {
    const height = i === row ? rule : "exact";
    const merge = i === 0 ? "" : i === 1 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>";
    const left = i === 0 ? paragraph(run("Lead")) : i === 1 ? label : "<w:p/>";
    const right = paragraph(run(name + (i === row && tall ? mid + "Extra" : "")));
    return '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="' + height + '"/></w:trPr>' +
      "<w:tc><w:tcPr>" + merge + "</w:tcPr>" + left + "</w:tc><w:tc>" + right + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, tall ? 120 : 100)) {
    expect(tables.map(t => t.rowCount)).toEqual([first, count - first]);
    expect(tables.flatMap(t => t.rowHeightsPt)).toEqual(side.map((_, i) => i === row && tall ? 40 : 20));
    expect(xml.match(/Side\d+/g)).toEqual(side);
    expect(xml.match(/Label\d+/g)).toEqual(text);
    expect(xml.match(/Extra/g) ?? []).toHaveLength(tall ? 1 : 0);
    expect(tables[1].cells[0][0].textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(text.slice(keep ? gap : gap + 1));
  }
});

it.each(["exact", "atLeast"])("preserves a non-repeating merged heading after moving a $rule row", async rule => {
  const fixed = '<w:trHeight w:val="400" w:hRule="exact"/>';
  const banner = "<w:tr><w:trPr><w:tblHeader/>" + fixed + "</w:trPr><w:tc>" +
    paragraph(run("Caption")) + "</w:tc><w:tc>" + paragraph(run("Code")) + "</w:tc></w:tr>";
  const lines = Array.from({ length: 9 }, (_, i) => "Value" + i);
  const block = (labels: string[], link = "") => paragraph(run(labels.join("</w:t><w:br/><w:t>")),
    link + "<w:keepLines/>");
  const content = block(lines.slice(0, 4)) + block([lines[4]], "<w:keepNext/>") + block(lines.slice(5));
  const rows = lines.map((_, i) =>
    "<w:tr><w:trPr>" + (i ? "" : "<w:tblHeader/>") + (i === 1 ? fixed.replace("exact", rule) : fixed) +
    "</w:trPr><w:tc><w:tcPr>" + (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') +
    "</w:tcPr>" + (i ? "<w:p/>" : content) + "</w:tc><w:tc>" + paragraph(run("Entry" + i)) +
    "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(banner + rows, 2, 120)) {
    expect(tables.map(t => t.rowCount)).toEqual([5, 6]);
    expect(tables.map(t => t.headerRowCount)).toEqual([2, 1]);
    expect(xml.match(/Caption/g)).toHaveLength(2);
    expect(xml.match(/Value\d+/g)).toEqual(lines);
    expect(xml.match(/Entry\d+/g)).toEqual(lines.map((_, i) => "Entry" + i));
  }
});

it.each([
  { stroke: 0, header: 0, side: false, keep: true },
  { stroke: 0.5, header: 0, side: false, keep: true },
  { stroke: 1, header: 1, side: false, keep: true },
  { stroke: 2, header: 0, side: false, keep: true },
  { stroke: 3, header: 1, side: false, keep: true },
  { stroke: 2, header: 0, side: true, keep: true },
  { stroke: 2, header: 1, side: false, keep: false },
])("counts $stroke pt horizontal rules inside a merge (header $header, side $side, keep $keep)", async ({
  stroke, header, side, keep,
}) => {
  const pitch = 20 + stroke / 2;
  const rule = (key: string) => '<w:' + key + ' w:val="single" w:sz="' + stroke * 8 + '"/>';
  const borders = rule("top") + rule("bottom");
  const props = stroke && !side ? "<w:tblPr><w:tblBorders>" + borders + rule("insideH") +
    "</w:tblBorders></w:tblPr>" : "";
  const right = side ? "<w:tcPr><w:tcBorders>" + borders + "</w:tcBorders></w:tcPr>" : "";
  const labels = Array.from({ length: 8 }, (_, i) => "Label" + i);
  const block = (lines: string[], link = false) => paragraph(run(lines.join("</w:t><w:br/><w:t>")),
    "<w:keepLines/>" + (link ? "<w:keepNext/>" : ""));
  const content = block(labels.slice(0, 3)) + block([labels[3]], keep) + block(labels.slice(4));
  const rows = Array.from({ length: 9 + header }, (_, n) => {
    const i = n - header;
    const merge = i < 1 ? "" : i === 1 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>";
    const left = i < 1 ? paragraph(run(i < 0 ? "Title" : "Lead")) : i === 1 ? content : "<w:p/>";
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") +
      '<w:trHeight w:val="' + pitch * 20 + '" w:hRule="exact"/></w:trPr>' +
      "<w:tc><w:tcPr>" + merge + "</w:tcPr>" + left + "</w:tc><w:tc>" + right +
      paragraph(run(i < 0 ? "Code" : "Row" + i)) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, (5 + header) * pitch + stroke, props)) {
    expect(tables.map(t => t.rowCount - header)).toEqual(keep ? [4, 5] : [5, 4]);
    expect(tables.flatMap(t => t.rowHeightsPt)).toEqual(Array(9 + 2 * header).fill(pitch));
    expect(xml.match(/Label\d+/g)).toEqual(labels);
    expect(xml.match(/Row\d+/g)).toEqual(Array.from({ length: 9 }, (_, i) => "Row" + i));
    const last = tables[1].cells[header][0];
    expect(last.heightPt).toBe((keep ? 5 : 4) * pitch);
    expect(last.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(keep ? 3 : 4));
  }
});

it("charges both the border and cell padding again after each cut of a four-page merge", async () => {
  const labels = Array.from({ length: 12 }, (_, i) => "Cell" + i);
  const borders = ["top", "bottom", "insideH"].map(k => '<w:' + k + ' w:val="single" w:sz="16"/>').join("");
  const props = "<w:tblPr><w:tblBorders>" + borders + "</w:tblBorders><w:tblCellMar>" +
    '<w:top w:type="dxa" w:w="120"/><w:bottom w:type="dxa" w:w="120"/></w:tblCellMar></w:tblPr>';
  const text = Array.from({ length: 4 }, (_, i) => paragraph(
    run(labels.slice(3 * i, 3 * i + 3).join("</w:t><w:br/><w:t>")), "<w:keepLines/>", 26)).join("");
  const rows = Array.from({ length: 16 }, (_, i) =>
    '<w:tr><w:trPr><w:trHeight w:val="360" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    (i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>') + "</w:tcPr>" + (i ? "<w:p/>" : text) +
    "</w:tc><w:tc>" + paragraph(run("N" + i), "", 10) + "</w:tc></w:tr>").join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 122, props)) {
    expect(tables.map(t => t.rowCount)).toEqual([4, 4, 4, 4]);
    expect(tables.map(t => t.cells[0][0].heightPt)).toEqual([96, 96, 96, 96]);
    expect(xml.match(/Cell\d+/g)).toEqual(labels);
    expect(xml.match(/N\d+/g)).toEqual(Array.from({ length: 16 }, (_, i) => "N" + i));
  }
});

it.each([
  { tail: 29, first: 30, linked: true },
  { tail: 30, first: 30, linked: true },
  { tail: 31, first: 34, linked: false },
])("fits linked text by actual cell height when the final paragraph has $tail lines", async ({
  tail, first, linked,
}) => {
  // A sheet holds 34 physical rows, but their 712pt interior fits 35 lines.
  const edges = ["top", "bottom", "insideH"].map(k => '<w:' + k + ' w:val="single" w:sz="16"/>').join("");
  const props = "<w:tblPr><w:tblBorders>" + edges + "</w:tblBorders></w:tblPr>";
  const labels: string[] = [];
  const content = [9, 8, 9, 5, tail].map((n, i) => {
    const lines = Array.from({ length: n }, (_, j) => "X" + (labels.length + j));
    labels.push(...lines);
    return paragraph(run(lines.join("</w:t><w:br/><w:t>")), "<w:keepLines/>" + (i === 3 ? "<w:keepNext/>" : ""));
  }).join("");
  const count = 3 + labels.length;
  const rows = Array.from({ length: count }, (_, r) => {
    const merge = r < 3 ? "" : r === 3 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>";
    const left = r < 3 ? paragraph(run("Top" + r)) : r === 3 ? content : "<w:p/>";
    return '<w:tr><w:trPr><w:trHeight w:val="420" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
      merge + "</w:tcPr>" + left + "</w:tc><w:tc>" + paragraph(run("Line" + r)) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, xml } of await mergedTablePaths(rows, 2, 716, props)) {
    expect(tables.map(t => t.rowCount)).toEqual([first, count - first]);
    expect(xml.match(/X\d+/g)).toEqual(labels);
    const last = tables[1].cells[0][0];
    expect(last.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels.slice(linked ? 26 : 31));
    expect(last.heightPt - 2).toBeGreaterThanOrEqual(20 * (linked ? 5 + tail : tail));
  }
});

function linkedCell(
  name: string, row: number, start: number, lengths: number[], linePt = 20, border = "", links = 1
) {
  const span = lengths.reduce((a, b) => a + b, 0);
  if (row < start || row >= start + span) return "<w:tc>" + paragraph(run(name + row), "", linePt) + "</w:tc>";
  if (row > start) return "<w:tc><w:tcPr><w:vMerge/>" + border + "</w:tcPr><w:p/></w:tc>";
  let i = start;
  const blocks = lengths.map((length, index) => {
    const values = Array.from({ length }, () => name + i++);
    const linksNext = index >= lengths.length - 1 - links && index < lengths.length - 1;
    return paragraph(run(values.join("</w:t><w:br/><w:t>")),
      "<w:keepLines/>" + (linksNext ? "<w:keepNext/>" : ""), linePt);
  });
  return '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' + blocks.join("") + "</w:tc>";
}

// The two merges overlap by one row. Moving the first cut from row 5 to
// row 4 gives the middle sheet a choice of one or two rows of the second
// merge. Both cuts preserve the links, but the longer one needs its frame.
it.each([
  { header: 0, inside: 2, outer: 2, room: 129, middle: 5 },
  { header: 0, inside: 2, outer: 2, room: 130, middle: 5 },
  { header: 0, inside: 2, outer: 2, room: 133.95, middle: 5 },
  { header: 0, inside: 2, outer: 2, room: 134, middle: 6 },
  { header: 0, inside: 0.5, outer: 0.5, room: 131.5, middle: 5 },
  { header: 1, inside: 2, outer: 2, room: 150, middle: 5 },
  { header: 2, inside: 2, outer: 2, room: 170, middle: 5 },
  { header: 1, inside: 1, outer: 4, room: 157.95, middle: 5 },
  { header: 1, inside: 1, outer: 4, room: 158, middle: 6 },
])("fits overlapping merges with $header headings and $inside/$outer pt rules in $room pt", async ({
  header, inside, outer, room, middle,
}) => {
  const rules = ["top", "insideH", "bottom"].map(edge =>
    `<w:${edge} w:val="single" w:sz="${8 * (edge === "insideH" ? inside : outer)}"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const rows = Array.from({ length: 14 + header }, (_, n) => {
    const i = n - header;
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") +
      '<w:trHeight w:val="440" w:hRule="exact"/></w:trPr>' +
      linkedCell("Left", i, 1, [3, 1, 4]) + linkedCell("Mid", i, 8, [1, 1, 1, 3]) +
      "<w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, frames, xml } of await mergedTablePaths(rows, 3, room, props)) {
    expect(tables.map(t => t.rowCount - header)).toEqual([4, middle, 10 - middle]);
    expect(tables.map(t => t.headerRowCount)).toEqual([header, header, header]);
    for (const frame of frames) {
      expect(frame.bounds.y + frame.bounds.height + outer / 2).toBeLessThanOrEqual(30 + room + 0.001);
    }
    const text = tables.map(t => t.cells.flat().flatMap(c => c.textRuns.map(r => r.text)).join(""));
    for (const label of ["Left", "Mid", "Side"]) {
      const values = Array.from({ length: 14 }, (_, i) => label + i);
      const pattern = new RegExp(label + "\\d+", "g");
      expect(xml.match(pattern)).toEqual(values);
      expect(text.map(page => page.match(pattern))).toEqual([
        values.slice(0, 4), values.slice(4, 4 + middle), values.slice(4 + middle),
      ]);
    }
  }
});

// A 4 pt bottom override on a continuation makes the five-row cut cost
// 132 pt. At 131 pt both the six- and five-row candidates must be skipped.
it.each([
  { room: 131, counts: [4, 4, 5] },
  { room: 132, counts: [4, 5, 4] },
  { room: 134, counts: [4, 6, 3] },
])("checks the continuation's bottom rule at each shorter cut in $room pt", async ({ room, counts }) => {
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="16"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const bottom = '<w:tcBorders><w:bottom w:val="single" w:sz="32"/></w:tcBorders>';
  const rows = Array.from({ length: 13 }, (_, i) => {
    const height = i === 8 ? 40 : i === 9 ? 4 : 22;
    const pitch = i === 9 ? 2 : 20;
    return `<w:tr><w:trPr><w:trHeight w:val="${height * 20}" w:hRule="exact"/></w:trPr>` +
      linkedCell("Left", i, 1, [3, 1, 3], pitch) +
      linkedCell("Mid", i, 7, [1, 1, 1, 3], 16, i === 8 ? bottom : "") +
      "<w:tc>" + paragraph(run("Side" + i), "", pitch) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, frames, xml } of await mergedTablePaths(rows, 3, room, props)) {
    expect(tables.map(t => t.rowCount)).toEqual(counts);
    const below = counts[1] === 5 ? 2 : 1;
    expect(frames[1].bounds.y + frames[1].bounds.height + below).toBeLessThanOrEqual(30 + room);
    expect(xml.match(/Side\d+/g)).toEqual(Array.from({ length: 13 }, (_, i) => "Side" + i));
    expect(tables[1].cells[0][0].textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(["Left4", "Left5", "Left6", "Left7"]);
  }
});

function singleMidCell(row: number, start: number, labels: string[], pitch: number, other = 20) {
  if (row !== start) return linkedCell("Mid", row, start, [labels.length], other);
  return '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' +
    paragraph(run(labels.join("</w:t><w:br/><w:t>")), '<w:widowControl w:val="0"/>', pitch) + "</w:tc>";
}

// A whole paragraph in the second merge starts on a fresh sheet.
// The first merge needs some of those rows to keep its last pair together.
it.each([
  { start: 8, end: 9, header: 0, pitch: 21.05 },
  { start: 8, end: 9, header: 1, pitch: 21.05, neighbor: true },
  { start: 7, end: 10, header: 2, pitch: 21.65 },
  { start: 8, end: 9, header: 0, pitch: 21.70, spill: true },
  { start: 58, end: 59, header: 0, pitch: 21.9, lines: 31, left: 21.9 },
])("checks the linked pair ending at $end beside $pitch pt lines and $header headings", async ({
  start, end, header, pitch, lines = 6, left = 20, spill = false, neighbor = false,
}) => {
  const room = 22 * (lines + header) + 2;
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="16"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const labels = Array.from({ length: lines }, (_, i) => "Mid" + (start + i));
  const rows = Array.from({ length: start + lines + header }, (_, n) => {
    const i = n - header;
    const height = i === start + lines - 1 ? "" : '<w:trHeight w:val="440" w:hRule="exact"/>';
    const mid = singleMidCell(i, start, labels, pitch);
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") + height + "</w:trPr>" +
      linkedCell("Left", i, 1, [lines - 3, 1, end - lines + 1], i === 1 ? left : 20) + mid +
      (neighbor ? linkedCell("Next", i, end, [1, 3]) : "") +
      "<w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>";
  }).join("");
  const first = lines - 2;
  for (const { tables, frames, xml } of await mergedTablePaths(rows, neighbor ? 4 : 3, room, props)) {
    for (const frame of frames) {
      expect(frame.bounds.y + frame.bounds.height + 1).toBeLessThanOrEqual(30 + room + 0.001);
    }
    for (const name of ["Left", "Mid", "Side"]) {
      expect(xml.match(new RegExp(name + "\\d+", "g")))
        .toEqual(Array.from({ length: start + lines }, (_, i) => name + i));
    }
    if (spill) {
      // Six 21.70 pt lines exceed the 130 pt slot by 0.20 pt.
      expect(tables).toHaveLength(4);
      const tail = tables[3].cells[0].find(c => c.col === 1)!;
      expect(tail.textRuns.map(r => r.text).join("")).toBe(labels.at(-1));
      continue;
    }
    const last = neighbor ? end : first + lines;
    expect(tables.map(t => t.rowCount - header)).toEqual([first, last - first, start + lines - last]);
    if (neighbor) {
      const next = tables[2].cells[header].find(c => c.col === 2)!;
      expect(next.rowSpan).toBe(4);
      expect(next.textRuns.map(r => r.text).join("").split("\n")).toEqual(["Next9", "Next10", "Next11", "Next12"]);
    }
    expect(tables.map(t => t.headerRowCount)).toEqual([header, header, header]);
    const pair = tables[1].cells[header][0];
    expect(pair.textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(Array.from({ length: end - first }, (_, i) => "Left" + (first + i)));
    expect(pair.heightPt).toBeGreaterThanOrEqual(left * (end - first) + 2 - 0.001);
    const mid = tables[2].cells[header].find(c => c.col === 1)!;
    expect(mid.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels);
    expect(mid.heightPt).toBeGreaterThanOrEqual(pitch * lines + 2 - 0.001);
  }
});

// The original six-row group fits only without the headings. After
// moving one or two rows, the last sheet may have room for all three.
it.each([
  { start: 8, minimum: 1279, repeat: 3 },
  { start: 8, minimum: 1280, repeat: 3 },
  { start: 8, minimum: 1281, repeat: 0 },
  { start: 9, minimum: 840, repeat: 3 },
  { start: 9, minimum: 841, repeat: 0 },
])("rechecks headings after shortening a merge at $start with a $minimum twip minimum", async ({
  start, minimum, repeat,
}) => {
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="16"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const field = '<w:fldSimple w:instr="PAGE">' + run("95") + "</w:fldSimple>";
  const rows = Array.from({ length: start + 9 }, (_, n) => {
    const i = n - 3;
    const height = i === start + 5 ? `<w:trHeight w:val="${minimum}" w:hRule="atLeast"/>`
      : '<w:trHeight w:val="440" w:hRule="exact"/>';
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") + height + "</w:trPr>" +
      linkedCell("Left", i, 1, [3, 1, start - 4]) +
      linkedCell("Mid", i, start, [6], i === start ? 21.65 : 20) +
      "<w:tc>" + paragraph(i === -1 ? field : run("Side" + i)) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, frames, xml } of await mergedTablePaths(rows, 3, 200, props)) {
    expect(tables.map(t => t.rowCount - (t.headerRowCount ?? 0))).toEqual([4, 6, start - 4]);
    expect(tables.map(t => t.headerRowCount)).toEqual([3, 3, repeat]);
    for (const [i, table] of tables.entries()) {
      if (table.headerRowCount) expect(table.cells[2][2].textRuns[0].text).toBe(String(i + 1));
      expect(frames[i].bounds.y + frames[i].bounds.height + 1).toBeLessThanOrEqual(230.001);
    }
    for (const name of ["Left", "Mid", "Side"]) {
      expect(xml.match(new RegExp(name + "\\d+", "g")))
        .toEqual(Array.from({ length: start + 6 }, (_, i) => name + i));
    }
  }
});

// The deferred paragraph ends before the last row of its sheet. Only
// the last row inside the merge can grow. The rows after it stay fixed.
it.each([
  { rule: "atLeast", pitch: 18, repeat: 2 },
  { rule: "atLeast", pitch: 18.05, repeat: 0 },
  // Five fixed rows can hold 108 pt after subtracting the two half rules.
  { rule: "exact", pitch: 18, repeat: 2, move: 1 },
  // Moving the first boundary would separate a different pair in the next column.
  { rule: "exact", pitch: 18, repeat: 2, chain: true },
  { rule: "exact", pitch: 18.05, repeat: 2 },
  { rule: "exact", pitch: 20.5, repeat: 2, lines: 31, left: 21.9, move: 2 },
  { rule: "exact", pitch: 20.55, repeat: 2, lines: 31, left: 21.9, move: 1 },
  { rule: "exact", pitch: 21.25, repeat: 2, lines: 31, left: 21.9 },
  { rule: "atLeast", pitch: 18.3, repeat: 3, tail: 2, height: 10, header: 3 },
  { rule: "atLeast", pitch: 21.2, repeat: 2, lines: 31, left: 21.9 },
  { rule: "atLeast", pitch: 21.25, repeat: 0, lines: 31, left: 21.9 },
  // Too tall for the middle sheet below its headings, but the next
  // sheet can take the whole paragraph without repeating those headings.
  { rule: "atLeast", pitch: 21.7, repeat: 0 },
  { rule: "atLeast", pitch: 21.95, repeat: 0, lines: 31, left: 21.9 },
  { rule: "atLeast", pitch: 22.05, repeat: 0, header: 1, tail: 0 },
  { rule: "atLeast", pitch: 29, repeat: 0, nextPage: true },
  { rule: "atLeast", pitch: 29.05, repeat: 2, split: true },
])("reserves fixed rows after a merge ending with $rule and $pitch pt lines, chain $chain", async ({
  rule, pitch, repeat, lines = 6, tail = 1, height = 22, header = 2, left = 20, nextPage = false, split = false, move = 0,
  chain = false,
}) => {
  const room = 22 * (lines + header) + 2;
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="16"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const first = lines - 2;
  const start = first * 2;
  const end = start + lines;
  const labels = Array.from({ length: lines }, (_, i) => "Mid" + (start + i));
  const rows = Array.from({ length: end + tail + header }, (_, n) => {
    const i = n - header;
    const h = i < end ? 22 : height;
    const mode = i === end - 1 ? rule : "exact";
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") +
      `<w:trHeight w:val="${20 * h}" w:hRule="${mode}"/></w:trPr>` +
      linkedCell("Left", i, 1, [first - 1, 1, first], i === 1 ? left : h - 2) +
      singleMidCell(i, start, labels, pitch, h - 2) +
      (chain ? linkedCell("Chain", i, 1, Array(8).fill(1), 20, "", 7).replaceAll("<w:keepLines/>", "") : "") +
      "<w:tc>" + paragraph(run("Side" + i), "", h - 2) + "</w:tc></w:tr>";
  }).join("");
  for (const { tables, frames, xml } of await mergedTablePaths(rows, chain ? 4 : 3, room, props)) {
    for (const frame of frames) {
      expect(frame.bounds.y + frame.bounds.height + 1).toBeLessThanOrEqual(30 + room + 0.001);
    }
    for (const name of ["Left", "Mid", "Side"]) {
      expect(xml.match(new RegExp(name + "\\d+", "g")))
        .toEqual(Array.from({ length: end + tail }, (_, i) => name + i));
    }
    const body = tables.map(t => t.rowCount - (t.headerRowCount ?? 0));
    if (rule === "exact") {
      expect(tables.every(t => t.rowHeightsPt?.every(h => h === 22))).toBe(true);
      expect(tables.every(t => t.headerRowCount === header)).toBe(true);
      expect(body).toEqual(move ? [first, first + move, lines - move, tail] : [lines, start - lines, lines, tail]);
      if (chain) {
        expect(tables.map(t => t.cells.slice(header).flat().filter(c => c.col === 2)
          .map(c => c.textRuns.map(r => r.text).join("")).join(" ").match(/Chain[1-8]\b/g) ?? []))
          .toEqual([["Chain1", "Chain2", "Chain3", "Chain4", "Chain5"], ["Chain6", "Chain7"], ["Chain8"], []]);
      }
      if (move) {
        const mid = tables[2].cells[header].find(c => c.col === 1)!;
        expect(mid.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels);
        expect(mid.heightPt).toBeGreaterThanOrEqual(lines * pitch + 2);
        expect(tables[1].cells[header][0].textRuns.map(r => r.text).join("").split("\n"))
          .toEqual(Array.from({ length: first + 1 }, (_, i) => "Left" + (first + i)));
      }
      continue;
    }
    if (split) {
      // A further twip per line exceeds the entire third sheet.
      expect(body).toEqual([6, 2, 5, 2]);
      expect(tables.map(t => t.headerRowCount)).toEqual([2, 2, 2, 2]);
      expect(tables.slice(2).map(t => t.cells[header].find(c => c.col === 1)!
        .textRuns.map(r => r.text).join("").split("\n").length)).toEqual([3, 3]);
      continue;
    }
    expect(body).toEqual(nextPage ? [first, lines, first, tail] : [first, lines, first + tail]);
    expect(tables.map(t => t.headerRowCount)).toEqual(nextPage ? [header, header, repeat, header] : [header, header, repeat]);
    expect(tables[1].cells[header][0].textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(Array.from({ length: first + 1 }, (_, i) => "Left" + (first + i)));
    const middle = tables[2].cells[repeat].find(c => c.col === 1)!;
    expect(middle.rowSpan).toBe(first);
    expect(middle.textRuns.map(r => r.text).join("").split("\n")).toEqual(labels);
    expect(middle.heightPt).toBeCloseTo(lines * pitch + 2, 2);
    if (tail) expect(tables.at(-1)!.rowHeightsPt?.slice(-tail)).toEqual(Array(tail).fill(height));
  }
});

// The middle paragraph already spans sheets. Moving the fewest rows
// possible gives the left label room without adding another split.
it.each([
  { rule: "atLeast", pitch: 21.7, counts: [3, 3] },
  { rule: "atLeast", pitch: 23.65, counts: [3, 3], keep: true },
  { rule: "atLeast", pitch: 22.05, counts: [3, 3], tail: 2 },
  { rule: "atLeast", pitch: 29.05, counts: [2, 4], header: 2 },
  { rule: "atLeast", pitch: 41.65, counts: [2, 3, 1], header: 1 },
  { rule: "atLeast", pitch: 61.65, counts: [1, 2, 2, 1], header: 2 },
  { rule: "atLeast", pitch: 23.4, counts: [27, 4], header: 2, lines: 31, tail: 1 },
  { rule: "auto", pitch: 21.7, counts: [5, 1] },
  { rule: "auto", pitch: 41.65, counts: [3, 3], header: 1 },
  { rule: "auto", pitch: 61.65, counts: [2, 2, 2], header: 2, keep: true },
  { rule: "auto", pitch: 81.65, counts: [1, 1, 1, 1, 1, 1], header: 2 },
  { rule: "auto", pitch: 23.4, counts: [29, 2], header: 2, lines: 31 },
  // The smallest extension still fits both parts of this longer merge.
  { rule: "atLeast", pitch: 21.7, counts: [4, 4], span: 12 },
  // The available rows would require a third piece. Keep the original 4+3.
  { rule: "atLeast", pitch: 29, counts: [4, 3], span: 12, blocked: true },
])("preserves the existing $rule split across sheets at $pitch pt", async ({
  rule, pitch, counts, header = 0, keep = false, lines = 6, span = lines, tail = 0, blocked = false,
}) => {
  const first = lines - 2;
  const start = 2 * first;
  const end = start + span;
  const labels = Array.from({ length: counts.reduce((a, b) => a + b, 0) }, (_, i) => "Part" + i);
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="16"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const rows = Array.from({ length: end + header + tail }, (_, n) => {
    const i = n - header;
    const mid = i === start
      ? '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' +
        paragraph(run(labels.join("</w:t><w:br/><w:t>")), (keep ? "<w:keepLines/>" : "") +
          '<w:widowControl w:val="0"/>', pitch) + "</w:tc>"
      : linkedCell("Mid", i, start, [span]);
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") +
      `<w:trHeight w:val="440" w:hRule="${i === end - 1 ? rule : "exact"}"/></w:trPr>` +
      linkedCell("Left", i, 1, [first - 1, 1, first], i === 1 && lines > 6 ? 21.9 : 20) + mid +
      "<w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>";
  }).join("");
  const room = (lines + header) * 22 + 2;
  for (const { tables, frames, xml } of await mergedTablePaths(rows, 3, room, props)) {
    for (const frame of frames) expect(frame.bounds.y + frame.bounds.height + 1).toBeLessThanOrEqual(30 + room + 0.001);
    for (const name of ["Left", "Side"]) {
      expect(xml.match(new RegExp(name + "\\d+", "g"))).toEqual(Array.from({ length: end + tail }, (_, i) => name + i));
    }
    expect(xml.match(/Part\d+/g)).toEqual(labels);
    expect(tables.every(t => t.headerRowCount === header)).toBe(true);
    const body = tables.map(t => t.rowCount - header);
    if (blocked) {
      expect(body).toEqual([6, 2, 6, 5, 1]);
    } else {
      const lastRows = counts.slice(1).map((_, i) => i === 0 ? 1 + tail : 1);
      expect(body).toEqual(span > lines ? [4, 5, 5, 5, 1]
        : [first, rule === "auto" ? lines : first + 1, first, ...lastRows]);
      const pair = tables[1].cells[header][0];
      expect(pair.textRuns.map(r => r.text).join("").split("\n"))
        .toEqual(Array.from({ length: first + 1 }, (_, i) => "Left" + (first + i)));
    }
    const pieces = tables.flatMap(t => t.cells.slice(header).flat().filter(c => c.col === 1)
      .map(c => c.textRuns.map(r => r.text).join("").match(/Part\d+/g)?.length).filter(Boolean));
    expect(pieces).toEqual(counts);
  }
});

function overlappingLabels(
  row: number, rule: string, header: number, pitch: number, room: number,
  { leftLinks = 1, midLinks = 1, stroke = 2 } = {}
) {
  const rules = ["top", "insideH", "bottom"].map(k => `<w:${k} w:val="single" w:sz="${stroke * 8}"/>`).join("");
  const props = "<w:tblPr><w:tblBorders>" + rules + "</w:tblBorders></w:tblPr>";
  const rows = Array.from({ length: 14 + header }, (_, n) => {
    const i = n - header;
    const mode = i === row ? rule : "exact";
    const height = mode === "auto" ? "" : `<w:trHeight w:val="440" w:hRule="${mode}"/>`;
    return "<w:tr><w:trPr>" + (i < 0 ? "<w:tblHeader/>" : "") + height + "</w:trPr>" +
      linkedCell("Left", i, 1, [3, 1, 4], 20, "", leftLinks) +
      linkedCell("Mid", i, 8, [1, 1, 1, 3], i < 8 ? 20 : pitch, "", midLinks) +
      "<w:tc>" + paragraph(run("Side" + i)) + "</w:tc></w:tr>";
  }).join("");
  return mergedTablePaths(rows, 3, room, props);
}

// One row on the middle sheet has only 20 pt for a 21.05 pt paragraph.
// Two rows can take its first line. Only a non-fixed row on the final
// sheet can absorb the remaining text without moving another row.
it.each([
  { row: 13, rule: "atLeast", header: 0, room: 130.3, fits: true },
  { row: 9, rule: "atLeast", header: 0, room: 130.3, fits: true },
  { row: 11, rule: "atLeast", header: 1, room: 152.3, fits: true },
  { row: 11, rule: "auto", header: 0, room: 131, fits: true },
  { row: 13, rule: "atLeast", header: 2, room: 174.3, fits: true },
  { row: 13, rule: "atLeast", header: 0, room: 134, fits: true, prefix: 1 },
  { row: 9, rule: "atLeast", header: 0, room: 134, fits: true, prefix: 0 },
  { row: 11, rule: "atLeast", header: 0, room: 134, fits: true, prefix: 1, pitch: 22 },
  { row: 13, rule: "atLeast", header: 1, room: 156, fits: true, prefix: 1, pitch: 26 },
  { row: 13, rule: "atLeast", header: 0, room: 134.5, fits: true, prefix: 1, pitch: 26, midLinks: 0 },
  { row: 13, rule: "atLeast", header: 2, room: 178, fits: true, prefix: 1, pitch: 22, midLinks: 0 },
  { row: 13, rule: "atLeast", header: 0, room: 130.25, fits: false },
  { row: 9, rule: "atLeast", header: 1, room: 152.25, fits: false },
  { row: 10, rule: "exact", header: 0, room: 131, fits: false },
])("fits a merge with row $row ($rule) below $header headings in $room pt", async ({
  row, rule, header, room, fits, prefix = 0, pitch = 21.05, midLinks,
}) => {
  for (const { tables, frames, xml } of await overlappingLabels(row, rule, header, pitch, room, { midLinks })) {
    expect(tables.map(t => t.rowCount - header)).toEqual(fits ? [4, 5 + prefix, 5 - prefix] : [5, 5, 4]);
    expect(tables.map(t => t.headerRowCount)).toEqual([header, header, header]);
    for (const frame of frames) {
      expect(frame.bounds.y + frame.bounds.height + 1).toBeLessThanOrEqual(30 + room + 0.001);
    }
    for (const label of ["Left", "Mid", "Side"]) {
      expect(xml.match(new RegExp(label + "\\d+", "g"))).toEqual(Array.from({ length: 14 }, (_, i) => label + i));
    }
    if (!fits) continue;
    expect(tables[1].cells[header][0].textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(["Left4", "Left5", "Left6", "Left7", "Left8"]);
    const lead = tables[1].cells[header + 4].find(c => c.col === 1)!;
    expect(lead.textRuns.map(r => r.text).join("")).toBe(prefix ? "Mid8" : "");
    const final = tables[2].cells[header].find(c => c.col === 1)!;
    expect(final.textRuns.map(r => r.text).join("").split("\n"))
      .toEqual(["Mid8", "Mid9", "Mid10", "Mid11", "Mid12", "Mid13"].slice(prefix));
    const height = pitch * (6 - prefix) + 2;
    expect(final.heightPt).toBeCloseTo(height);
    for (let i = 9 + prefix; i < 14; i++) {
      expect(tables[2].rowHeightsPt?.[header + i - 9 - prefix])
        .toBeCloseTo(i === row ? height - 22 * (4 - prefix) : 22);
    }
  }
});

// Five lines at 26.05 pt no longer fit in the last 130 pt. Moving one
// row gives Left5–8 86 pt instead of 64 pt. Two Mid lines fit above the
// last sheet. This also works for whole paragraphs without keepNext.
it.each([
  { row: 11, header: 0, pitch: 26.05 },
  { row: 13, header: 2, pitch: 26.75 },
  { row: 13, header: 0, pitch: 32 },
  { row: 11, header: 2, pitch: 26.75, rule: "auto" },
  { row: 11, header: 1, pitch: 26.05, leftLinks: 2 },
  { row: 11, header: 0, pitch: 26.75, midLinks: 2 },
  { row: 13, header: 1, pitch: 26.05, midLinks: 0 },
  { row: 13, header: 1, pitch: 26.75, midLinks: 0, rule: "auto" },
  { row: 11, header: 0, pitch: 26.8, stroke: 0.5, body: 134.75 },
  { row: 11, header: 0, pitch: 26, leftLinks: 0, midLinks: 0 },
  { row: 13, header: 2, pitch: 26.05, leftLinks: 0, midLinks: 0 },
])("removes clipping at the original break with row $row and $pitch pt lines ($header headings)", async ({
  row, header, pitch, leftLinks, midLinks, rule = "atLeast", stroke = 2, body = 134,
}) => {
  const room = body + header * 22;
  const paths = await overlappingLabels(row, rule, header, pitch, room, { leftLinks, midLinks, stroke });
  for (const { tables, frames, xml } of paths) {
    expect(tables.map(t => t.rowCount - header)).toEqual([5, 6, 3]);
    expect(tables.map(t => t.headerRowCount)).toEqual([header, header, header]);
    const headings = Array.from({ length: header }, (_, i) => ["Left", "Mid", "Side"].map(label => label + (i - header)));
    for (const table of tables) {
      expect(table.cells.slice(0, header).map(row => row.map(c => c.textRuns.map(r => r.text).join(""))))
        .toEqual(headings);
    }
    for (const frame of frames) {
      expect(frame.bounds.y + frame.bounds.height + stroke / 2).toBeLessThanOrEqual(30 + room + 0.001);
    }
    for (const label of ["Left", "Mid", "Side"]) {
      expect(xml.match(new RegExp(label + "\\d+", "g"))).toEqual(Array.from({ length: 14 }, (_, i) => label + i));
    }
    const left = tables[1].cells[header][0];
    expect(left.textRuns.map(r => r.text).join("").split("\n")).toEqual(["Left5", "Left6", "Left7", "Left8"]);
    expect(left.heightPt - stroke).toBeGreaterThanOrEqual(4 * 20);
    const mid = tables[1].cells[header + 3].find(c => c.col === 1)!;
    expect(mid.textRuns.map(r => r.text).join("").split("\n")).toEqual(["Mid8", "Mid9"]);
    expect(mid.heightPt - stroke).toBeGreaterThanOrEqual(2 * pitch);
    const last = tables[2].cells[header].find(c => c.col === 1)!;
    expect(last.textRuns.map(r => r.text).join("").split("\n")).toEqual(["Mid10", "Mid11", "Mid12", "Mid13"]);
    expect(last.heightPt).toBeCloseTo(4 * pitch + stroke);
    for (let r = 11; r < 14; r++) {
      expect(tables[2].rowHeightsPt?.[header + r - 11]).toBeCloseTo(r === row ? last.heightPt - 44 : 22);
    }
  }
});

// Moving the cut from after Mid10 to after Mid9 would break a different
// link in the same chain. At 32.05 pt even two lines cannot share 64 pt.
it.each([
  { rule: "atLeast", pitch: 26.05, midLinks: 2 },
  { rule: "atLeast", pitch: 32.05, prefix: 2 },
  { rule: "exact", pitch: 26.05 },
])("retains the cuts when recovery would violate $rule rows or a link at $pitch pt", async ({
  rule, pitch, midLinks, prefix = 3,
}) => {
  for (const { tables } of await overlappingLabels(13, rule, 0, pitch, 134, { midLinks })) {
    expect(tables.map(t => t.rowCount)).toEqual([6, 6, 2]);
    const mid = tables[1].cells[2].find(c => c.col === 1)!;
    expect(mid.textRuns.map(r => r.text).join("").split("\n")).toEqual(["Mid8", "Mid9", "Mid10"].slice(0, prefix));
    if (rule === "exact") expect(tables.flatMap(t => t.rowHeightsPt)).toEqual(Array(14).fill(22));
  }
});
