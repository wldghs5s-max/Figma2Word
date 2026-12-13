import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const labels = (count: number) => Array.from({ length: count }, (_, i) => "Item" + String(i + 1).padStart(2, "0"));
const run = (text: string, size = 10, props = "") =>
  '<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/>' +
  `<w:sz w:val="${size * 2}"/>${props}</w:rPr><w:t xml:space="preserve">` +
  text.replaceAll("\n", "</w:t><w:br/><w:t>") + "</w:t></w:r>";
const paragraph = (runs: string, indent = "", before = 0, after = 0) =>
  '<w:p><w:pPr><w:widowControl w:val="0"/>' + indent +
  `<w:spacing w:before="${before * 20}" w:after="${after * 20}" w:lineRule="exact" w:line="400"/>` +
  "</w:pPr>" + runs + "</w:p>";

// The 130 pt printable area fits six complete 20 pt lines. Use one top-aligned
// cell to isolate line cuts from splits between paragraphs and merged rows.
async function bothPaths(content: string, rowProps = "") {
  const xml = '<w:document><w:body><w:tbl><w:tblGrid><w:gridCol w:w="2240"/></w:tblGrid>' +
    `<w:tr><w:trPr>${rowProps}</w:trPr><w:tc><w:tcPr><w:vAlign w:val="top"/></w:tcPr>${content}</w:tc></w:tr></w:tbl>` +
    paragraph(run("End")) + '<w:sectPr><w:pgSz w:w="5600" w:h="3400"/>' +
    '<w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>';
  const zip = new JSZip().file("word/document.xml", xml);
  if (content.includes("<w:drawing>")) {
    zip.file("word/media/dot.png", Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGMUWDWdgYGBiQEMAA9vAVVDA9KiAAAAAElFTkSuQmCC", "base64"));
    zip.file("word/_rels/document.xml.rels", '<Relationships><Relationship Id="dot" Target="media/dot.png"/></Relationships>');
  }
  const source = await zip.generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(source);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await pipe.convertDocxToHwpx(docx);
  return Promise.all([direct, via].map(async ({ canvasDocument: doc, hwpxBuffer }) => {
    const tables = doc.pages.flatMap(p => p.elements.filter(e => e.tableData));
    const cells = tables.map(t => t.tableData!.cells[0][0]);
    const text = cells.map(c => c.textRuns.map(r => r.text).join(""));
    const pkg = await JSZip.loadAsync(hwpxBuffer!);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const words = (section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g) ?? []).map(tc => tc.match(/Item\d+/g) ?? []);
    return { doc, cells, text, words, section };
  }));
}

it("cuts a run at manual line breaks without inserting a blank line at either edge", async () => {
  const lines = labels(16);
  const parts = [lines.slice(0, 6), lines.slice(6, 12), lines.slice(12)];
  for (const { doc, cells, text, words } of await bothPaths(paragraph(run(lines.join("\n"))))) {
    expect(cells.map(c => c.heightPt)).toEqual([120, 120, 80]);
    expect(text).toEqual(parts.map(a => a.join("\n")));
    expect(words).toEqual(parts);
    expect(doc.diagnostics.warnings.some(s => s.includes("indivisible"))).toBe(false);
    expect(doc.pages.map(p => p.elements.map(e => e.bounds.y))).toEqual([[20], [20], [20, 100]]);
  }
});

it("keeps soft wraps editable and applies the first-line indent only on the first sheet", async () => {
  // A 112 pt cell fits two six-character words per line, but the first 34 pt
  // indent leaves room for one. The three sheets therefore hold 11, 12 and 6 words.
  const items = labels(29);
  const parts = [items.slice(0, 11), items.slice(11, 23), items.slice(23)];
  const content = paragraph(run(items.join(" ")), '<w:ind w:firstLine="680"/>');
  for (const { cells, text, words } of await bothPaths(content)) {
    expect(cells.map(c => c.heightPt)).toEqual([120, 120, 60]);
    expect(text.map(s => s.trim())).toEqual(parts.map(a => a.join(" ")));
    expect(words).toEqual(parts);
    expect(cells.map(c => c.paragraphLayouts?.[0].wrappedLines?.count)).toEqual([6, 6, 3]);
    expect(cells.map(c => c.paragraphLayouts?.[0].paragraphIndent?.firstLinePt ?? 0)).toEqual([34, 0, 0]);
    expect(cells.every(c => c.paragraphLayouts?.length === 1)).toBe(true);
  }
});

it("remeasures the first visible font and reserves outer paragraph spacing once", async () => {
  const lines = labels(16);
  const runs = lines.map((text, i) => run((i ? "\n" : "") + text, i % 2 ? 12 : 10, i % 2 ? "<w:b/>" : "")).join("");
  const content = paragraph(runs, '<w:ind w:left="120" w:right="80" w:firstLine="240"/>', 12, 8);
  for (const { doc, cells, text, words } of await bothPaths(content)) {
    expect(cells.map(c => c.heightPt)).toEqual([112, 120, 108]);
    const parts = [lines.slice(0, 5), lines.slice(5, 11), lines.slice(11)];
    expect(text).toEqual(parts.map(a => a.join("\n")));
    expect(words).toEqual(parts);
    expect(cells.map(c => c.firstLineLeadingPt)).toEqual([8, 6.4, 6.4]);
    const styles = cells.map(c => c.paragraphLayouts![0]);
    expect(styles.map(s => [s.spaceBeforePt, s.spaceAfterPt])).toEqual([[12, 0], [0, 0], [0, 8]]);
    expect(styles.map(s => s.paragraphIndent)).toEqual([12, 0, 0].map(firstLinePt => ({ leftPt: 6, rightPt: 4, firstLinePt })));
    const bold = cells.flatMap(c => c.textRuns.filter(r => r.fontWeight === 700).map(r => r.text.trim()).filter(Boolean));
    expect(bold).toEqual(lines.filter((_, i) => i % 2));
    expect(doc.pages.at(-1)!.elements.at(-1)!.bounds.y).toBe(128);
  }
});

