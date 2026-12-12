import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { wordTextWidth } from "../src/canvas/parser/wordTextLayout.js";
import {
  makeInlineAlignmentReport, makeInlinePageReport, makeInlineReport, makeMixedIndentReport, makeScriptFontsReport,
} from "./fixtures/generalization/wordFlowReport.js";

async function roundtrip(input: Buffer) {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const via = await pipe.convertDocxToHwpx(output);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  return { direct: direct.canvasDocument, via: via.canvasDocument, word, section };
}

it("uses actual text advances for left, centered and right-aligned inline rows", async () => {
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(await makeInlineAlignmentReport());
  const elements = canvasDocument.pages[0].elements;
  for (const [i, align] of ["left", "center", "right"].entries()) {
    const parts = elements.slice(i * 5, i * 5 + 5);
    const widths = parts.map(e => e.textRuns ? wordTextWidth(e.textRuns) : e.bounds.width);
    const free = 360 - widths.reduce((sum, w) => sum + w, 0);
    let x = 30 + (align === "center" ? free / 2 : align === "right" ? free : 0);
    for (const [j, part] of parts.entries()) {
      expect(part.bounds.x).toBeCloseTo(x, 5);
      x += widths[j];
    }
  }
});

it("keeps a shared paragraph for text and pictures through both exports, including running content", async () => {
  const { via, word, section } = await roundtrip(await makeInlineAlignmentReport());
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!;
  expect(boxes).toHaveLength(11);
  expect(boxes.map(b => b.match(/<wp:inline\b/g)?.length)).toEqual([2, 2, 2, 2, 2, 2, 3, 1, 1, 2, 2]);
  expect(boxes[0]).toMatch(/Invoice [\s\S]*?<wp:inline\b[\s\S]*? Status [\s\S]*?<wp:inline\b[\s\S]*? End/);
  expect(word).not.toContain("<v:imagedata");
  expect(new Set([...word.matchAll(/<wp:docPr id="(\d+)"/g)].map(m => m[1])).size).toBe(21);
  const elements = [...via.pages[0].elements].sort((a, b) => a.bounds.y - b.bounds.y);
  expect(elements.map(e => e.paragraphAlign)).toEqual([
    "right", "left", "center", "right", "left", "center", "right", "left", "right", "left", "center",
  ]);
  expect(elements.every(e => e.bounds.width === 360 && e.bounds.x === 30)).toBe(true);
  expect(elements[0].firstLineLeadingPt).toBeCloseTo(5.6);
  expect(elements[9].bounds.height).toBe(44);
  expect(elements[0].bounds.y).toBe(20);
  expect(elements[10].bounds.y).toBe(442);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(21);
  expect(section.match(/treatAsChar="1"/g)).toHaveLength(21);
});

it("keeps separate font slots around pictures in body and cells without duplicating them", async () => {
  const { word, via, section } = await roundtrip(await makeScriptFontsReport());
  expect(word.match(/<wp:inline\b/g)).toHaveLength(10);
  expect(via.pages[0].elements[0].textRuns?.map(r => r.inlinePicture ? "image" : r.text))
    .toEqual(["일정 확인  WWW MMM WWW MMM", "image", " 끝"]);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(10);
  expect(section.match(/<hp:tc\b/g)).toHaveLength(5);
});

it("retains first-line and hanging indents when reimporting mixed paragraphs", async () => {
  const { via, word } = await roundtrip(await makeMixedIndentReport());
  const rows = via.pages[0].elements.filter(e => e.textRuns?.some(r => r.inlinePicture));
  expect(rows.map(e => e.bounds.x)).toEqual([48, 48, 48, 48]);
  expect(rows.map(e => e.paragraphIndent?.firstLinePt)).toEqual([36, -36, 36, -36]);
  expect(word.match(/w:firstLine="720"/g)).toHaveLength(2);
  expect(word.match(/w:hanging="720"/g)).toHaveLength(2);
});

it("does not merge a soft-wrapped paragraph across pages", async () => {
  const { direct, via, word } = await roundtrip(await makeInlinePageReport());
  const content = (pages: typeof via.pages) => pages.map(p => p.elements.flatMap(e => e.textRuns ?? []).map(r => r.text).join(""));
  expect(via.pages.map(p => p.elements.flatMap(e => e.textRuns ?? []).filter(r => r.inlinePicture).length)).toEqual([4, 3, 1]);
  expect(content(via.pages)).toEqual(content(direct.pages));
  expect(word.match(/<wp:inline\b/g)).toHaveLength(8);
});

it("preserves the crop and leaves oversized objects outside the paragraph", async () => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const body = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", body.replace(/(<wp:extent\b[^>]*cy=")\d+/, "$1" + 48 * 12700)
    .replaceAll("<a:srcRect/>", '<a:srcRect l="10000" t="15000" r="25000" b="5000"/>'));
  const { word, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<v:imagedata\b/g)).toHaveLength(1);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(11);
  const first = via.pages[0].elements.flatMap(e => e.textRuns ?? []).find(r => r.inlinePicture);
  expect(first!.inlinePicture!.crop).toEqual({ left: .1, top: .15, right: .25, bottom: .05 });
});

it("anchors the footer below its final paragraph spacing, including a text-only last line", async () => {
  const input = await JSZip.loadAsync(await makeInlineAlignmentReport());
  const footer = await input.file("word/footer1.xml")!.async("string");
  const last = '<w:p><w:pPr><w:spacing w:after="280" w:before="200" w:line="440" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:t>Footer line</w:t></w:r></w:p>';
  input.file("word/footer1.xml", footer.replace("</w:ftr>", last + "</w:ftr>"));
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(await input.generateAsync({ type: "nodebuffer" }));
  const elements = canvasDocument.pages[0].elements;
  const y = (text: string) => elements.find(e => e.textRuns?.[0].text === text)!.bounds.y;
  expect(y(" Header ")).toBe(20);
  expect(y("Footer line")).toBe(490 - 20 - 14 - 22);
  expect(y("Footer ")).toBe(y("Footer line") - 10 - 22);
});
