import { expect, it } from "vitest";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const para = (content: string, props = "") => '<w:p><w:pPr><w:spacing w:after="0" w:before="0" w:line="360" w:lineRule="exact"/>' +
  props + '</w:pPr><w:r><w:t>' + content + '</w:t></w:r></w:p>';
const cols = (n = 2) => '<w:cols w:num="' + n + '" w:space="720"/>';
const section = (columns: string, height = 16838) =>
  '<w:sectPr><w:pgSz w:w="11906" w:h="' + height + '"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/>' + columns + '</w:sectPr>';
const lines = (count: number) => Array.from({length: count}, (_,i) => para("Line" + (i+1))).join("");

async function render(content: string, properties = section(cols())) {
  const xml = "<w:document><w:body>" + content + properties + "</w:body></w:document>";
  const source = await new JSZip().file("word/document.xml", xml).generateAsync({type:"nodebuffer"});
  const pipeline = new CanvasPipeline();
  const result = await pipeline.convertDocxToHwpx(source);
  const doc = result.canvasDocument;
  const zip = await JSZip.loadAsync(result.hwpxBuffer!);
  const hwpx = await zip.file("Contents/section0.xml")!.async("string");
  const positions = doc.pages.map(p => p.elements.map(e => [e.textRuns?.map(r => r.text).join(""), e.bounds.x, e.bounds.y]));
  return { doc, hwpx, positions };
}

it("lays out the two-column Word report on one sheet in reading order", async () => {
  const { doc, positions, hwpx } = await render(lines(48));
  expect(doc.pages).toHaveLength(1);
  expect(doc.pages[0].wordBody).toBeUndefined();
  expect(positions[0][37]).toEqual(["Line38",72,738]);
  expect(positions[0][38]).toEqual(["Line39",315.65,72]);
  expect(positions[0][47]).toEqual(["Line48",315.65,234]);
  expect(hwpx.match(/Line\d+/g)).toEqual(Array.from({length:48},(_,i)=>"Line"+(i+1)));
  const back = await new DocxCanvasRenderer().renderToBuffer(doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(back);
  expect(via.canvasDocument.pages).toHaveLength(1);
  expect(via.canvasDocument.pages[0].elements[38].bounds.x).toBeCloseTo(315.65, 2);
});

it("advances to the next physical page only after the last column", async () => {
  const { positions } = await render(lines(30), section(cols(3), 4320));
  expect(positions.map(page => page.length)).toEqual([12,12,6]);
  expect(positions[1][0]).toEqual(["Line13",72,72]);
  expect(positions[2][4][0]).toBe("Line29");
  expect(positions[2][4][1]).toBeCloseTo(234.43,2);
});

it("distinguishes manual column and page breaks inside one run", async () => {
  const br = (type: string) => '</w:t><w:br w:type="' + type + '"/><w:t>';
  const { positions } = await render(para("First" + br("column") + "Second" + br("page") + "Third"));
  expect(positions).toEqual([[["First",72,72],["Second",315.65,72]],[["Third",72,72]]]);
});
it("moves a kept heading together with its following line", async () => {
  const { positions } = await render(lines(3) + para("Title","<w:keepNext/>") + para("Next"), section(cols(),4320));
  expect(positions[0].slice(-2)).toEqual([["Title",315.65,72],["Next",315.65,90]]);
});
it("reports unsupported unequal columns without losing body text", async () => {
  const { doc, hwpx } = await render(lines(2), section('<w:cols w:num="2" w:equalWidth="0"><w:col w:w="3000"/><w:col w:w="5306"/></w:cols>'));
  expect(doc.diagnostics.warnings.join(" ")).toContain("COLUMN_LAYOUT");
  expect(hwpx.match(/Line\d+/g)).toEqual(["Line1","Line2"]);
});

it("keeps a paragraph crossing two columns and a page exactly once", async () => {
  const text = Array.from({length:11}, (_,i) => "P" + i + "Q").join("</w:t><w:br/><w:t>");
  const { doc, hwpx } = await render(para(text), section(cols(),4320));
  expect(doc.pages).toHaveLength(2);
  expect(doc.pages[0].elements.map(e => e.bounds.x)).toEqual([72,315.65]);
  expect(doc.pages[1].elements.map(e => e.bounds.x)).toEqual([72]);
  expect(hwpx.match(/P\d+Q/g)).toEqual(Array.from({length:11}, (_,i) => "P" + i + "Q"));
});
it("repeats native table headers, retaining data across both columns", async () => {
  const rows = Array.from({length:10}, (_,i) => '<w:tr><w:trPr>' + (i ? '' : '<w:tblHeader/>') +
    '<w:trHeight w:val="480" w:hRule="exact"/></w:trPr><w:tc>' + para("R" + i + "Q") + '</w:tc></w:tr>').join("");
  const { doc, hwpx } = await render('<w:tbl><w:tblGrid><w:gridCol w:w="3200"/></w:tblGrid>' +
    rows + '</w:tbl>', section(cols(),4800));
  const tables = doc.pages.flatMap(p => p.elements.filter(e => e.type === "table"));
  expect(tables.length).toBeGreaterThan(2);
  expect(tables[0].bounds.x).toBe(72);
  expect(tables[1].bounds.x).toBeCloseTo(315.65);
  expect(hwpx.match(/R0Q/g)?.length).toBe(tables.length);
  expect(hwpx.match(/R[1-9]Q/g)).toEqual(Array.from({length:9}, (_,i) => "R"+(i+1)+"Q"));
});
it("starts a new section at its own page and resets the column origin", async () => {
  const { positions } = await render(lines(5) + para("SectionEnd", section(cols(),4320)) + para("NextSection"), section(cols(1)));
  expect(positions.map(p => p.length)).toEqual([6,1]);
  expect(positions[0][4][1]).toBe(315.65);
  expect(positions[1][0]).toEqual(["NextSection",72,72]);
});
