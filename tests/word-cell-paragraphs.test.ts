import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

function paragraph(text: string, align: string, before: number, after: number, height = 16) {
  const content = text ? "<w:r><w:t>" + text.replace("\n", "</w:t><w:br/><w:t>") + "</w:t></w:r>" : "";
  return `<w:p><w:pPr><w:jc w:val="${align}"/><w:spacing w:before="${before * 20}" w:after="${after * 20}" ` +
    `w:line="${height * 20}" w:lineRule="exact"/></w:pPr>${content}</w:p>`;
}

async function convert(paragraphs: string) {
  const xml = "<w:document><w:body><w:tbl><w:tr><w:tc>" + paragraphs + "</w:tc></w:tr></w:tbl></w:body></w:document>";
  const source = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  return readCell(source);
}

async function readCell(source: Buffer) {
  const result = await new CanvasPipeline().convertDocxToHwpx(source);
  const table = result.canvasDocument.pages[0].elements[0].tableData!;
  const out = await JSZip.loadAsync(result.hwpxBuffer!);
  const section = await out.file("Contents/section0.xml")!.async("string");
  const header = await out.file("Contents/header.xml")!.async("string");
  const styles = new Map([...header.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:paraPr>/g)]
    .map(m => [m[1], m[2]]));
  const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  const paragraphs = [...cell.matchAll(/<hp:p\b[^>]*\bparaPrIDRef="(\d+)"/g)].map(([, id]) => styles.get(id)!);
  const formatting = paragraphs.map(style => {
    return [style.match(/horizontal="(\w+)"/)![1], Number(style.match(/<hc:prev value="(\d+)"/)![1]),
      Number(style.match(/<hc:next value="(\d+)"/)![1]), Number(style.match(/<hh:lineSpacing type="FIXED" value="(\d+)"/)?.[1])];
  });
  return { table, formatting, paragraphs, canvas: result.canvasDocument };
}

it.each(["", "<w:pPr/>", "<w:pPr />"])("keeps text box paragraph formatting out of a cell with %j", async outer => {
  const inner = paragraph("Inside", "right", 6, 10, 30);
  const vml = '<w:pict><v:rect style="width:120pt;height:40pt"><v:textbox><w:txbxContent>' +
    inner + '</w:txbxContent></v:textbox></v:rect></w:pict>';
  const drawing = '<w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>' +
    inner + '</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
  for (const box of [vml, drawing]) {
    const cell = (props: string) => convert('<w:p>' + props + '<w:r><w:t>Before</w:t></w:r><w:r>' +
      box + '</w:r><w:r><w:t>After</w:t></w:r></w:p>');
    const reference = await cell("<w:pPr></w:pPr>");
    const actual = await cell(outer);
    expect(actual.formatting[0].slice(0, 3)).toEqual(["LEFT", 0, 0]);
    expect(actual.table.rowHeightsPt).toEqual(reference.table.rowHeightsPt);
    expect(actual.table.cells[0][0].paragraphLayouts).toEqual(reference.table.cells[0][0].paragraphLayouts);
    const explicit = await cell('<w:pPr><w:spacing w:line="360" w:lineRule="exact"/><w:jc w:val="center"/></w:pPr>');
    expect(explicit.formatting).toEqual([["CENTER", 0, 0, 3600]]);
  }
});

it.each(["", "<w:pPr/>"])("does not size the last cell line from a text box's paragraph mark with %j", async outer => {
  const box = '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>' +
    '<w:p><w:pPr><w:rPr><w:sz w:val="52"/></w:rPr></w:pPr><w:r><w:t>Inside</w:t></w:r></w:p>' +
    '</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  for (const tail of ["", "<w:r><w:t>End</w:t><w:br/></w:r>"]) {
    const cell = (props: string) => convert("<w:p>" + props + box + tail + "</w:p>");
    const reference = await cell("<w:pPr></w:pPr>");
    const actual = await cell(outer);
    expect(actual.table.rowHeightsPt).toEqual(reference.table.rowHeightsPt);
    expect(actual.table.cells[0][0].textRuns).toEqual(reference.table.cells[0][0].textRuns);
  }
});

it("preserves per-paragraph alignment and collapses adjoining gaps in both row measurement and HWPX", async () => {
  const { table, formatting } = await convert(paragraph("A", "left", 0, 6) +
    paragraph("B", "center", 14, 12) + paragraph("C", "right", 4, 0));
  expect(table.rowHeightsPt).toEqual([16 * 3 + 14 + 12]);
  expect(formatting).toEqual([["LEFT", 0, 0, 3200], ["CENTER", 2800, 0, 3200], ["RIGHT", 2400, 0, 3200]]);
});

it("keeps an empty paragraph's exact height and alignment within the cell", async () => {
  const { table, formatting } = await convert(paragraph("A", "left", 0, 0) +
    paragraph("", "right", 3, 5, 9.75) + paragraph("B", "left", 0, 0));
  expect(table.rowHeightsPt).toEqual([49.75]);
  expect(formatting).toEqual([["LEFT", 0, 0, 3200], ["RIGHT", 600, 0, 1950], ["LEFT", 1000, 0, 3200]]);
});

it("does not duplicate outer margins on a manual line break", async () => {
  const { formatting } = await convert(paragraph("A\nB", "center", 5, 7));
  expect(formatting).toEqual([["CENTER", 1000, 0, 3200], ["CENTER", 0, 1400, 3200]]);
});

it("preserves the Korean wrap override on short and long paragraphs independently in one cell", async () => {
  const explicit = (text: string) => paragraph(text, "left", 0, 0).replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>');
  const long = "신청 내역과 담당자의 연락처를 확인해 주십시오. ".repeat(4).trim();
  const direct = await convert(explicit("안내") + paragraph(long, "left", 0, 0) + explicit(long));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvas);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const content = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)![0];
  const flags = [...content.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map(([p]) => p.includes('<w:wordWrap w:val="0"'));
  expect(flags).toEqual([true, false, true]);
  for (const { table, paragraphs } of [direct, await readCell(output)]) {
    const layouts = table.cells[0][0].paragraphLayouts!;
    expect(layouts.map(p => !!p.breakHangulWords)).toEqual([true, false, true]);
    expect(paragraphs.map(p => p.includes('breakNonLatinWord="KEEP_WORD"'))).toEqual([true, false, true]);
  }
});

it("does not turn a fitted one-line cell into a Korean wrapping override on reimport", async () => {
  const direct = await convert(paragraph("접수", "left", 0, 0));
  const word = await new DocxCanvasRenderer().renderToBuffer(direct.canvas);
  const xml = await (await JSZip.loadAsync(word)).file("word/document.xml")!.async("string");
  expect(xml).toContain('<w:wordWrap w:val="0"');
  const via = await readCell(word);
  expect(via.paragraphs[0]).toContain('breakNonLatinWord="BREAK_WORD"');

  const native = await convert(paragraph("접수", "left", 0, 0).replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>'));
  expect(native.paragraphs[0]).toContain('breakNonLatinWord="KEEP_WORD"');
});
