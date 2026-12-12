import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

function paragraph(text: string, align: string, before: number, after: number, height = 16) {
  const content = text ? "<w:r><w:t>" + text.replace("\n", "</w:t><w:br/><w:t>") + "</w:t></w:r>" : "";
  return `<w:p><w:pPr><w:jc w:val="${align}"/><w:spacing w:before="${before * 20}" w:after="${after * 20}" ` +
    `w:line="${height * 20}" w:lineRule="exact"/></w:pPr>${content}</w:p>`;
}

async function convert(paragraphs: string) {
  const xml = "<w:document><w:body><w:tbl><w:tr><w:tc>" + paragraphs + "</w:tc></w:tr></w:tbl></w:body></w:document>";
  const source = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const result = await new CanvasPipeline().convertDocxToHwpx(source);
  const table = result.canvasDocument.pages[0].elements[0].tableData!;
  const out = await JSZip.loadAsync(result.hwpxBuffer!);
  const section = await out.file("Contents/section0.xml")!.async("string");
  const header = await out.file("Contents/header.xml")!.async("string");
  const styles = new Map([...header.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:paraPr>/g)]
    .map(m => [m[1], m[2]]));
  const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  const formatting = [...cell.matchAll(/<hp:p\b[^>]*\bparaPrIDRef="(\d+)"/g)].map(([, id]) => {
    const style = styles.get(id)!;
    return [style.match(/horizontal="(\w+)"/)![1], Number(style.match(/<hc:prev value="(\d+)"/)![1]),
      Number(style.match(/<hc:next value="(\d+)"/)![1]), Number(style.match(/<hh:lineSpacing type="FIXED" value="(\d+)"/)?.[1])];
  });
  return { table, formatting };
}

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
