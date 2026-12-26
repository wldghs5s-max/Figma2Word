import { expect, it } from "vitest";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { HwpxCanvasRenderer } from "../src/canvas/renderer/hwpxCanvasRenderer.js";

const p = (t: string) => "<w:p><w:r><w:t>" + t + "</w:t></w:r></w:p>";
const cell = (body: string, pr = "") => "<w:tc><w:tcPr>" + pr + "</w:tcPr>" + body + "</w:tc>";
const row = (...cells: string[]) => "<w:tr>" + cells.join("") + "</w:tr>";
const table = (body: string, widths: number[]) => "<w:tbl><w:tblGrid>" + widths.map(w => '<w:gridCol w:w="' + w + '"/>').join("") + "</w:tblGrid>" + body + "</w:tbl>";
const wrap = (inside: string) => table(row(cell(p("Before") + inside + p("After")),cell(p("Right"))),[6000,1400]);
const pipeline = new CanvasPipeline();
async function render(source: string | Buffer) {
  const buffer = typeof source === "string" ? await new JSZip().file("word/document.xml",
    "<w:document><w:body>" + source + "</w:body></w:document>").generateAsync({type:"nodebuffer"}) : source;
  const r = await pipeline.convertDocxToHwpx(buffer);
  const section = await (await JSZip.loadAsync(r.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const header = await (await JSZip.loadAsync(r.hwpxBuffer!)).file("Contents/header.xml")!.async("string");
  const texts = [...section.matchAll(/<hp:t(?: [^>]*)?>([^<]+)<\/hp:t>/g)].map(m => m[1]);
  const outer = r.canvasDocument.pages[0].elements[0].tableData!;
  const inner = outer.cells[0][0].paragraphLayouts?.[1]?.nestedTable;
  return { doc: r.canvasDocument, section, header, texts, outer, inner };
}

const inner = table(
  row(cell(p("Heading"),'<w:gridSpan w:val="2"/><w:shd w:fill="88AABB"/>')) +
  row(cell(p("Left"),'<w:vMerge w:val="restart"/>'),cell(p("Value"))) +
  row(cell("<w:p/>","<w:vMerge/>"),cell(p("Last"))),[2400,2800]);

it("retains native child grids and spans inside a single outer cell in both HWPX paths", async () => {
  const direct = await render(wrap(inner));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  for (const { outer, inner: grid, section, texts, header } of [direct, await render(docx)]) {
    expect(outer.colCount).toBe(2);
    expect(grid?.colWidthsPt).toEqual([120,140]);
    expect(grid?.cells[0][0]).toMatchObject({colSpan:2,backgroundColor:"#88AABB"});
    expect(grid?.cells[1][0].rowSpan).toBe(2);
    expect(texts).toEqual(["Before","Heading","Left","Value","Last","After","Right"]);
    expect(section.match(/<hp:tbl\b/g)).toHaveLength(2);
    expect(section).toMatch(/<hp:tc\b[^>]*>[\s\S]+?<hp:subList\b[\s\S]*?<hp:run\b[^>]*>\s*<hp:tbl\b/);
    expect(section).toContain('treatAsChar="1"');
    const paragraphId = section.match(/<hp:subList\b[\s\S]*?<hp:p [^>]*paraPrIDRef="(\d+)"[^>]*><hp:run [^>]*><hp:tbl\b/)?.[1];
    expect(paragraphId).toBeDefined();
    const style = header.split('<hh:paraPr id="' + paragraphId + '"')[1]?.split('</hh:paraPr>')[0];
    expect(style).toContain('<hh:lineSpacing type="PERCENT" value="100"');
    const ids = [...section.matchAll(/<hp:(?:tc|tbl)\b[^>]*?\bid="(\d+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  }
  expect(xml.match(/<w:tbl>/g)).toHaveLength(2);
  expect(xml).not.toContain("<w:txbxContent>");
  expect(xml).not.toContain('w:type="fixed"');
});
it("preserves the nested native grid in a positioned cell when the following paragraph is moved", async () => {
  const source = await render(wrap(inner) + p("Outside"));
  const moved = source.doc.pages[0].elements[1];
  moved.bounds.y += 18;
  const docx = await new DocxCanvasRenderer().renderToBuffer(source.doc);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(xml).toMatch(/<w:txbxContent>[\s\S]*?<w:tbl>/);
  const path = await render(docx);
  expect(path.doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text === "Outside"))?.bounds.y).toBeCloseTo(moved.bounds.y);
  expect(path.inner?.cells[1][0].rowSpan).toBe(2);
  expect(path.texts).toEqual([...source.texts]);
});
it("keeps multiple sibling and recursive tables in their original order", async () => {
  const a = table(row(cell(p("A"))),[1000]);
  const b = table(row(cell(p("B")+a+p("C"))),[2000]);
  const result = await render(wrap(a + p("Mid") + b));
  expect(result.section.match(/<hp:tbl\b/g)).toHaveLength(4);
  expect(result.texts).toEqual(["Before","A","Mid","B","A","C","After","Right"]);
});

it("keeps a bordered parent and its nested tables native after repeated imports", async () => {
  const outlined = wrap(inner).replace("<w:tblGrid>",
    '<w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="006688"/></w:tblBorders></w:tblPr><w:tblGrid>');
  let result = await render(outlined);
  const writer = new DocxCanvasRenderer();
  for (let pass = 0; pass < 3; pass++) {
    const b = await writer.renderToBuffer(result.doc);
    const xml = await (await JSZip.loadAsync(b)).file("word/document.xml")!.async("string");
    expect(xml.match(/<w:tbl>/g)).toHaveLength(2);
    expect(xml).toContain('w:color="006688"');
    result = await render(b);
    expect(result.inner?.cells[1][0].rowSpan).toBe(2);
    expect(result.texts).toEqual(["Before","Heading","Left","Value","Last","After","Right"]);
  }
});

it("keeps source order for a child that is the only nonempty block", async () => {
  const outer = table(row(cell(inner + "<w:p/>")), [6000]);
  const direct = await render(outer);
  const via = await render(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const result of [direct, via]) {
    expect(result.section.match(/<hp:tbl\b/g)).toHaveLength(2);
    expect(result.texts).toEqual(["Heading","Left","Value","Last"]);
  }
});

it("does not lose a nested grid when the table is moved after import", async () => {
  const result = await render(wrap(inner));
  result.doc.pages[0].elements[0].bounds.y += 16;
  const b = await new DocxCanvasRenderer().renderToBuffer(result.doc);
  const xml = await (await JSZip.loadAsync(b)).file("word/document.xml")!.async("string");
  expect(xml).toContain("<w:txbxContent>");
  const via = await render(b);
  expect(via.inner?.colCount).toBe(2);
  expect(via.doc.pages[0].elements[0].bounds.y).toBeCloseTo(result.doc.pages[0].elements[0].bounds.y);
});

it("rejects an empty nested table without silently removing neighboring content", async () => {
  await expect(render(wrap("<w:tbl/>"))).rejects.toThrow(/CONTENT_LOSS/);
});

it.each(["before", "after", "both", "two"])("keeps the complete nested table as editable Word blocks with text %s", async placement => {
  const caption = p("Report").replace("<w:p>", '<w:p><w:pPr><w:keepNext/><w:spacing w:after="120"/></w:pPr>');
  const summary = p("Summary").replace("<w:p>", '<w:p><w:pPr><w:spacing w:before="60"/></w:pPr>');
  const body = (placement !== "after" ? caption : "") + wrap(inner) + (placement !== "before" ? summary : "") +
    (placement === "two" ? wrap(inner) : "");
  let bytes = await new JSZip().file("word/document.xml", "<w:document><w:body>" + body +
    "</w:body></w:document>").generateAsync({type:"nodebuffer"});
  for (let pass = 0; pass < 2; pass++) {
    const { canvasDocument, hwpxBuffer } = await pipeline.convertDocxToHwpx(bytes);
    bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
    const xml = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    expect(xml.match(/<w:tbl>/g)).toHaveLength(placement === "two" ? 4 : 2);
    expect(xml).not.toContain("<w:txbxContent>");
    if (placement !== "after") {
      expect(xml.indexOf("Report")).toBeLessThan(xml.indexOf("<w:tbl>"));
      expect(xml).toContain('w:after="120"');
    }
    if (placement !== "before") {
      expect(xml.indexOf("Summary")).toBeGreaterThan(xml.indexOf("</w:tbl>"));
      expect(xml).toContain('w:before="60"');
    }
    const hw = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(hw.match(/<hp:tbl\b/g)).toHaveLength(placement === "two" ? 4 : 2);
    const getTexts = (s: string) => [...s.matchAll(/<(?:w|hp):t\b[^>]*>([^<]*)<\/(?:w|hp):t>/g)].map(m => m[1]).join("");
    expect(getTexts(xml)).toEqual(getTexts(body));
    expect(getTexts(hw)).toEqual(getTexts(body));
  }
});

it("fits an auto grid around its nested content in HWPX without changing Word's editable source tracks", async () => {
  const a = await render(wrap(inner));
  const via = await render(await new DocxCanvasRenderer().renderToBuffer(a.doc));
  for (const result of [a, via]) {
    const widths = [...result.section.matchAll(/<hp:tbl\b[^>]*>\s*<hp:sz width="(\d+)"/g)].map(m => +m[1] / 100);
    const cells = [...result.section.matchAll(/<hp:cellSz width="(\d+)"/g)].map(m => +m[1] / 100);
    expect(widths).toHaveLength(2);
    expect(widths[0]).toBeLessThan(180);
    expect(cells[0]).toBeCloseTo(widths[1] + 10.8, 1);
    expect(cells[0] + cells.at(-1)!).toBeCloseTo(widths[0]);
    expect(cells[1]).toEqual(widths[1]);
    expect(cells[2] + cells[3]).toBeCloseTo(widths[1]);
    expect(result.outer.colWidthsPt).toEqual([300,70]);
    expect(result.inner?.colWidthsPt).toEqual([120,140]);
  }
});

it("uses the original allocation for explicit widths and for labels that cannot safely fit", async () => {
  const fixed = '<w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr>';
  for (const source of [wrap(inner).replace("<w:tblGrid>", fixed + "<w:tblGrid>"),
    wrap(inner.replace("<w:tblGrid>", fixed + "<w:tblGrid>")), wrap(inner.replace("Last", "W".repeat(45)))]) {
    const result = await render(source);
    const widths = [...result.section.matchAll(/<hp:tbl\b[^>]*>\s*<hp:sz width="(\d+)"/g)].map(m => +m[1] / 100);
    expect(widths).toEqual([370,260]);
  }
});

it("reserves the wide Latin glyph advances in nested cells even with a substituted face", async () => {
  const a = await render(wrap(inner.replace("Left", "WWWWWW").replace("Value", "MMMMM")));
  const cells = [...a.section.matchAll(/<hp:cellSz width="(\d+)"/g)].map(m => +m[1] / 100);
  expect(cells[2]).toBeGreaterThanOrEqual(67.5);
  expect(cells[3]).toBeGreaterThanOrEqual(52.4);
  expect(cells[0]).toBeLessThan(160);
  expect(a.texts).toContain("WWWWWW");
  expect(a.texts).toContain("MMMMM");
});

it.each(["auto", "fixed", "multiple"])("keeps ordinary %s tables editable with surrounding paragraphs", async mode => {
  const grid = mode === "auto" ? inner : inner.replace("<w:tblGrid>",
    '<w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>');
  const source = p("Title") + grid + (mode === "multiple" ? p("Next") + grid : "") + p("Summary");
  let bytes = await new JSZip().file("word/document.xml", "<w:document><w:body>" + source +
    "</w:body></w:document>").generateAsync({type:"nodebuffer"});
  for (let pass = 0; pass < 2; pass++) {
    const {canvasDocument, hwpxBuffer} = await pipeline.convertDocxToHwpx(bytes);
    bytes = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
    const xml = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    const hw = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const count = mode === "multiple" ? 2 : 1;
    expect(xml.match(/<w:tbl>/g)).toHaveLength(count);
    expect(xml).not.toContain("<w:txbxContent>");
    expect(xml.match(/<w:gridSpan w:val="2"/g)).toHaveLength(count);
    expect(xml.match(/<w:vMerge w:val="restart"/g)).toHaveLength(count);
    expect(xml.match(/<w:vMerge\/>/g)).toHaveLength(count);
    expect(xml.includes('<w:tblLayout w:type="fixed"')).toBe(mode !== "auto");
    expect(hw.match(/<hp:tbl\b/g)).toHaveLength(count);
    const texts = (s: string) => [...s.matchAll(/<(?:w|hp):t\b[^>]*>([^<]+)</g)].map(m => m[1]);
    expect(texts(xml)).toEqual(texts(source));
    expect(texts(hw)).toEqual(texts(source));
  }
});


it("preserves authored height rules, cell padding and unsplittable rows across repeated imports", async () => {
  const withRule = (rule: string, title: string) => '<w:tr><w:trPr>' + rule +
    '</w:trPr>' + cell(p(title), '<w:tcMar><w:top w:type="dxa" w:w="40"/><w:bottom w:type="dxa" w:w="60"/></w:tcMar>') + '</w:tr>';
  const grid = table(withRule('<w:cantSplit/><w:trHeight w:val="600" w:hRule="exact"/>', "Exact") +
    withRule('<w:trHeight w:val="460" w:hRule="atLeast"/>', "Minimum") + withRule("", "Auto"), [2400]);
  let a = await render(grid + p("Summary"));
  const heights = a.outer.rowHeightsPt;
  for (let pass = 0; pass < 3; pass++) {
    const b = await new DocxCanvasRenderer().renderToBuffer(a.doc);
    const xml = await (await JSZip.loadAsync(b)).file("word/document.xml")!.async("string");
    expect(xml.match(/<w:trHeight[^>]+>/g)).toEqual([
      '<w:trHeight w:val="600" w:hRule="exact"/>',
      '<w:trHeight w:val="460" w:hRule="atLeast"/>',
    ]);
    expect(xml.match(/<w:cantSplit\/>/g)).toHaveLength(1);
    a = await render(b);
    expect(a.outer.rowHeightsPt).toEqual(heights);
    expect(a.texts).toEqual(["Exact", "Minimum", "Auto", "Summary"]);
  }
});


it.each([2, 63, 102, 205])("prevents automatic expansion beyond the page when column padding alone cannot fit (%i)", async n => {
  const grid = table(row(...Array.from({ length: n }, (_, i) => cell(p("A" + i)))), Array(n).fill(50));
  const a = await render(grid + p("Summary"));
  const docx = await new DocxCanvasRenderer().renderToBuffer(a.doc);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  if (n === 2) expect(xml).toContain("<w:tbl>");
  else expect(xml.match(/<v:rect\b/g)).toHaveLength(n + 1);
  const via = await render(docx);
  expect(via.outer.cells[0]).toHaveLength(n);
  expect(via.texts).toEqual(a.texts);
});


it("fits only unpositioned automatic body grids in HWPX and keeps column boundaries after reimport", async () => {
  const source = inner + p("Summary");
  const direct = await render(source);
  const via = await render(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  const cells = (xml: string) => [...xml.matchAll(/<hp:cellSz width="(\d+)"/g)].map(m => +m[1] / 100);
  for (const r of [direct, via]) {
    const widths = cells(r.section);
    expect(widths[0]).toBeLessThan(100);
    expect(widths[0]).toBeCloseTo(widths[1] + widths[2]);
    expect(widths[3]).toBe(widths[2]);
    expect(r.outer.colWidthsPt).toEqual([120,140]);
  }
  expect(cells(via.section)).toEqual(cells(direct.section));
  const fixed = source.replace("<w:tblGrid>", '<w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>');
  expect(cells((await render(fixed)).section)).toEqual([260,120,140,140]);
  const preferred = source.replace("<w:tcPr>", '<w:tcPr><w:tcW w:type="dxa" w:w="5200"/>');
  expect(cells((await render(preferred)).section)).toEqual([260,120,140,140]);
});


it("keeps room for substituted header glyphs and respects manual movement and track edits", async () => {
  const source = table(row(cell(p("Count")),cell(p("Number")),cell(p("Name"))),[2000,2000,2000]);
  const a = await render(source + p("Summary"));
  const cells = (xml: string) => [...xml.matchAll(/<hp:cellSz width="(\d+)"/g)].map(m => +m[1] / 100);
  const widths = cells(a.section);
  expect(widths[0]).toBeGreaterThanOrEqual(29 + 10.8);
  expect(widths[1]).toBeGreaterThanOrEqual(38.87 + 10.8);
  expect(widths[2]).toBeGreaterThanOrEqual(27.77 + 10.8);
  expect(Math.max(...widths)).toBeLessThan(60);
  const edited = async () => {
    const b = await new HwpxCanvasRenderer().renderToBuffer(a.doc);
    return cells(await (await JSZip.loadAsync(b)).file("Contents/section0.xml")!.async("string"));
  };
  const tableBox = a.doc.pages[0].elements[0].bounds;
  tableBox.x += 10;
  expect(await edited()).toEqual([100,100,100]);
  tableBox.x -= 10;
  a.outer.colWidthsPt = [80,120,100];
  expect(await edited()).toEqual([80,120,100]);
  const reopened = await render(await new DocxCanvasRenderer().renderToBuffer(a.doc));
  expect(reopened.outer.colWidthsPt).toEqual([80,120,100]);
  expect(cells(reopened.section)).toEqual([80,120,100]);
});
