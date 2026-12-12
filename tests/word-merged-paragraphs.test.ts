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