it.each(["<w:cantSplit/>", '<w:trHeight w:val="6400" w:hRule="exact"/>'])(
  "keeps the original lines in one indivisible row with %s", async props => {
    const lines = labels(16);
    for (const { cells, text, words } of await bothPaths(paragraph(run(lines.join("\n"))), props)) {
      expect(cells.map(c => c.heightPt)).toEqual([320]);
      expect(text).toEqual([lines.join("\n")]);
      expect(words).toEqual([lines]);
    }
  }
);

it("uses measured Korean automatic line heights when deciding where to cut", async () => {
  const lines = labels(14).map(s => "한글 " + s);
  const runs = run(lines.join("\n"), 12).replace('w:ascii="Courier New" w:hAnsi="Courier New"',
    'w:ascii="Malgun Gothic" w:hAnsi="Malgun Gothic" w:eastAsia="Malgun Gothic"');
  const content = paragraph(runs).replace('w:lineRule="exact" w:line="400"', 'w:lineRule="auto" w:line="240"');
  for (const { cells, text } of await bothPaths(content)) {
    expect(cells.map(c => c.paragraphLayouts![0].autoLines!.count)).toEqual([6, 6, 2]);
    expect(text.join("\n")).toBe(lines.join("\n"));
    for (const cell of cells) {
      expect(cell.heightPt).toBeLessThanOrEqual(130);
      expect(cell.heightPt).toBeCloseTo(cell.paragraphLayouts![0].autoLines!.metrics!.totalHeightPt, 1);
    }
  }
});

it("slices around pictures on opposite sides of a cut without moving adjacent characters", async () => {
  const image = '<w:r><w:drawing><wp:inline><wp:extent cx="101600" cy="101600"/>' +
    '<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="dot"/></pic:blipFill></pic:pic>' +
    '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  const lines = labels(14);
  const runs = run(lines.slice(0, 6).join("\n")) + image + run("\n") + image + run(lines.slice(6).join("\n"));
  for (const { cells, text, words, section } of await bothPaths(paragraph(runs))) {
    expect(cells.map(c => c.textRuns.filter(r => r.inlinePicture).length)).toEqual([1, 1, 0]);
    expect(text.join("\n")).toBe(lines.join("\n"));
    expect(words.flat()).toEqual(lines);
    expect(section.match(/<hp:pic\b/g)).toHaveLength(2);
  }
});

it("keeps two lines on the last page with widow control and resumes the next paragraph once", async () => {
  const lines = labels(13);
  const content = paragraph(run(lines.join("\n"))).replace('w:widowControl w:val="0"', 'w:widowControl w:val="1"') +
    paragraph(run("Last"));
  for (const { cells, text, words } of await bothPaths(content)) {
    expect(cells.map(c => c.heightPt)).toEqual([120, 100, 60]);
    expect(words.map(p => p.length)).toEqual([6, 5, 2]);
    expect(text.join("\n")).toBe([...lines, "Last"].join("\n"));
    expect(cells.at(-1)!.paragraphLayouts).toHaveLength(2);
  }
});

it("does not leave a lone first line below preceding paragraphs when widow control is enabled", async () => {
  const lead = paragraph(run("Lead")).repeat(5);
  const lines = labels(8);
  const content = lead + paragraph(run(lines.join("\n"))).replace('w:widowControl w:val="0"', 'w:widowControl w:val="1"');
  for (const { cells, words } of await bothPaths(content)) {
    expect(cells.map(c => c.heightPt)).toEqual([100, 120, 40]);
    expect(words).toEqual([[], lines.slice(0, 6), lines.slice(6)]);
  }
});

it.each([
  { first: 5, length: 2, expected: [5, 5] },
  { first: 4, length: 3, expected: [4, 6] },
  { first: 3, length: 3, expected: [6, 4] },
  { first: 1, length: 8, expected: [6, 4] },
])("respects a keepNext group starting at paragraph $first with $length paragraphs", async ({ first, length, expected }) => {
  const items = labels(10);
  const content = items.map((s, i) => paragraph(run(s), i >= first && i < first + length - 1 ?
    "<w:keepNext/>" : '<w:keepNext w:val="0"/>')).join("");
  for (const { cells, words } of await bothPaths(content)) {
    expect(words.map(row => row.length)).toEqual(expected);
    expect(words.flat()).toEqual(items);
    expect(cells.map(c => c.paragraphLayouts?.length)).toEqual(expected);
  }
});

it.each([0, 1])("counts the collapsed space inside a kept cell group at +%i twip", async delta => {
  const items = labels(8);
  const content = items.map((s, i) => paragraph(run(s), i === 4 ? "<w:keepNext/>" : "",
    i === 5 ? 10 + delta / 20 : 0, i === 4 ? 7 : 0)).join("");
  for (const { cells, words } of await bothPaths(content)) {
    expect(words.map(row => row.length)).toEqual(delta ? [4, 4] : [6, 2]);
    expect(words.flat()).toEqual(items);
    expect(cells[delta].paragraphLayouts?.[delta ? 1 : 5].spaceBeforePt).toBeCloseTo(10 + delta / 20);
  }
});
