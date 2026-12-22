import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { wordPictureLine, wordTextLines, wordTextWidth } from "../src/canvas/parser/wordTextLayout.js";
import {
  makeInlineAlignmentReport, makeInlinePageReport, makeInlineReport, makeInlineStoryReport, makeInlineWrapReport, makeMixedIndentReport, makeScriptFontsReport,
} from "./fixtures/generalization/wordFlowReport.js";

async function roundtrip(input: Buffer) {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const via = await pipe.convertDocxToHwpx(output);
  const section = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  return { direct: direct.canvasDocument, via: via.canvasDocument, word, section, hwpx: [direct.hwpxBuffer!, via.hwpxBuffer!] };
}

it("preserves an explicit kerning reset beside a size threshold in body text", async () => {
  const para = '<w:p><w:r><w:rPr><w:kern w:val="0"/></w:rPr><w:t>Friday</w:t></w:r>' +
    '<w:r><w:rPr><w:kern w:val="19"/></w:rPr><w:t>Volume</w:t></w:r></w:p>';
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body>" + para + "</w:body></w:document>");
  const { direct, via } = await roundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements[0].textRuns?.map(r => r.kerningMinPt)).toEqual([0, 9.5]);
  }
});

async function tabbedPicture(table: boolean, secondStop: boolean, lineBreak = false) {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const source = await zip.file("word/document.xml")!.async("string");
  const image = source.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="304800"').replaceAll('cy="152400"', 'cy="101600"');
  const tab = (pt: number) => '<w:tab w:val="left" w:pos="' + pt * 20 + '"/>';
  const p = '<w:p><w:pPr><w:tabs>' + (secondStop ? tab(24) : "") + tab(72) +
    '</w:tabs><w:spacing w:line="400" w:lineRule="exact" w:before="0" w:after="0"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="24"/></w:rPr>' +
    '<w:t>A</w:t>' + image + (lineBreak ? "<w:br/>" : "") + '<w:t>B</w:t><w:tab/><w:t>XYZ</w:t></w:r></w:p>';
  const body = table ? '<w:tbl><w:tblPr><w:tblCellMar><w:left w:type="dxa" w:w="0"/><w:right w:type="dxa" w:w="0"/>' +
    '</w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="2080"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>' : p;
  zip.file("word/document.xml", source.replace(/<w:body>[\s\S]*?<w:sectPr>/,
    '<w:body>' + body + '<w:p><w:r><w:t>Next</w:t></w:r></w:p><w:sectPr>').replace('w:w="8400"', 'w:w="3280"'));
  return roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
}

it.each([[false, false], [true, false], [false, true], [true, true]])(
  "advances to the next stop from text and a picture in the same run, cell=%s multiple=%s", async (cell, multiple) => {
    const { word, hwpx, direct } = await tabbedPicture(cell, multiple);
    for (const bytes of hwpx) {
      const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
      expect(xml.match(/<hp:tab width="3360"/g)).toHaveLength(1);
      expect(xml.match(/<hp:pic\b/g)).toHaveLength(1);
    }
    expect(word).toContain('<w:tab w:val="left" w:pos="1440"/>');
    expect(direct.pages[0].elements.at(-1)!.bounds.y).toBe(50);
  }
);

it("resets the tab origin on a hard break after a picture", async () => {
  const { section } = await tabbedPicture(false, false, true);
  expect(section).toContain('<hp:tab width="6480"');
});

it.each([
  ["AB\t#\n\tXYZ", 112, [5200, 7000]],
  ["AB\t#XYZ", 94, [3400]],
  ["\t#\tXYZ", 112, [6400, 800]],
  ["AB#\t\tXYZ", 60, [5200, 800]],
] as const)("measures tabs across an independent tall picture in %j", async (pattern, pictureX, widths) => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const source = await zip.file("word/document.xml")!.async("string");
  const image = source.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="228600"').replaceAll('cy="152400"', 'cy="279400"');
  const content = pattern.split(/([#\t\n])/).map(t => t === "#" ? image : t === "\t" ? "<w:tab/>" :
    t === "\n" ? "<w:br/>" : t ? "<w:t>" + t + "</w:t>" : "").join("");
  const p = '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="2000" w:leader="dot"/></w:tabs>' +
    '<w:spacing w:line="400" w:lineRule="exact"/><w:ind w:left="240" w:firstLine="120"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>' + content + '</w:r></w:p>';
  zip.file("word/document.xml", source.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>"));
  const { direct, via, word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<v:imagedata\b/g)).toHaveLength(1);
  expect(word.match(/<w:tab\/>/g)).toHaveLength(widths.length);
  for (const doc of [direct, via]) {
    const picture = doc.pages[0].elements.find(e => e.type === "image")!;
    expect(picture.bounds.x).toBe(pictureX);
    expect(picture.inlineRow).toBeUndefined();
  }
  for (const bytes of hwpx) {
    const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    expect(Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual(widths);
    expect(xml).toContain('leader="3" type="2"');
  }
});

it.each([
  ["left", 120, 104, 60],
  ["both", 95, 90, 36],
] as const)("recomputes a right tab on a wrapped line after a tall picture (%s)", async (align, width, stop, pictureWidth) => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const source = await zip.file("word/document.xml")!.async("string");
  const image = source.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="' + pictureWidth * 12700 + '"').replaceAll('cy="152400"', 'cy="279400"');
  const p = '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="' + stop * 20 + '"/></w:tabs>' +
    '<w:spacing w:line="400" w:lineRule="exact"/><w:jc w:val="' + align + '"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>' +
    '<w:t>ABCD</w:t>' + image + '<w:t>TEST</w:t><w:tab/><w:t>XYZ</w:t></w:r></w:p>';
  zip.file("word/document.xml", source.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>")
    .replace('w:w="8400"', 'w:w="' + (width + 60) * 20 + '"'));
  const { direct, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  // Seven 6pt characters share the wrapped line with the right tab.
  for (const bytes of hwpx) {
    const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:tab\b[^>]*>/g)).toEqual([expect.stringContaining('width="' + (stop - 7 * 6) * 100 + '" leader="3" type="2"')]);
  }
  for (const doc of [direct, via]) {
    const elements = doc.pages[0].elements;
    const picture = elements.find(e => e.type === "image")!;
    const suffix = elements.find(e => e.textRuns?.some(r => r.text === "TEST"))!;
    expect(picture.bounds.x).toBe(54);
    expect(suffix.bounds.x).toBe(30);
    expect(suffix.bounds.y).toBeGreaterThan(picture.bounds.y + picture.bounds.height);
  }
});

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
  expect(boxes.map(b => b.match(/<wp:inline\b/g)?.length)).toEqual([2, 2, 2, 2, 2, 2, 2, 3, 1, 1, 2]);
  expect(boxes[0]).toMatch(/<wp:inline\b[\s\S]*? Header [\s\S]*?<wp:inline\b/);
  expect(boxes[1]).toMatch(/Invoice [\s\S]*?<wp:inline\b[\s\S]*? Status [\s\S]*?<wp:inline\b[\s\S]*? End/);
  expect(boxes[10]).toMatch(/Footer [\s\S]*?<wp:inline\b[\s\S]*? Rev\.[\s\S]*?<wp:inline\b/);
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
  expect(word.match(/w:firstLine="720"/g)).toHaveLength(3);
  expect(word.match(/w:hanging="720"/g)).toHaveLength(3);
});

it("does not merge a soft-wrapped paragraph across pages", async () => {
  const { direct, via, word, section } = await roundtrip(await makeInlinePageReport());
  const content = (pages: typeof via.pages) => pages.map(p => p.elements.flatMap(e => e.textRuns ?? []).map(r => r.text).join(""));
  expect(via.pages.map(p => p.elements.flatMap(e => e.textRuns ?? []).filter(r => r.inlinePicture).length)).toEqual([4, 3, 1]);
  expect(content(via.pages)).toEqual(content(direct.pages));
  expect(word.match(/<wp:inline\b/g)).toHaveLength(8);
  const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.filter(b => b.includes("<hp:pic "));
  expect(boxes.map(b => b.match(/<hp:pic\b/g)?.length)).toEqual([4, 3, 1]);
  for (const box of boxes) expect(box).toMatch(/<hp:textMargin [^>]*top="560"/);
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

async function offsets(input: Buffer) {
  const result = await new CanvasPipeline().convertDocxToHwpx(input);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const styles = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<hh:offset hangul="(-?\d+)" latin="(-?\d+)"/g)]
    .map(m => [m[1], [+m[2], +m[3]]]));
  return [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:(?:t>([^<]*)|pic\b)/g)]
    .map(m => ({ text: m[2] ?? "picture", offset: styles.get(m[1]) }));
}

it("aligns fixed-line text with the picture baseline without shifting the picture", async () => {
  const spans = await offsets(await makeInlineAlignmentReport());
  expect(spans.filter(r => r.text === "Invoice ").map(r => r.offset)).toEqual([[20, 20], [20, 20], [20, 20]]);
  expect(spans.find(r => r.text.startsWith("The registration"))?.offset).toEqual([20, 20]);
  const pictures = spans.filter(r => r.text === "picture");
  expect(pictures).toHaveLength(21);
  expect(pictures.every(r => r.offset?.every(v => v === 0))).toBe(true);
});

it("keeps the same baseline on soft wraps whether the picture comes first or later", async () => {
  const input = await makeInlineWrapReport();
  const { via, section } = await roundtrip(input);
  const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
  expect(boxes).toHaveLength(7);
  for (const box of boxes.slice(0, 6)) {
    expect(box.match(/<hp:p\b/g)).toHaveLength(1);
    expect(box.match(/<hp:pic\b/g)).toHaveLength(1);
    expect(box).toMatch(/<hp:textMargin [^>]*top="560"/);
  }
  expect(via.pages[0].elements[5].firstLineLeadingPt).toBe(8);
  const spans = await offsets(input);
  for (const prefix of ["The registration", "open the document", "Before sending", "check the list"]) {
    expect(spans.find(s => s.text.startsWith(prefix))?.offset).toEqual([20, 20]);
  }
  expect(spans.find(s => s.text === "End of report")?.offset).toEqual([0, 0]);
});

it("preserves the next plain line's own leading in DOCX and keeps wrapped cell text aligned", async () => {
  const input = await makeMixedIndentReport();
  const { direct, via, section } = await roundtrip(input);
  const continuations = (doc: typeof via) => doc.pages[0].elements
    .filter(e => e.textRuns?.[0].text === "Continuation").map(e => e.firstLineLeadingPt);
  expect(continuations(direct)).toEqual([6.4, 6.4, 6.4, 6.4]);
  expect(continuations(via)).toEqual(continuations(direct));
  const spans = await offsets(input);
  expect(spans.filter(s => s.text === "Continuation").map(s => s.offset))
    .toEqual([[0, 0], [0, 0], [0, 0], [0, 0], [20, 20], [20, 20]]);
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  expect(cells.map(c => c.match(/<hp:p\b/g)?.length)).toEqual([2, 2]);
});

it("does not derive a uniform offset from a wrapped paragraph with mixed font sizes", async () => {
  const pkg = await JSZip.loadAsync(await makeInlineWrapReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", body.replace('<w:sz w:val="24"/>', '<w:sz w:val="20"/>'));
  const spans = await offsets(await pkg.generateAsync({ type: "nodebuffer" }));
  expect(spans.find(r => r.text.startsWith("The registration"))?.offset).toEqual([0, 0]);
});

it("leaves the insets of decorated, padded and taller textboxes alone", async () => {
  const { direct } = await roundtrip(await makeMixedIndentReport());
  const boxes = direct.pages[0].elements.filter(e => e.textRuns?.[0].text === "Continuation");
  expect(boxes).toHaveLength(4);
  boxes[0].bounds.height += 12;
  boxes[1].innerPaddingPt = { left: 0, top: 2, right: 0, bottom: 0 };
  boxes[2].style = { ...boxes[2].style, fillColor: "#CCEEFF" };
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct);
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(docx);
  const result = canvasDocument.pages[0].elements.filter(e => e.textRuns?.[0].text === "Continuation");
  expect(result.map(e => e.firstLineLeadingPt)).toEqual([undefined, undefined, undefined, 6.4]);
  expect(result[1].innerPaddingPt?.top).toBe(2);
});

it("keeps separate offsets for identical text on fixed, plain and automatic picture lines", async () => {
  const pkg = await JSZip.loadAsync(await makeInlineReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  const first = body.match(/<w:p>[\s\S]*?<\/w:p>/)![0];
  const plain = first.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, "");
  const auto = first.replace('w:lineRule="exact"', 'w:lineRule="auto"');
  pkg.file("word/document.xml", body.replace(first, first + plain + auto));
  const spans = await offsets(await pkg.generateAsync({ type: "nodebuffer" }));
  expect(spans.filter(r => r.text === "Invoice 1048").map(r => r.offset)).toEqual([[20, 20], [0, 0], [18, 18], [20, 20], [20, 20]]);
});

it("preserves measured zero leading for a tall inline picture through the DOCX textbox", async () => {
  const pkg = await JSZip.loadAsync(await makeInlineReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", body.replaceAll('cy="152400"', 'cy="266700"'));
  const input = await pkg.generateAsync({ type: "nodebuffer" });
  const { direct, via } = await roundtrip(input);
  expect(direct.pages[0].elements[0].inlineRow?.firstLineLeadingPt).toBe(0);
  expect(via.pages[0].elements[0].firstLineLeadingPt).toBe(0);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct);
  expect(await offsets(docx)).toEqual(await offsets(input));
});

// Word saves an auto-fit label at its text width and moves the anchor to the shape.
const savedLabel = '<v:rect id="label" o:spid="_x0000_s1028" filled="f" stroked="f" ' +
  'style="position:absolute;margin-left:30pt;margin-top:60pt;width:110.75pt;height:22pt;mso-wrap-style:none;v-text-anchor:top">' +
  '<v:textbox style="mso-fit-shape-to-text:t" inset="0,0,0,0"><w:txbxContent><w:p><w:pPr>' +
  '<w:wordWrap w:val="0"/><w:spacing w:line="440" w:lineRule="exact"/></w:pPr>' +
  '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr>' +
  '<w:t>Nanum Myeongjo 31</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect>';

async function labelDocument(shape: string, styles?: string) {
  const xml = "<w:document><w:body><w:p><w:r><w:pict>" + shape + "</w:pict></w:r></w:p></w:body></w:document>";
  const zip = new JSZip().file("word/document.xml", xml);
  if (styles) zip.file("word/styles.xml", styles);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function convertedLabel(shape: string) {
  const input = await labelDocument(shape);
  const { hwpxBuffer } = await new CanvasPipeline().convertDocxToHwpx(input);
  const section = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
  expect(boxes).toHaveLength(1);
  return boxes[0];
}

const savedParagraph = savedLabel.replace('id="label"', 'id="s_0_0" alt="flow_p_1_0"');

it("keeps square wrapping independent of wordWrap on a short text-only inline continuation", async () => {
  const id = "inline_4_0_3_span_1";
  const shape = savedParagraph.replace("flow_p_1_0", id)
    .replace('o:spid="_x0000_s1028"', 'o:title="' + id + '"')
    .replace("mso-wrap-style:none", "mso-wrap-style:square");
  let input = await labelDocument(shape);
  for (let i = 0; i < 2; i++) {
    const { via, word } = await roundtrip(input);
    expect(word).toContain("mso-wrap-style:square");
    expect(word).toContain('<w:wordWrap w:val="0"/>');
    expect(word).not.toContain('id="s_0_0_flow"');
    expect(via.pages[0].elements[0].bounds.width).toBe(110.75);
    input = await new DocxCanvasRenderer().renderToBuffer(via);
  }
});

it.each([true, false])("preserves wrapping on a short paragraph with a retained title, Word save = %s", async saved => {
  const shape = savedParagraph.replace('o:spid="_x0000_s1028"', (saved ? 'o:spid="_x0000_s1028" ' : "") + 'o:title="Flow Paragraph 0"')
    .replace('w:wordWrap w:val="0"', 'w:wordWrap w:val="1"');
  let input = await labelDocument(shape);
  for (let i = 0; i < 2; i++) {
    const { via, word } = await roundtrip(input);
    expect(word).not.toContain('<w:wordWrap w:val="0"');
    expect(word.includes('id="s_0_0_flow"')).toBe(saved);
    expect(via.pages[0].elements[0].singleLine).toBeUndefined();
    input = await new DocxCanvasRenderer().renderToBuffer(via);
  }
});

it.each([true, false])("keeps tight two-line Hangul text editable with wordWrap=%s", async wrap => {
  const text = "가나다라마바사 확인하시고";
  const paragraph = '<w:p><w:pPr><w:ind w:right="4900"/><w:wordWrap w:val="' + (wrap ? 1 : 0) + '"/>' +
    '<w:spacing w:line="180" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/><w:sz w:val="24"/></w:rPr>' +
    '<w:t>' + text + '</w:t></w:r></w:p>';
  const section = '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr>';
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + paragraph + section + "</w:body></w:document>");
  let input = await zip.generateAsync({ type: "nodebuffer" });
  for (let i = 0; i < 2; i++) {
    const { direct, via, word } = await roundtrip(input);
    expect(word).toContain("mso-wrap-style:square");
    expect(word.includes('<w:wordWrap w:val="0"')).toBe(!wrap);
    for (const doc of [direct, via]) {
      const box = doc.pages[0].elements[0];
      expect(box.bounds.height).toBe(18);
      const lines = wordTextLines(box.textRuns!, 115, 115, box.breakHangulWords);
      expect(lines).toHaveLength(2);
      expect(text.slice(0, lines[0].end)).toBe(wrap ? "가나다라마바사 " : "가나다라마바사 확인");
    }
    input = await new DocxCanvasRenderer().renderToBuffer(via);
  }
});

it.each([
  ["left", "flow_p_1_0"], ["center", "flow_p_1_0"], ["right", "flow_p_1_0"],
  ["center", "inline_0_0_3"], ["right", "inline_1_0_2_span_1"],
])("retains a fitted Word paragraph's %s anchor across repeated exports of %s", async (align, id) => {
  const shape = savedParagraph.replace("flow_p_1_0", id).replace("<w:pPr>", '<w:pPr><w:jc w:val="' + align + '"/>');
  let input = await labelDocument(shape);
  for (let pass = 0; pass < 3; pass++) {
    const { via, word, section } = await roundtrip(input);
    const box = via.pages[0].elements[0];
    expect(box.bounds).toEqual({ x: 30, y: 60, width: 110.75, height: 22 });
    expect(box.singleLine).toBe(true);
    expect(box.paragraphAlign).toBe(align);
    expect(word).toContain("mso-wrap-style:none");
    expect(section).toMatch(/<hp:subList\b[^>]*lineWrap="SQUEEZE"/);
    expect(section).toContain('lastWidth="11075"');
    input = await new DocxCanvasRenderer().renderToBuffer(via);
  }
});

function implicitFlowBox(wrap: string) {
  return savedParagraph.replace("flow_p_1_0", "flow_p_1_0_part_2")
    .replace("width:110.75pt;height:22pt", "width:360pt;height:20.75pt")
    .replace("mso-wrap-style:none", "mso-wrap-style:" + wrap)
    .replace(/<w:wordWrap[^>]*\/><w:spacing[^>]*\/>/, "")
    .replaceAll("Arial", "맑은 고딕").replace("Nanum Myeongjo 31", "신청자는 접수처로 와 주세요");
}

it.each(["none", "square"])("recovers omitted single spacing without changing a Word box wrapped as %s", async wrap => {
  const { direct, via, word, hwpx } = await roundtrip(await labelDocument(implicitFlowBox(wrap)));
  for (const doc of [direct, via]) {
    const box = doc.pages[0].elements[0];
    expect(box.autoLineSpacingPct).toEqual([173]);
    expect(box.firstLineLeadingPt).toBeCloseTo(4.374609375, 5);
    expect(box.bounds.width).toBe(360);
    expect(box.singleLine).toBeUndefined();
  }
  expect(word).toContain("mso-wrap-style:" + wrap);
  expect(word).toContain('w:line="240" w:lineRule="auto"');
  for (const bytes of hwpx) {
    const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    expect(xml).toMatch(/<hp:textMargin\b[^>]*top="437"/);
  }
});

it("retains a closing mark that just fits the saved Word width after restoring implicit spacing", async () => {
  const text = "방문 날짜를 확인하세요.";
  const advance = wordTextWidth([{ text, fontFamily: "맑은 고딕", fontSizePt: 12 }]);
  const width = Math.ceil(advance * 20) / 20;
  const shape = implicitFlowBox("none").replace("360pt", width + "pt").replace("신청자는 접수처로 와 주세요", text);
  const { direct, via, hwpx } = await roundtrip(await labelDocument(shape));
  for (const doc of [direct, via]) {
    const box = doc.pages[0].elements[0];
    expect(box.bounds.width).toBe(width);
    expect(box.hwpxFitSingleLine).toBe(true);
  }
  for (const bytes of hwpx) {
    const section = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    expect(section).toContain('lineWrap="SQUEEZE"');
    expect(section).toContain('<hp:t>' + text + '</hp:t>');
  }
});

it("keeps an inherited exact pitch even when it is tighter than a typical caption", async () => {
  const shape = implicitFlowBox("square");
  const styles = '<w:styles><w:docDefaults><w:pPrDefault><w:pPr><w:spacing w:line="280" w:lineRule="exact"/>' +
    '</w:pPr></w:pPrDefault></w:docDefaults></w:styles>';
  const { direct, via, word } = await roundtrip(await labelDocument(shape.replace("20.75pt", "14pt"), styles));
  expect(word).not.toContain("<w:wordWrap");
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements[0].textRuns?.[0]).toMatchObject({ lineHeightPt: 14, lineHeightRule: "exact" });
  }
});

it("limits Word paragraph recovery to exported text boxes", async () => {
  const shape = implicitFlowBox("square");
  for (const other of [
    shape.replace(' o:spid="_x0000_s1028"', ""), shape.replace("s_0_0", "label"),
    shape.replace(' o:spid="_x0000_s1028"', ' o:title="Flow Paragraph 9"'),
    shape.replace("flow_p_1_0_part_2", "Artwork"), shape.replace('filled="f"', 'filled="t"'),
    shape.replace("mso-fit-shape-to-text:t", "mso-fit-shape-to-text:f"), shape.replace("position:absolute", "rotation:5;position:absolute"),
    shape.replace("0,0,0,0", "2pt,0,0,0"), shape.replace('mso-wrap-style:square', 'mso-wrap-style:tight'),
  ]) {
    const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(await labelDocument(other));
    const box = canvasDocument.pages[0].elements[0];
    expect(box.textRuns?.[0].lineHeightRule).toBeUndefined();
    expect(box.autoLineSpacingPct).toBeUndefined();
    expect(box.wordBoxWrap).toBeUndefined();
  }
});

it.each(["0", "false"])("keeps a Word-saved label on one line at its original width with wordWrap=%s", async value => {
  const box = await convertedLabel(savedLabel.replace('w:val="0"', 'w:val="' + value + '"'));
  expect(box).toContain('lastWidth="11075"');
  expect(box).toMatch(/<hp:subList\b[^>]*lineWrap="SQUEEZE"/);
  expect(box).toMatch(/<hp:textMargin\b[^>]*top="800"/);
  expect(box).toContain("<hp:t>Nanum Myeongjo 31</hp:t>");
});

it.each([
  ["unsaved VML", savedLabel.replace(' o:spid="_x0000_s1028"', "")],
  ["rotated label", savedLabel.replace("position:absolute", "position:absolute;rotation:90")],
  ["normal wrapping", savedLabel.replace("mso-wrap-style:none", "mso-wrap-style:square")],
  ["fixed shape", savedLabel.replace("mso-fit-shape-to-text:t", "mso-fit-shape-to-text:f")],
  ["implicit word wrapping", savedLabel.replace('<w:wordWrap w:val="0"/>', "")],
  ["enabled word wrapping", savedLabel.replace('w:val="0"', 'w:val="1"')],
  ["filled shape", savedLabel.replace('filled="f"', 'filled="t" fillcolor="#CCEEFF"')],
  ["top inset", savedLabel.replace('inset="0,0,0,0"', 'inset="0,2pt,0,0"')],
  ["extra height", savedLabel.replace("height:22pt", "height:44pt")],
  ["soft wrap", savedLabel.replace("width:110.75pt;height:22pt", "width:90pt;height:44pt")],
  ["manual break", savedLabel.replace("height:22pt", "height:44pt").replace(" 31", "</w:t><w:br/><w:t>31")],
])("retains ordinary HWPX line breaks for %s", async (_, shape) => {
  const box = await convertedLabel(shape);
  expect(box).toMatch(/<hp:subList\b[^>]*lineWrap="BREAK"/);
});

it.each([10, 16])("keeps an auto-spaced %ipt label with its picture and differently sized suffix", async size => {
  const input = await JSZip.loadAsync(await makeInlineReport());
  const xml = await input.file("word/document.xml")!.async("string");
  // The run after the picture keeps its original 10, 12, 13 or 16pt size.
  input.file("word/document.xml", xml.replaceAll('w:line="480" w:lineRule="exact"', 'w:line="240" w:lineRule="auto"')
    .replace(/<w:r>[\s\S]*?<\/w:r>/g, run => run.includes('w:color w:val="1F54AB"')
      ? run.replace(/(<w:sz(?:Cs)? w:val=")\d+"/g, (_, prefix) => prefix + size * 2 + '"') : run));
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await input.generateAsync({ type: "nodebuffer" }));
  const runs = direct.canvasDocument.pages.flatMap(p => p.elements.flatMap(e => e.textRuns ?? []));
  expect(runs.filter(r => r.color === "#1F54AB" && r.fontSizePt === size && r.lineHeightRule === "auto")).toHaveLength(12);
  expect(runs.filter(r => r.text === " End").slice(0, 4).map(r => r.fontSizePt)).toEqual([10, 12, 13, 16]);
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  expect(word.match(/<wp:inline\b/g)).toHaveLength(12);
  expect(word.match(/<w:txbxContent>/g)).toHaveLength(12);
  for (const result of [direct, await pipe.convertDocxToHwpx(output)]) {
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
    expect(boxes).toHaveLength(12);
    expect(section.match(/<hp:pic\b/g)).toHaveLength(12);
    for (const box of boxes) {
      expect(box.match(/<hp:p\b/g)).toHaveLength(1);
      expect(box).toMatch(/<hp:t>[^<]+<\/hp:t>[\s\S]*?<hp:pic\b[\s\S]*?treatAsChar="1"[\s\S]*?<hp:t> End<\/hp:t>/);
    }
  }
});

async function pictureRows(face: string, size: number, picture: number, spacing: number, table = false) {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  let count = 0;
  const body = xml.replace(/<w:p>[\s\S]*?<\/w:p>/g, p => {
    if (++count > 3) return "";
    const row = p.replaceAll("Arial", face)
      .replace(/w:line="480" w:lineRule="exact"/, 'w:line="' + spacing + '" w:lineRule="auto"')
      .replace(/(<w:sz(?:Cs)? w:val=")\d+"/g, (_, prefix) => prefix + size * 2 + '"')
      .replaceAll('cy="152400"', 'cy="' + picture * 12700 + '"');
    return table ? '<w:tr><w:tc><w:tcPr><w:tcW w:w="7200" w:type="dxa"/></w:tcPr>' + row + '</w:tc></w:tr>' : row;
  });
  zip.file("word/document.xml", table ? body.replace("<w:body>",
    '<w:body><w:tbl><w:tblPr><w:tblW w:w="7200" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid>')
    .replace("<w:sectPr>", "</w:tbl><w:sectPr>") : body);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function pictureStyles(bytes: Buffer) {
  const pkg = await JSZip.loadAsync(bytes);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const styles = new Map(Array.from(header.matchAll(/<hh:charPr id="(\d+)"[^>]*>/g), m => [m[1], m[0]]));
  return Array.from(section.matchAll(/<hp:run charPrIDRef="(\d+)">\s*<hp:pic\b/g), m => styles.get(m[1]));
}

it.each(["body", "cell", "story"])("preserves the picture's own character style in a Word %s", async kind => {
  const input = kind === "story" ? await makeInlineStoryReport() : await pictureRows("Arial", 12, 12, 240, kind === "cell");
  const zip = await JSZip.loadAsync(input);
  const sheet = await zip.file("word/styles.xml")!.async("string");
  zip.file("word/styles.xml", sheet.replace("</w:styles>",
    '<w:style w:type="character" w:styleId="SymbolFace"><w:rPr><w:rFonts w:ascii="Courier New" w:eastAsia="궁서"/>' +
    '<w:b/><w:color w:val="992211"/><w:sz w:val="22"/></w:rPr></w:style></w:styles>'));
  for (const file of zip.file(/^word\/(?:document|header\d+|footer\d+)\.xml$/)) {
    const xml = await file.async("string");
    zip.file(file.name, xml.replaceAll("<w:r><w:drawing>", '<w:r><w:rPr><w:rStyle w:val="SymbolFace"/>' +
      '<w:i/><w:color w:val="428751"/><w:sz w:val="31"/></w:rPr><w:drawing>'));
  }
  const { word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const pictures = (word.match(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g) ?? []).filter(r => r.includes("<wp:inline"));
  expect(pictures.length).toBeGreaterThan(0);
  for (const r of pictures) {
    expect(r).toContain('w:ascii="Courier New"');
    expect(r).toContain('w:eastAsia="궁서"');
    expect(r).toContain("<w:b/>");
    expect(r).toContain("<w:i/>");
    expect(r).toContain('<w:sz w:val="31"/>');
    expect(r).toContain('<w:color w:val="428751"/>');
  }
  expect(word.match(/w:color w:val="428751"/g)).toHaveLength(pictures.length);
  for (const bytes of hwpx) {
    const properties = await pictureStyles(bytes);
    expect(properties).toHaveLength(pictures.length);
    for (const style of properties) {
      expect(style).toContain('height="1550"');
      expect(style).toContain('textColor="#428751"');
    }
  }
});

it.each([true, false])("sizes minimum spacing from the text beside a large picture style, table = %s", async table => {
  const zip = await JSZip.loadAsync(await pictureRows("Arial", 12, 12, 240, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  const body = xml.replaceAll('w:line="240" w:lineRule="auto"', 'w:line="520" w:lineRule="atLeast"');
  const before = await roundtrip(await zip.file("word/document.xml", body).generateAsync({ type: "nodebuffer" }));
  zip.file("word/document.xml", body.replaceAll("<w:r><w:drawing>", '<w:r><w:rPr><w:sz w:val="72"/></w:rPr><w:drawing>'));
  const after = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const bytes of after.hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const paragraphs = new Map(Array.from(header.matchAll(/<hh:paraPr id="(\d+)"[\s\S]*?<\/hh:paraPr>/g), m => [m[1], m[0]]));
    const pics = [...section.matchAll(/<hp:pic\b/g)];
    expect(pics).toHaveLength(3);
    for (const pic of pics) {
      const p = section.slice(section.lastIndexOf("<hp:p ", pic.index), pic.index);
      const id = p.match(/paraPrIDRef="(\d+)"/)![1];
      expect(paragraphs.get(id)).toContain('lineSpacing type="PERCENT" value="217"');
    }
    for (const style of await pictureStyles(bytes)) expect(style).toContain('height="3600"');
  }
  for (const route of ["direct", "via"] as const) {
    expect(after[route].pages.map(p => p.elements.map(e => e.bounds)))
      .toEqual(before[route].pages.map(p => p.elements.map(e => e.bounds)));
  }
});

it("keeps the HWPX default neutral when a styled picture precedes all text", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("Arial", 12, 12, 240, true));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace(/<w:r>[\s\S]*?<\/w:r><w:r><w:drawing>/,
    '<w:r><w:rPr><w:sz w:val="27"/><w:color w:val="739012"/></w:rPr><w:drawing>'));
  const { hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const bytes of hwpx) {
    const header = await (await JSZip.loadAsync(bytes)).file("Contents/header.xml")!.async("string");
    expect(header).toContain('<hh:charPr id="0" height="1000" textColor="#000000"');
    expect((await pictureStyles(bytes))[0]).toContain('height="1350" textColor="#739012"');
  }
});

it("keeps the default picture style in table cells without creating font overrides", async () => {
  const { hwpx } = await roundtrip(await pictureRows("Arial", 12, 12, 240, true));
  const properties = await Promise.all(hwpx.map(pictureStyles));
  expect(properties[0]).toHaveLength(3);
  expect(properties[1]).toEqual(properties[0]);
});

it("reads the style around successive inline pictures without consuming the text in that run", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("Arial", 12, 12, 240, true));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace(/<w:r>(<w:drawing>[\s\S]*?<\/w:drawing>)<\/w:r>/,
    '<w:r><w:rPr><w:sz w:val="19"/><w:color w:val="732197"/></w:rPr><w:t>A</w:t>$1$1<w:t>B</w:t></w:r>'));
  const { hwpx, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const bytes of hwpx) {
    const styles = await pictureStyles(bytes);
    expect(styles).toHaveLength(4);
    expect(styles.filter(s => s?.includes('height="950"') && s.includes('textColor="#732197"'))).toHaveLength(2);
  }
  expect(word).toMatch(/>A<\/w:t>[\s\S]*?<wp:inline\b[\s\S]*?<wp:inline\b[\s\S]*?>B<\/w:t>/);
});

it.each([
  ["맑은 고딕", 14, 12, 240, 18.03, 24.21],
  ["나눔고딕", 12, 12, 320, 13.11, 23.92],
  ["Arial", 12, 24, 320, 24, 31.14],
  ["Times New Roman", 12, 20, 240, 20, 22.60],
] as const)("places %s inline pictures at the text baseline for %ipt type and a %ipt image", async (font, pt, pic, line, baseline, height) => {
  const { direct, via, word } = await roundtrip(await pictureRows(font, pt, pic, line));
  const [text, image, , next] = direct.pages[0].elements;
  expect(text.bounds.y).toBe(30);
  expect(image.bounds.y + pic).toBeCloseTo(30 + baseline, 1);
  expect(next.bounds.y).toBeCloseTo(30 + height + 8, 1);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(height, 1);
  const leading = Math.max(0, baseline - Math.max(pt, pic));
  expect(text.inlineRow?.firstLineLeadingPt).toBeCloseTo(leading, 1);
  expect(via.pages[0].elements[0].firstLineLeadingPt).toBeCloseTo(leading, 1);
  expect(word.match(new RegExp('w:line="' + line + '" w:lineRule="auto"', "g"))).toHaveLength(3);
});

it.each([
  ["맑은 고딕", 12, 24.21],
  ["Arial", 24, 26.97],
] as const)("includes %s inline ascent and descent in automatic table rows", async (font, pic, height) => {
  const { direct, via } = await roundtrip(await pictureRows(font, 14, pic, 240, true));
  for (const page of [direct.pages[0], via.pages[0]]) {
    const table = page.elements[0].tableData!;
    expect(table.rowHeightsPt).toHaveLength(3);
    expect(table.rowHeightsPt?.[0]).toBeCloseTo(height + 8, 1);
    expect(table.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.totalHeightPt).toBeCloseTo(height, 1);
  }
});

it.each([
  [90, [2, 1]],
  [94, [3]],
] as const)("fits the last picture without requiring the expanded gap below it on a %ipt page", async (space, counts) => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 12, 320));
  const body = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", body.replace('w:bottom="600"', 'w:bottom="' + (460 - space) * 20 + '"'));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(direct.pages.map(p => p.elements.filter(e => e.type === "image").length)).toEqual(counts);
  expect(via.pages.map(p => p.elements.flatMap(e => e.textRuns ?? []).filter(r => r.inlinePicture).length)).toEqual(counts);
});

it("keeps an entire drawing inside a compressed line box", async () => {
  const { direct, via } = await roundtrip(await pictureRows("Arial", 12, 24, 180));
  const [first, image, , second] = direct.pages[0].elements;
  expect(image.bounds.height).toBe(24);
  expect(image.bounds.y + 24).toBeLessThanOrEqual(first.bounds.y + first.bounds.height);
  expect(second.bounds.y).toBeGreaterThanOrEqual(image.bounds.y + 24 + 8);
  expect(via.pages[0].elements[0].bounds.height).toBeGreaterThanOrEqual(24);
});

it("keeps the measured descent below a Courier New picture", async () => {
  const { direct, via } = await roundtrip(await pictureRows("Courier New", 12, 16, 240));
  expect(direct.pages[0].elements[3].bounds.y).toBeCloseTo(30 + 16 + 3.6 + 8, 1);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(19.6, 1);
});

it("does not estimate picture offsets for unknown fonts or soft wraps", async () => {
  const input = await pictureRows("Unknown typeface", 12, 16, 240);
  const { via } = await roundtrip(input);
  expect(via.pages[0].elements[0].firstLineLeadingPt).toBeUndefined();
  const pkg = await JSZip.loadAsync(await makeInlineWrapReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", xml.replaceAll('w:line="440" w:lineRule="exact"', 'w:line="240" w:lineRule="auto"'));
  const wrapped = await pkg.generateAsync({ type: "nodebuffer" });
  const output = await roundtrip(wrapped);
  expect(output.word.match(/<wp:inline\b/g)).toHaveLength(6);
  expect(output.section.match(/<hp:pic\b/g)).toHaveLength(6);
  expect((await offsets(input)).every(r => r.offset?.every(v => v === 0))).toBe(true);
  const spans = await offsets(wrapped);
  for (const prefix of ["The registration", "Before sending", "check the list"]) {
    expect(spans.find(s => s.text.startsWith(prefix))?.offset).toEqual([0, 0]);
  }
  // One short paragraph in the same document still fits beside its icon.
  expect(spans.find(s => s.text.startsWith("Fill in the list"))?.offset).toEqual([15, 15]);
});

it.each([
  ["Calibri", 27.22],
  ["Helvetica", 26.76],
] as const)("keeps the %s descent below a tall picture", async (face, pitch) => {
  const { direct, via } = await roundtrip(await pictureRows(face, 12, 24, 240));
  expect(direct.pages[0].elements[3].bounds.y).toBeCloseTo(30 + pitch + 8, 1);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(pitch, 1);
});

it.each([
  ["맑은 고딕", 14, 12, 240],
  ["맑은 고딕", 12, 16, 240],
  ["Calibri", 18, 22, 320],
] as const)("keeps the HWPX Y and height of %s %ipt rows with %ipt pictures at %i spacing", async (font, pt, pic, spacing) => {
  const { hwpx } = await roundtrip(await pictureRows(font, pt, pic, spacing));
  const boxes = await Promise.all(hwpx.map(async bytes => {
    const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    // Nested pictures have their own size and a zero offset inside the row.
    const rows = xml.replace(/<hp:pic\b[\s\S]*?<\/hp:pic>/g, "");
    return Array.from(rows.matchAll(/<hp:rect\b[\s\S]*?<\/hp:rect>/g), ([rect]) => [
      Number(rect.match(/<hp:pos\b[^>]*vertOffset="(-?\d+)"/)![1]),
      Number(rect.match(/<hp:sz\b[^>]*height="(\d+)"/)![1]),
    ]);
  }));
  expect(boxes[0]).toHaveLength(3);
  expect(boxes[0][0][0]).toBe(3000);
  expect(boxes[1]).toEqual(boxes[0]);
});

it("retains the independent boxes for a taller suffix when the typeface cannot be measured", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("Missing font", 12, 16, 240));
  const body = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", body.replace(/(<w:color w:val="B71212"\/><w:sz w:val=")24"/, (_, prefix) => prefix + '32"'));
  const { direct, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(direct.pages[0].elements[2].textRuns![0].fontSizePt).toBe(16);
  expect(direct.pages[0].elements[0].inlineRow).toBeUndefined();
  expect(word.match(/<wp:inline\b/g)).toHaveLength(2);
  expect(word.match(/<v:imagedata\b/g)).toHaveLength(1);
});

it("aligns both pictures on a shared baseline and keeps the intervening space", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 14, 12, 240));
  const body = await zip.file("word/document.xml")!.async("string");
  const space = '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕"/><w:sz w:val="28"/></w:rPr>' +
    '<w:t xml:space="preserve"> </w:t></w:r>';
  zip.file("word/document.xml", body.replace(/<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/,
    icon => icon + space + icon.replace('id="1"', 'id="99"').replaceAll('cy="152400"', 'cy="304800"')));
  const { direct, via, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const [first, second] = direct.pages[0].elements.filter(e => e.type === "image");
  expect(first.bounds.y + 12).toBe(second.bounds.y + 24);
  expect(via.pages[0].elements[0].textRuns!.map(r => r.inlinePicture?.heightPt ?? r.text)).toEqual(["Invoice 1048", 12, " ", 24, " End"]);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(24 + 14 * (495 + 0.15 * 2724) / 2048, 1);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(4);
});

it.each([
  ["맑은 고딕", 240, 20.75, false],
  ["맑은 고딕", 320, 27.67, true],
  ["나눔고딕", 320, 23.92, false],
  ["Apple SD Gothic Neo", 320, 24.96, true],
] as const)("measures both soft lines in %s at %i Word units, including the line without a picture", async (face, spacing, step, later) => {
  for (const table of [false, true]) {
    const zip = await JSZip.loadAsync(await pictureRows(face, 12, 8, spacing, table));
    const xml = await zip.file("word/document.xml")!.async("string");
    const label = "일정".repeat(later ? 19 : 9);
    const details = " 확인".repeat(later ? 4 : 10);
    zip.file("word/document.xml", xml.replace(/(<w:t xml:space="preserve">)([^<]+)<\/w:t>/g,
      (_, prefix, text) => prefix + (text === " End" ? details : label) + "</w:t>"));
    const { direct, via, word, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(word.match(/<wp:inline\b/g)).toHaveLength(3);
    expect(word).not.toContain("<w:br");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    if (table) {
      for (const doc of [direct, via]) {
        const data = doc.pages[0].elements[0].tableData!;
        expect(data.cells[0][0].paragraphLayouts![0].autoLines?.count).toBe(2);
        expect(data.rowHeightsPt?.[0]).toBeCloseTo(step * 2 + 8, 1);
      }
    } else {
      const pictures = direct.pages[0].elements.filter(e => e.type === "image");
      expect(pictures[1].bounds.y - pictures[0].bounds.y).toBeCloseTo(step * 2 + 8, 1);
      const elements = via.pages[0].elements;
      expect(elements).toHaveLength(3);
      expect(elements[0].bounds.height).toBeCloseTo(step * 2, 1);
      expect(elements[0].textRuns!.map(r => r.text).join("")).toBe(label + details);
      for (const doc of [direct, via]) {
        const run = doc.pages[0].elements.flatMap(e => e.textRuns ?? []).find(r => r.text.includes("일정"));
        expect(run?.hwpxHangulRatioPct).toBe(face === "맑은 고딕" ? 103 : undefined);
      }
    }
  }
});

it("accounts for spaces when a Korean phrase and its picture flow onto the next line", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 8, 320));
  const xml = await zip.file("word/document.xml")!.async("string");
  const phrase = "신청 내역과 담당 부서 확인 후 사업장 담당자 연락처와 접수 번호를 안내";
  zip.file("word/document.xml", xml.replace("Invoice 1048", phrase));
  const { direct, via, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    const text = doc.pages[0].elements.flatMap(e => e.textRuns ?? []).filter(r => /[가-힣]/u.test(r.text));
    expect(text.map(r => r.text).join("")).toBe(phrase);
    expect(text.every(r => r.hwpxHangulRatioPct === 105)).toBe(true);
  }
  expect(word).not.toContain("<w:br");
});

it("places pictures after proportional Calibri text, preserving both wide and narrow glyphs", async () => {
  const { direct } = await roundtrip(await pictureRows("Calibri", 12, 8, 240));
  const images = direct.pages[0].elements.filter(e => e.type === "image");
  // Word's 12pt advances for Invoice 1048, six i's and six l's, and WWW MMM.
  for (const [index, width] of [61.92, 35.76, 65.52].entries()) {
    expect(images[index].bounds.x).toBeCloseTo(30 + width, 1);
  }
});

it.each([false, true])("fits a Calibri sentence beside an editable picture in one line (table=%s)", async table => {
  const zip = await JSZip.loadAsync(await pictureRows("Calibri", 12, 8, 240, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  const first = "Please check the delivery address and confirm ";
  zip.file("word/document.xml", xml.replace("Invoice 1048", first).replace(" End", " the date."));
  const { direct, via, word, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<wp:inline\b/g)).toHaveLength(3);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
  expect(word).not.toContain("<w:br");
  for (const doc of [direct, via]) {
    const item = doc.pages[0].elements[0];
    if (table) {
      const data = item.tableData!;
      expect(data.cells[0][0].paragraphLayouts![0].autoLines?.count).toBe(1);
      expect(data.rowHeightsPt![0]).toBeCloseTo(22.65, 1);
    } else {
      expect(item.bounds.height).toBeCloseTo(14.65, 1);
      const next = doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text.includes("iiiiii")));
      expect(next!.bounds.y - item.bounds.y).toBeCloseTo(22.65, 1);
    }
  }
});

it("uses the bold Calibri advances without changing script fallback or list tabs", () => {
  const run = { fontFamily: " Calibri ", fontSizePt: 12, fontWeight: 700, text: "WWW MMM " };
  expect(wordTextWidth([run])).toBeCloseTo(69.52, 1);
  expect(wordTextWidth([{ ...run, listTabWidthPt: 18 }])).toBeCloseTo(84.80, 1);
  expect(wordTextWidth([{ ...run, text: "한字" }])).toBeCloseTo(24.48);
  expect(wordTextWidth([{ ...run, text: "한", eastAsiaFontFamily: "맑은 고딕" }])).toBeCloseTo(12);
  expect(wordTextWidth([{ ...run, text: "ß", highAnsiFontFamily: "Courier" }])).toBeCloseTo(7.2);
});

it.each([false, true])("protects a line of capitals beside a picture in a Calibri report (table=%s)", async table => {
  const zip = await JSZip.loadAsync(await pictureRows("Calibri", 12, 8, 240, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  // The capitals fit in the 360pt body with the substitute, but the
  // additional 12pt icon would send it to a second line.
  const caps = "WWW MMM ".repeat(4) + "MMMMMM ";
  const phrase = "Please check the delivery address and confirm ";
  const input = xml.replace(" End", "end").replace("Invoice 1048", caps).replace("iiiiii llllll", phrase)
    .replace("WWW MMM</w:t>", phrase + "</w:t>").replaceAll("<w:rPr>", "<w:rPr><w:b/>");
  zip.file("word/document.xml", input);
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  for (const result of [direct, via]) {
    const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
    expect(await pkg.file("Contents/header.xml")!.async("string")).not.toContain("substFont");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    expect(section).toContain(caps);
  }
});

it.each([
  ["맑은 고딕", 27.67, 36.21],
  ["나눔고딕", 23.92, 34.81],
] as const)("reserves only the %s line that actually carries a tall picture", async (face, plain, raised) => {
  for (const table of [false, true]) for (const later of [false, true]) {
    const zip = await JSZip.loadAsync(await pictureRows(face, 12, 24, 320, table));
    const xml = await zip.file("word/document.xml")!.async("string");
    const prefix = "일정".repeat(later ? 19 : 9);
    const suffix = " 확인".repeat(later ? 4 : 10);
    zip.file("word/document.xml", xml.replace(/(<w:t xml:space="preserve">)([^<]+)<\/w:t>/g,
      (_, tag, text) => tag + (text === " End" ? suffix : prefix) + "</w:t>"));
    const { direct, via, word, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(word.match(/<wp:inline\b/g)).toHaveLength(3);
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    expect(word).not.toContain("<w:br");
    if (table) {
      for (const page of [direct.pages[0], via.pages[0]]) {
        const data = page.elements[0].tableData!;
        const lines = data.cells[0][0].paragraphLayouts![0].autoLines!;
        expect(lines.count).toBe(2);
        expect(lines.heightPt).toBeCloseTo(later ? raised : plain, 1);
        expect(lines.metrics!.totalHeightPt).toBeCloseTo(plain + raised, 1);
        expect(data.rowHeightsPt![0]).toBeCloseTo(plain + raised + 8, 1);
      }
    } else {
      const items = direct.pages[0].elements;
      const pictures = items.filter(e => e.type === "image");
      expect(pictures[0].bounds.y).toBeCloseTo(30 + (later ? plain : 0), 1);
      expect(pictures[1].bounds.y - pictures[0].bounds.y).toBeCloseTo(plain + raised + 8, 1);
      const box = via.pages[0].elements[0];
      expect(box.bounds.height).toBeCloseTo(plain + raised, 1);
      expect(box.textRuns!.map(r => r.text).join("")).toBe(prefix + suffix);
      expect(box.autoLineSpacingPct).toEqual(items[0].autoLineSpacingPct);
    }
  }
});

it("keeps an inline image on the first line when Korean spaces fit the remaining width", async () => {
  const phrase = "신청 내역과 담당 부서 확인 후 사업장 담당자 연락처와 접수 번호를 안내";
  const face = "Apple SD Gothic Neo";
  const zip = await JSZip.loadAsync(await pictureRows(face, 12, 24, 320));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("Invoice 1048", phrase).replace(" End", " 다음 주까지 확인"));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const first = direct.pages[0].elements.find(e => e.type === "image")!;
  expect(first.bounds.y).toBe(30);
  expect(first.bounds.x).toBeCloseTo(365.74, 1);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(60.96, 1);
});

it.each([false, true])("measures a tall picture on any of three soft lines (table=%s)", async table => {
  for (const [line, words] of [7, 22, 37].entries()) {
    const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, 320, table));
    const xml = await zip.file("word/document.xml")!.async("string");
    const prefix = "일정".repeat(words);
    const suffix = "확인".repeat(40 - words);
    zip.file("word/document.xml", xml.replace(/(<w:t xml:space="preserve">)([^<]+)<\/w:t>/g,
      (_, tag, text) => tag + (text === " End" ? suffix : prefix) + "</w:t>"));
    const { direct, via, word, section, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(word.match(/<wp:inline\b/g)).toHaveLength(3);
    expect(word).not.toContain("<w:br");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    expect(word.match(/w:line="320" w:lineRule="auto"/g)).toHaveLength(3);
    // Viewer reads a gap in half-HWPUNITs. The leading changes when
    // the picture sits at either end of the paragraph.
    const gap = [2866, 2788, 3056][line];
    for (const buffer of hwpx) {
      const header = await (await JSZip.loadAsync(buffer)).file("Contents/header.xml")!.async("string");
      expect(header).toContain('<hh:lineSpacing type="BETWEEN_LINES" value="' + gap + '" unit="HWPUNIT"/>');
    }
    const total = 2 * 27.67 + 36.21;
    if (table) {
      for (const doc of [direct, via]) {
        const data = doc.pages[0].elements[0].tableData!;
        expect(data.rowHeightsPt![0]).toBeCloseTo(total + 8, 1);
        const lines = data.cells[0][0].paragraphLayouts![0].autoLines!;
        expect(lines.count).toBe(3);
        expect(lines.heightPt).toBeCloseTo(line === 2 ? 36.21 : 27.67, 1);
        expect(lines.metrics!.totalHeightPt).toBeCloseTo(total, 1);
      }
    } else {
      const pictures = direct.pages[0].elements.filter(e => e.type === "image");
      expect(pictures[0].bounds.y).toBeCloseTo(30 + line * 27.67, 1);
      expect(pictures[1].bounds.y - pictures[0].bounds.y).toBeCloseTo(total + 8, 1);
      const box = via.pages[0].elements[0];
      expect(box.bounds.height).toBeCloseTo(total, 1);
      expect(box.textRuns!.map(r => r.text).join("")).toBe(prefix + suffix);
      expect(box.autoLineSpacingPct).toEqual(direct.pages[0].elements[0].autoLineSpacingPct);
    }
  }
});

it.each([true, false])("uses only the tallest picture on each soft line (together=%s)", async together => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 20, 320));
  const xml = await zip.file("word/document.xml")!.async("string");
  const between = "회신".repeat(together ? 1 : 15);
  const run = '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕"/><w:sz w:val="24"/></w:rPr><w:t>' + between + '</w:t></w:r>';
  const input = xml.replace("Invoice 1048", "일정".repeat(5)).replace(" End", "확인".repeat(together ? 32 : 18));
  zip.file("word/document.xml", input.replace(/<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/,
    icon => icon + run + icon.replace('id="1"', 'id="99"').replaceAll('cy="254000"', 'cy="355600"')));
  const { direct, via, word, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const [first, second] = direct.pages[0].elements.filter(e => e.type === "image");
  expect(first.bounds.y).toBeCloseTo(together ? 38 : 30, 1);
  expect(second.bounds.y).toBeCloseTo(together ? 30 : 30 + 32.21, 1);
  const box = via.pages[0].elements[0];
  expect(box.bounds.height).toBeCloseTo((together ? 27.67 : 32.21) + 40.21 + 27.67, 1);
  expect(box.textRuns!.filter(r => r.inlinePicture).map(r => r.inlinePicture!.heightPt)).toEqual([20, 28]);
  expect(word).not.toContain("<w:br");
  expect(section.match(/<hp:pic\b/g)).toHaveLength(4);
});

it("retains a normal pitch when a small icon wraps onto its own line", () => {
  const text = { fontFamily: "맑은 고딕", fontSizePt: 12, text: "일정".repeat(15) };
  const runs = [text, { ...text, text: "\uFFFC", inlinePicture: { imageRef: "icon", widthPt: 12, heightPt: 8 } }];
  const lines = wordTextLines(runs, 360);
  expect(lines).toHaveLength(2);
  expect(wordPictureLine(runs, 8, 160, lines)?.autoLines.metrics.totalHeightPt).toBeCloseTo(55.33, 1);
});

it.each([
  [180, 15.56, 24.11],
  [216, 18.67, 27.22],
] as const)("preserves the compressed Word multiple %i across tall and ordinary lines", async (spacing, plain, tall) => {
  for (const table of [false, true]) {
    const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, spacing, table));
    const xml = await zip.file("word/document.xml")!.async("string");
    const prefix = "일정".repeat(22);
    const suffix = "접수".repeat(18);
    zip.file("word/document.xml", xml.replace(/(<w:t xml:space="preserve">)([^<]+)<\/w:t>/g,
      (_, tag, text) => tag + (text === " End" ? suffix : prefix) + "</w:t>"));
    const { direct, via, word, section } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(word).toContain('w:line="' + spacing + '" w:lineRule="auto"');
    expect(word).not.toContain("<w:br");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    const height = 2 * plain + tall;
    if (table) {
      for (const doc of [direct, via]) {
        const data = doc.pages[0].elements[0].tableData!;
        expect(data.rowHeightsPt![0]).toBeCloseTo(height + 8, 1);
        expect(data.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.totalHeightPt).toBeCloseTo(height, 1);
      }
    } else {
      const pictures = direct.pages[0].elements.filter(e => e.type === "image");
      expect(pictures[1].bounds.y - pictures[0].bounds.y).toBeCloseTo(height + 8, 1);
      const box = via.pages[0].elements[0];
      expect(box.bounds.height).toBeCloseTo(height, 1);
      expect(box.textRuns!.map(r => r.text).join("")).toBe(prefix + suffix);
      expect(box.textRuns!.find(r => r.inlinePicture)?.inlinePicture?.heightPt).toBe(24);
    }
  }
});

it("raises a compressed last-line picture without changing its physical size", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, 180));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("Invoice 1048", "일정".repeat(19)).replace(" End", "회신".repeat(5)));
  const { direct, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(direct.pages[0].elements[0].inlineRow?.firstLineLeadingPt).toBeCloseTo(0.225, 2);
  expect(via.pages[0].elements[0].bounds.height).toBeCloseTo(39.67, 2);
  expect(via.pages[0].elements[0].textRuns!.find(r => r.inlinePicture)?.inlinePicture?.heightPt).toBe(24);
  for (const buffer of hwpx) {
    const header = await (await JSZip.loadAsync(buffer)).file("Contents/header.xml")!.async("string");
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="111" unit="PERCENT"/>');
  }
});

it("avoids estimating compressed wraps when the drawing no longer fits the line", () => {
  const text = { fontFamily: "맑은 고딕", fontSizePt: 12, text: "일정".repeat(19) };
  const image = { ...text, text: "\uFFFC", inlinePicture: { imageRef: "photo", widthPt: 12, heightPt: 24 } };
  const runs = [text, image, { ...text, text: "확인" }];
  const lines = wordTextLines(runs, 360);
  expect(lines).toHaveLength(2);
  expect(wordPictureLine(runs, 24, 90, lines)).toBeDefined();
  expect(wordPictureLine(runs, 24, 84, lines)).toBeUndefined();
});

async function mixedPictureRows(table: boolean, emphasisLine: number, picture: number) {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, picture, 320, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  // Keep the picture in the middle of the second visual line. The three
  // larger syllables take the same space as four ordinary syllables.
  const start = [6, 36, 66][emphasisLine];
  const text = "가".repeat(start) + "재검토" + "나".repeat(75 - start);
  const body = xml.replace(/<w:r>[\s\S]*?<\/w:r>/g, r => {
    if (!r.includes("<w:t ")) return r;
    const span = r.includes(" End") ? text.slice(44) : text.slice(0, 44);
    return span.split(/(재검토)/).filter(Boolean).map(part => {
      const run = r.replace(/(<w:t [^>]*>)[^<]*/, "$1" + part);
      return part === "재검토" ? run.replaceAll('w:val="24"', 'w:val="32"') : run;
    }).join("");
  });
  zip.file("word/document.xml", body);
  return { text, ...await roundtrip(await zip.generateAsync({ type: "nodebuffer" })) };
}

it.each([false, true])("measures the large word only on its own picture paragraph line (table=%s)", async table => {
  for (const line of [0, 1, 2]) {
    const { text, direct, via, word, section } = await mixedPictureRows(table, line, 24);
    const plain = 27.666;
    const large = 36.888;
    // Add the descent and one third of the single pitch for the
    // largest font actually sharing the drawing's baseline.
    const pt = line === 1 ? 16 : 12;
    const raised = 24 + pt * (495 + 0.15 * 2724 + 1.3 * 2724 / 3) / 2048;
    const total = plain + raised + (line === 1 ? plain : large);
    expect(word).not.toContain("<w:br");
    expect(word.match(/<wp:inline\b/g)).toHaveLength(3);
    expect(section.match(/<hp:pic\b/g)).toHaveLength(3);
    if (table) {
      for (const doc of [direct, via]) {
        const data = doc.pages[0].elements[0].tableData!;
        const auto = data.cells[0][0].paragraphLayouts![0].autoLines!;
        expect(data.rowHeightsPt![0]).toBeCloseTo(total + 8, 1);
        expect(auto.count).toBe(3);
        expect(auto.heightPt).toBeCloseTo(line === 2 ? large : plain, 1);
        expect(auto.metrics!.totalHeightPt).toBeCloseTo(total, 1);
      }
    } else {
      const images = direct.pages[0].elements.filter(e => e.type === "image");
      expect(images[0].bounds.y).toBeCloseTo(30 + (line === 0 ? large : plain), 1);
      expect(images[1].bounds.y - images[0].bounds.y).toBeCloseTo(total + 8, 1);
      const box = via.pages[0].elements[0];
      expect(box.bounds.height).toBeCloseTo(total, 1);
      expect(box.textRuns!.map(r => r.text).join("")).toBe(text);
      expect(box.textRuns!.find(r => r.text === "재검토")?.fontSizePt).toBe(16);
      expect(box.autoLineGapPt).toBeCloseTo(direct.pages[0].elements[0].autoLineGapPt!);
    }
  }
});

it("uses the larger text ascent for a small icon on a shared soft line", async () => {
  const { direct, via } = await mixedPictureRows(false, 1, 8);
  const picture = direct.pages[0].elements.find(e => e.type === "image")!;
  expect(picture.bounds.y).toBeCloseTo(30 + 27.666 + 20.606 - 8, 1);
  const box = via.pages[0].elements[0];
  expect(box.bounds.height).toBeCloseTo(27.666 * 2 + 36.888, 1);
  expect(box.autoLineSpacingPct).toEqual([231]);
  expect(box.autoLineGapPt).toBeUndefined();
});

it("still measures an Arial icon as high as its em beside a taller drawing on another line", () => {
  const text = { fontFamily: "Arial", fontSizePt: 12, text: "Order " };
  const picture = (heightPt: number) => ({ ...text, text: "\uFFFC",
    inlinePicture: { imageRef: "image", widthPt: 12, heightPt } });
  const runs = [text, picture(12), text, picture(24)];
  const lines = wordTextLines(runs, 56);
  expect(lines).toHaveLength(2);
  const layout = wordPictureLine(runs, 24, 160, lines);
  expect(layout?.boxes.map(box => box.baseline)).toEqual([12, 24]);
});

it("balances the middle picture against both ends of a mixed-height paragraph", async () => {
  const { direct, via } = await mixedPictureRows(false, 0, 24);
  const first = direct.pages[0].elements[0];
  const inset = first.inlineRow!.firstLineLeadingPt!;
  const middle = inset + 16 + first.autoLineGapPt!;
  const last = middle + 24 + first.autoLineGapPt!;
  // Viewer can use only one interline gap for all three editable lines.
  // Keep the middle picture and the two text tops within 1.5pt of Word.
  const target = [5.83 - 3.6, 36.888, 36.888 + 36.21 + 4.37 - 3.6];
  for (const [i, y] of [inset, middle, last].entries()) {
    expect(Math.abs(target[i] - y)).toBeLessThan(1.5);
  }
  expect(via.pages[0].elements[0].firstLineLeadingPt).toBeCloseTo(inset, 2);
});

it.each([false, true])("allows a picture to start the next line after a Korean word (table=%s)", async table => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, 320, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  // The first two rows share the same line heights. Only the first
  // picture begins a new line immediately after a Hangul syllable.
  const prefix = "신청 확인" + "가".repeat(table ? 22 : 23) + " 안내";
  const rows = [prefix, prefix + " ", prefix + "문자"];
  let i = 0;
  zip.file("word/document.xml", xml.replace(/(<w:t xml:space="preserve">)([^<]+)<\/w:t>/g,
    (_, start, text) => start + (text === " End" ? " 확인" : rows[i++]) + "</w:t>"));
  const { word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word).not.toContain("<w:br");
  for (const buffer of hwpx) {
    const out = await JSZip.loadAsync(buffer);
    const section = await out.file("Contents/section0.xml")!.async("string");
    const header = await out.file("Contents/header.xml")!.async("string");
    const modes = new Map([...header.matchAll(/<hh:paraPr id="(\d+)"[^>]*>[\s\S]*?breakNonLatinWord="(\w+)"/g)]
      .map(m => [m[1], m[2]]));
    const paras = [...section.matchAll(/<hp:p [^>]*paraPrIDRef="(\d+)"[^>]*>(?:(?!<hp:p )[\s\S])*?<hp:pic /g)];
    expect(paras.map(m => modes.get(m[1]))).toEqual(["KEEP_WORD", "BREAK_WORD", "BREAK_WORD"]);
    expect(section).not.toContain("<hp:lineBreak");
    expect(section.match(/<hp:pic /g)).toHaveLength(3);
  }
});

it("limits the Korean picture wrap rule to a single soft break on the same page", () => {
  const text = { fontFamily: "맑은 고딕", fontSizePt: 12, text: "신청 확인" + "가".repeat(23) + " 안내" };
  const image = { ...text, text: "\uFFFC", inlinePicture: { imageRef: "photo", widthPt: 12, heightPt: 24 } };
  const runs = [text, image, { ...text, text: " " + "가".repeat(25) + " 신청확인주소 " + "나".repeat(26) }];
  const lines = wordTextLines(runs, 360);
  // Word moves 신청확인주소 to its own line. Permitting mid-word
  // breaks would instead split this word and fill just three lines.
  expect(lines).toHaveLength(4);
  expect(lines[1].start).toBe(text.text.length);
  const story = runs.map(run => run.text).join("");
  expect(story.slice(lines[2].start, lines[2].end)).toBe("신청확인주소 ");
  const measured = wordPictureLine(runs, 24, 160, lines)!;
  // With additional wraps, changing the entire paragraph can split
  // 신청확인주소 in the middle, even when Word keeps it together.
  expect(measured.autoLines.metrics.breakBeforePicture).toBeUndefined();
  expect(measured.pageMetrics(0, 2).breakBeforePicture).toBe(true);
  expect(measured.pageMetrics(0, 1).breakBeforePicture).toBeUndefined();
  expect(measured.pageMetrics(1, 3).breakBeforePicture).toBeUndefined();
});

it.each([false, true])("preserves picture spacing when Word saves punctuation as its own run (table=%s)", async table => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, 320, table));
  const xml = await zip.file("word/document.xml")!.async("string");
  const output = async (split: boolean) => {
    const body = xml.replace(/<w:r>[\s\S]*?<\/w:r>/g, r => {
      if (!r.includes("<w:t ")) return r;
      const text = (s: string) => r.replace(/(<w:t [^>]*>)[^<]*/, "$1" + s);
      if (r.includes(" End")) return text("문의".repeat(17));
      return text("신청").replaceAll('w:val="24"', 'w:val="32"') +
        text("내역".repeat(18) + (split ? "" : ". ")) + (split ? text(". ") : "") + text("변경");
    });
    zip.file("word/document.xml", body);
    return roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  };
  const joined = await output(false);
  const saved = await output(true);
  for (const route of ["direct", "via"] as const) {
    const layout = (doc: typeof joined.direct) => {
      const first = doc.pages[0].elements[0];
      return table ? first.tableData!.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.gapPt : first.autoLineGapPt;
    };
    const expected = layout(joined[route]);
    expect(expected).toBeGreaterThan(0);
    expect(layout(saved[route])).toBeCloseTo(expected!, 4);
  }
  expect(saved.word.match(/<wp:inline\b/g)).toHaveLength(3);
  expect(saved.section.match(/<hp:pic\b/g)).toHaveLength(3);
});

it("measures Korean words across runs with first-line indents and preserves UTF-16 offsets", () => {
  const font = { fontFamily: "맑은 고딕", fontSizePt: 12 };
  const text = ["접수  ", "확인", "하세요", " 일정\n", "다음🌱"];
  const runs = text.map((s, i) => ({ ...font, text: s, fontSizePt: i === 2 ? 16 : 12 }));
  const content = text.join("");
  const lines = wordTextLines(runs, 80, 65);
  expect(lines.map(l => content.slice(l.start, l.end))).toEqual(["접수  ", "확인하세요 ", "일정", "다음🌱"]);
  expect(lines.map(l => l.height)).toEqual([14.4, 19.2, 14.4, 14.4]);
  const long = "접수 " + "신청".repeat(7);
  const split = wordTextLines([{ ...font, text: long }], 72);
  expect(split[0].end).toBe(6);
});

it("retains syllable wrapping when the only Korean text follows an inline drawing", async () => {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, 320));
  const xml = await zip.file("word/document.xml")!.async("string");
  const tail = " 결제 내역을 조회하시려면 접수 번호를 입력하시고 확인을 눌러 주십시오.";
  zip.file("word/document.xml", xml.replaceAll("<w:pPr>", '<w:pPr><w:wordWrap w:val="off"/>')
    .replaceAll(" End", tail));
  const { word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:wordWrap w:val="0"/g)).toHaveLength(3);
  expect(word).not.toContain("<w:br");
  for (const out of hwpx) {
    const header = await (await JSZip.loadAsync(out)).file("Contents/header.xml")!.async("string");
    expect(header).toContain('breakNonLatinWord="KEEP_WORD"');
  }
});

async function manualPictureReport(before: string, after: string, spacing = 240, pageHeight = 9800) {
  const zip = await JSZip.loadAsync(await pictureRows("맑은 고딕", 12, 24, spacing));
  const xml = await zip.file("word/document.xml")!.async("string");
  const line = (text: string) => text.replaceAll("\n", "</w:t><w:br/><w:t>");
  const para = xml.match(/<w:p>[\s\S]*?<\/w:p>/)![0]
    .replace("Invoice 1048", line(before)).replace(" End", line(after));
  const next = '<w:p><w:r><w:t>Next</w:t></w:r></w:p>';
  zip.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?(?=<w:sectPr>)/, "<w:body>" + para + next)
    .replace('w:h="9800"', 'w:h="' + pageHeight + '"'));
  return zip.generateAsync({ type: "nodebuffer" });
}

it.each([
  ["입장", "안내\n확인", 240, 50.04],
  ["안내\n입장", "확인", 240, 50.04],
  ["일정\n입장", "안내\n확인", 300, 86.36],
  ["입장", "안내\n\n확인", 240, 70.79],
  ["\n입장", "안내", 240, 50.04],
] as const)("measures text-only lines around a picture in %s / %s at %i twips", async (before, after, pct, height) => {
  const { direct, via } = await roundtrip(await manualPictureReport(before, after, pct));
  for (const doc of [direct, via]) {
    const next = doc.pages[0].elements.at(-1)!;
    expect(next.textRuns![0].text).toBe("Next");
    expect(next.bounds.y).toBeCloseTo(30 + height + 8, 1);
  }
});

it.each([
  ["입장", "안내\n확인", 0],
  ["안내\n입장", "확인", 4.37],
  ["일정\n입장", "안내\n확인", 4.37],
] as const)("retains the editable manual lines in %s / %s through Word and HWPX", async (before, after, leading) => {
  const { word, via, hwpx } = await roundtrip(await manualPictureReport(before, after));
  const expected = before + "#" + after;
  const lines = expected.split("\n");
  expect(word.match(/<w:br\b/g)).toHaveLength(lines.length - 1);
  expect(word.match(/<w:txbxContent>/g)).toHaveLength(2);
  const box = via.pages[0].elements[0];
  expect(box.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")).toBe(expected);
  expect(box.firstLineLeadingPt).toBeCloseTo(leading, 1);
  expect(box.autoLineSpacingPct).toHaveLength(lines.length);
  for (const pkg of hwpx) {
    const xml = await (await JSZip.loadAsync(pkg)).file("Contents/section0.xml")!.async("string");
    const shape = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    expect(shape.match(/<hp:p\b/g)).toHaveLength(lines.length);
    expect(shape.match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it.each([
  ["\tXYZ\nAB\t", "", 8],
  ["AB\t", "\n\tXYZ", 8],
  ["\tXYZ\nAB\t", "\n\tXYZ", 8],
  ["AB\t", "\n\tXYZ", 20],
] as const)("keeps a fixed-height picture paragraph editable across %s / %s with a %ipt image", async (before, after, height) => {
  const zip = await JSZip.loadAsync(await manualPictureReport(before, after));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace('w:line="240" w:lineRule="auto"', 'w:line="400" w:lineRule="exact"')
    .replaceAll('cy="304800"', 'cy="' + height * 12700 + '"')
    .replace("<w:pPr>", '<w:pPr><w:ind w:left="240" w:firstLine="120"/><w:tabs><w:tab w:val="right" w:pos="2000"/></w:tabs>')
    .replaceAll("\t", "</w:t><w:tab/><w:t>"));
  const { word, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const lines = (before + "#" + after).split("\n");
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
  expect(word.match(/<w:tab\/>/g)).toHaveLength(lines.length);
  if (height === 20) {
    // The tall picture and the text-only line need different leading.
    expect(word.match(/<w:txbxContent>/g)).toHaveLength(3);
    return;
  }
  expect(word.match(/<w:br\b/g)).toHaveLength(lines.length - 1);
  expect(word.match(/<w:tabs>/g)).toHaveLength(1);
  const [box, next] = via.pages[0].elements;
  expect(box.bounds.height).toBe(20 * lines.length);
  expect(next.bounds.y).toBe(box.bounds.y + box.bounds.height + 8); // 160 twips after the paragraph.
  const widths = await Promise.all(hwpx.map(async buffer => {
    const section = await (await JSZip.loadAsync(buffer)).file("Contents/section0.xml")!.async("string");
    const first = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    expect(first.match(/<hp:p\b/g)).toHaveLength(lines.length);
    expect(first.match(/<hp:pic\b/g)).toHaveLength(1);
    return Array.from(first.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
  }));
  expect(widths[0]).toHaveLength(lines.length);
  expect(widths[1]).toEqual(widths[0]);
});

it("retains a Korean wrapping override when the first manual line has only Latin letters", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("First ", " End\n본인 확인"));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>'));
  const { word, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word).toContain('<w:wordWrap w:val="0"/>');
  expect(via.pages[0].elements[0].breakHangulWords).toBe(true);
});

it("uses the whole soft wrap to space a mixed-size manual line next to a drawing", async () => {
  const prefix = "가".repeat(29) + " ";
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", "안내\n" + prefix));
  const xml = await zip.file("word/document.xml")!.async("string");
  const tail = '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/>' +
    '<w:sz w:val="36"/></w:rPr><w:t>본인 확인</w:t></w:r>';
  zip.file("word/document.xml", xml.replace("</w:p>", tail + "</w:p>"));
  const { hwpx, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const row = via.pages[0].elements.find(e => e.textRuns?.some(r => r.text.includes("본인")));
  expect(row!.autoLineSpacingPct).toEqual([140, 191]);
  for (const pkg of hwpx) {
    const header = await (await JSZip.loadAsync(pkg)).file("Contents/header.xml")!.async("string");
    expect(header).toMatch(/<hh:lineSpacing\b[^>]*value="191"/);
  }
});

it("uses the paragraph mark for the empty line after a final manual break", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", "안내\n"));
  const xml = await zip.file("word/document.xml")!.async("string");
  const mark = '<w:rPr><w:rFonts w:ascii="맑은 고딕"/><w:sz w:val="32"/></w:rPr>';
  zip.file("word/document.xml", xml.replace("</w:pPr>", mark + "</w:pPr>"));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements.at(-1)!.bounds.y).toBeCloseTo(30 + 29.295 + 27.666 + 8, 1);
  }
});

it("consumes only the manual break at the page boundary, leaving one editable box on each page", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("첫째", "안내\n둘째\n셋째\n넷째", 240, 2600));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replaceAll("<w:br/>", "<w:cr/>"));
  const { word, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g)).toHaveLength(2);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
  expect(via.pages.slice(0, 2).map(p => p.elements[0].textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")))
    .toEqual(["첫째#안내\n둘째", "셋째\n넷째"]);
  for (const pkg of hwpx) {
    const section = await (await JSZip.loadAsync(pkg)).file("Contents/section0.xml")!.async("string");
    const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!;
    expect(boxes.slice(0, 2).map(b => b.match(/<hp:p\b/g)?.length)).toEqual([2, 2]);
  }
});

it("keeps adjacent text-only lines distinct after an automatic header picture", async () => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const header = zip.file(/^word\/header\d+\.xml$/)[0];
  const xml = (await header.async("string"))
    .replace('w:line="480" w:lineRule="exact"', 'w:line="240" w:lineRule="auto"')
    .replace("</w:p>", '<w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="24"/></w:rPr>' +
      "<w:br/><w:t>First note</w:t><w:br/><w:t>Second note</w:t></w:r></w:p>");
  zip.file(header.name, xml);
  const { via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const notes = via.pages[0].elements.flatMap(e => e.textRuns?.map(r => r.text).join("").split("\n") ?? []);
  expect(notes.filter(t => t.endsWith("note"))).toEqual(["First note", "Second note"]);
});

it("restores implicit single spacing on a Word-saved inline box but leaves unrelated artwork alone", async () => {
  const pipe = new CanvasPipeline();
  const input = await pipe.convertDocxToHwpx(await manualPictureReport("입장", "안내\n확인"));
  const word = await new DocxCanvasRenderer().renderToBuffer(input.canvasDocument);
  const zip = await JSZip.loadAsync(word);
  // Word drops the redundant line setting both here and in the paragraph.
  const styles = await zip.file("word/styles.xml")!.async("string");
  zip.file("word/styles.xml", styles.replace(/<w:pPrDefault>[\s\S]*?<\/w:pPrDefault>/, "<w:pPrDefault/>"));
  const xml = (await zip.file("word/document.xml")!.async("string"))
    .replace('<v:rect id="s_0_0"', '<v:rect id="s_0_0" o:spid="_x0000_s1028"')
    .replace(/<w:spacing [^>]*w:line="240"[^>]*\/>/, "");
  for (const saved of [true, false]) {
    zip.file("word/document.xml", saved ? xml : xml.replace('alt="inline_0_0_0"', 'alt="Artwork"'));
    const via = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const box = via.canvasDocument.pages[0].elements[0];
    expect(box.autoLineSpacingPct).toEqual(saved ? [140, 173] : undefined);
    expect(box.textRuns![0].lineHeightRule).toBe(saved ? "auto" : undefined);
  }
});

it("uses the normal text spacing rule on a page without the paragraph's drawing", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("첫째", "안내\n둘째\n셋째\n넷째", 240, 2480));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replaceAll("맑은 고딕", "나눔고딕"));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  // NanumGothic 12pt has an automatic pitch of 149.5% at single spacing.
  const next = via.pages[1].elements[0];
  expect(next.textRuns!.map(r => r.text).join("")).toBe("셋째\n넷째");
  expect(next.autoLineSpacingPct).toEqual([150, 150]);
  expect(direct.pages[1].elements[0].autoLineSpacingPct).toEqual(next.autoLineSpacingPct);
});

const wrappedNote = "참가자 이름과 소속을 확인한 뒤 접수처에서 명찰과 자료를 받으시기 바랍니다.";
it("preserves word boundaries on both sides of an editable picture without widening its caption", async () => {
  const { direct, via, hwpx } = await roundtrip(await manualPictureReport(wrappedNote + "\n입장", " 안내\n" + wrappedNote));
  for (const doc of [direct, via]) {
    const runs = doc.pages[0].elements.flatMap(e => e.textRuns ?? []);
    for (const word of ["참가자", "받으시기"]) {
      expect(runs.filter(r => r.text.includes(word)).map(r => r.hwpxHangulRatioPct)).toEqual([104, 104]);
    }
    expect(runs.find(r => r.text.includes("입장"))!.hwpxHangulRatioPct).toBeUndefined();
  }
  for (const pkg of hwpx) {
    const header = await (await JSZip.loadAsync(pkg)).file("Contents/header.xml")!.async("string");
    expect(header).toContain('<hh:ratio hangul="104"');
  }
});

it.each([["", 2480], ["가 \n", 2680]] as const)("retains the soft wrap on a text-only page after %j", async (prefix, height) => {
  const { direct, via } = await roundtrip(await manualPictureReport(prefix + wrappedNote + "\n입장", " 안내\n문의", 240, height));
  for (const doc of [direct, via]) {
    const [text, picture] = doc.pages;
    const runs = text.elements.flatMap(e => e.textRuns ?? []);
    expect(runs.map(r => r.text).join("").replace("\n", "")).toBe(prefix.replace("\n", "") + wrappedNote);
    expect(runs.filter(r => r.text.trim()).every(r => r.hwpxHangulRatioPct === 104)).toBe(true);
    expect(picture.elements.flatMap(e => e.textRuns ?? []).every(r => !r.hwpxHangulRatioPct)).toBe(true);
  }
});

it.each([
  [wrappedNote + "\n입장", " 안내", [173, 122]],
  ["입장", " 안내\n" + wrappedNote, [140, 173]],
  [wrappedNote + "\n입장", " 안내\n" + wrappedNote, [173, 140, 173]],
] as const)("keeps automatic wraps editable on either side of a picture in %s / %s", async (before, after, spacing) => {
  const { direct, via, word, hwpx } = await roundtrip(await manualPictureReport(before, after));
  const text = before + "#" + after;
  const box = via.pages[0].elements[0];
  expect(word.match(/<w:txbxContent>/g)).toHaveLength(2);
  expect(word.match(/<w:br\b/g)).toHaveLength(spacing.length - 1);
  expect(box.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")).toBe(text);
  expect(box.autoLineSpacingPct).toEqual(spacing);
  expect(direct.pages[0].elements[0].autoLineSpacingPct).toEqual(spacing);
  const beforePt = box.autoLineBeforePt;
  if (before.startsWith(wrappedNote)) {
    expect(beforePt?.[0]).toBe(0);
    expect(beforePt?.[1]).toBeCloseTo(-4.396, 2);
  } else expect(beforePt).toBeUndefined();
  expect(direct.pages[0].elements[0].autoLineBeforePt).toEqual(beforePt);
  for (const pkg of hwpx) {
    const zip = await JSZip.loadAsync(pkg);
    const xml = await zip.file("Contents/section0.xml")!.async("string");
    const header = await zip.file("Contents/header.xml")!.async("string");
    expect(header.includes('<hc:prev value="-880"')).toBe(!!beforePt);
    const shape = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    expect(shape.match(/<hp:p\b/g)).toHaveLength(spacing.length);
    expect(shape.match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it("starts a new box inside a soft wrap without introducing or losing a manual break", async () => {
  const { word, via, direct } = await roundtrip(await manualPictureReport("첫째\n" + wrappedNote + "\n입장", " 안내", 240, 2480));
  const parts = via.pages.slice(0, 2).map(p => p.elements[0]);
  const [first, next] = parts.map(e => e.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join(""));
  expect(first.startsWith("첫째\n")).toBe(true);
  expect(next.endsWith("\n입장# 안내")).toBe(true);
  expect(first + next).toBe("첫째\n" + wrappedNote + "\n입장# 안내");
  expect(word.match(/<w:br\b/g)).toHaveLength(2);
  for (const doc of [direct, via]) {
    expect(doc.pages.flatMap(p => p.elements.flatMap(e => e.textRuns ?? [])).some(r => r.hwpxHangulRatioPct)).toBe(false);
    expect(doc.pages[0].elements[0].autoLineSpacingPct).toEqual([173, 173]);
    expect(doc.pages[1].elements[0].autoLineSpacingPct).toEqual([136, 122]);
    expect(doc.pages[1].elements[0].autoLineBeforePt).toBeUndefined();
  }
});

it("reserves the Courier rounding inset even when the wrapped text follows the picture", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("Open", " Close\n" + "A".repeat(50)));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replaceAll("맑은 고딕", "Courier New"));
  const { direct, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements[0].paragraphIndent?.rightPt).toBe(0.01);
  }
  for (const pkg of hwpx) {
    const header = await (await JSZip.loadAsync(pkg)).file("Contents/header.xml")!.async("string");
    expect(header).toContain('<hc:right value="2"');
  }
});

it("keeps the Korean width correction within each page of a wrapped picture paragraph", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport(wrappedNote + "\n입장", " 안내\n" + wrappedNote, 240, 2480));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>'));
  const { direct, via, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g)).toHaveLength(1);
  const ratios = (doc: typeof direct) => doc.pages.map(page => page.elements.flatMap(e =>
    (e.textRuns ?? []).flatMap(run => [...run.text].filter(c => /[가-힣]/.test(c)).map(() => run.hwpxHangulRatioPct ?? 100))));
  const widths = ratios(direct);
  expect(widths[0].some(r => r > 100)).toBe(true);
  expect(widths).toEqual(ratios(via));
});

it("applies the same Korean width rule when the picture moves onto the next page", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("확인\n" + wrappedNote + "\n입장", " 안내\n문의", 240, 2680));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>'));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    const first = doc.pages[0].elements[0];
    expect(first.autoLineSpacingPct).toEqual([173, 173]);
    expect(first.textRuns![0].text).toBe("확인");
    expect(first.textRuns![0].hwpxHangulRatioPct).toBe(104);
    expect(doc.pages[1].elements[0].autoLineSpacingPct).toEqual([140, 173]);
  }
});

it("keeps both drawings and the one soft wrap between them in the same box", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", " 안내\n" + wrappedNote + "\n접수"));
  const xml = await zip.file("word/document.xml")!.async("string");
  const image = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)![0].replace(/<wp:docPr id="\d+"/, '<wp:docPr id="92"');
  zip.file("word/document.xml", xml.replace("</w:p>", "<w:r>" + image + "</w:r></w:p>"));
  const { word, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const box = via.pages[0].elements[0];
  expect(box.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")).toBe("입장# 안내\n" + wrappedNote + "\n접수#");
  expect(word.match(/<w:br\b/g)).toHaveLength(2);
  expect(box.autoLineSpacingPct).toEqual([140, 173, 122]);
  expect(box.autoLineBeforePt?.[2]).toBeCloseTo(-4.396, 2);
  for (const pkg of hwpx) {
    const xml = await (await JSZip.loadAsync(pkg)).file("Contents/section0.xml")!.async("string");
    const shape = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    expect(shape.match(/<hp:pic\b/g)).toHaveLength(2);
    expect(shape.match(/<hp:p\b/g)).toHaveLength(3);
  }
});

it("keeps syllable wrapping on each HWPX paragraph after Word splits the text into runs", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport(wrappedNote + "\n입장", " 안내\n" + wrappedNote));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("<w:pPr>", '<w:pPr><w:wordWrap w:val="0"/>'));
  const { via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const runs = via.pages[0].elements[0].textRuns!;
  expect(runs.filter(r => r.text.includes("참가자")).map(r => r.hwpxHangulRatioPct)).toEqual([104, 104]);
  expect(runs.find(r => r.text.includes("입장"))?.hwpxHangulRatioPct).toBeUndefined();
  for (const pkg of hwpx) {
    const zip = await JSZip.loadAsync(pkg);
    const header = await zip.file("Contents/header.xml")!.async("string");
    const section = await zip.file("Contents/section0.xml")!.async("string");
    const shape = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    const refs = [...shape.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)];
    expect(refs).toHaveLength(3);
    for (const [, id] of refs) {
      const style = header.match(new RegExp(`<hh:paraPr id="${id}"[\\s\\S]*?</hh:paraPr>`))![0];
      expect(style).toContain('breakNonLatinWord="KEEP_WORD"');
    }
  }
});

it.each([
  ["\n입장", "안내"],
  ["\n\n입장", "안내"],
  ["입장", "안내\n\n확인"],
  ["신청\n\n입장", "안내"],
  ["입장", "안내\n\n\n문의"],
  [wrappedNote + "\n\n입장", "안내"],
])("preserves empty lines inside the editable picture paragraph %s / %s", async (before, after) => {
  const { direct, via, word, hwpx } = await roundtrip(await manualPictureReport(before, after));
  const expected = before + "#" + after;
  const lines = expected.split("\n");
  expect(word.match(/<w:br\b/g)).toHaveLength(lines.length - 1);
  expect(word.match(/<w:txbxContent>/g)).toHaveLength(2);
  const box = via.pages[0].elements[0];
  expect(box.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")).toBe(expected);
  expect(box.autoLineSpacingPct).toHaveLength(lines.length);
  expect(box.autoLineSpacingPct).toEqual(direct.pages[0].elements[0].autoLineSpacingPct);
  for (const pkg of hwpx) {
    const xml = await (await JSZip.loadAsync(pkg)).file("Contents/section0.xml")!.async("string");
    const shape = xml.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    expect(shape.match(/<hp:p\b/g)).toHaveLength(lines.length);
    expect(shape.match(/<hp:t\/>/g)).toHaveLength(lines.filter(s => !s).length);
    expect(shape.match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it("takes the leading blank line's font from its own carriage return", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", " 안내"));
  const xml = await zip.file("word/document.xml")!.async("string");
  const blank = '<w:r><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/><w:sz w:val="32"/></w:rPr><w:cr/></w:r>';
  zip.file("word/document.xml", xml.replace("</w:pPr>", "</w:pPr>" + blank));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    const runs = doc.pages[0].elements[0].textRuns!;
    expect(runs[0].fontSizePt).toBe(16);
    expect(doc.pages[0].elements.at(-1)!.bounds.y).toBeCloseTo(30 + 27.666 + 29.295 + 8, 1);
  }
  expect(via.pages[0].elements[0].textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")).toBe("\n입장# 안내");
});

it("keeps the original gaps when a picture paragraph with a blank line spans pages", async () => {
  const { word, via } = await roundtrip(await manualPictureReport("입장", " 안내\n\n확인\n문의", 240, 2480));
  expect(via.pages.length).toBeGreaterThan(1);
  expect(word).not.toMatch(/<w:br\b/);
  const boxes = via.pages.flatMap(p => p.elements.map(e => e.textRuns!.map(r => r.inlinePicture ? "#" : r.text).join("")));
  expect(boxes).toEqual(["입장# 안내", "확인", "문의", "Next"]);
});

async function flowingReport(prefix: string, withPicture = true) {
  const zip = await JSZip.loadAsync(await manualPictureReport(prefix + "입장", " 안내"));
  const xml = await zip.file("word/document.xml")!.async("string");
  const follow = (name: string) =>
    '<w:p><w:pPr><w:spacing w:before="60" w:after="0" w:line="400" w:lineRule="exact"/>' +
    '<w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/>' +
    '<w:sz w:val="24"/></w:rPr><w:t>' + name + '</w:t></w:r></w:p>';
  const result = xml.replace('<w:p><w:r><w:t>Next</w:t></w:r></w:p>', follow("신분증 지참") + follow("서류 확인"));
  zip.file("word/document.xml", withPicture ? result : result.replace(/<w:drawing\b[\s\S]*?<\/w:drawing>/, ""));
  return zip;
}

it.each([true, false])("lets later paragraphs follow a blank line inserted in Word (picture %s)", async withPicture => {
  const input = await (await flowingReport("\n", withPicture)).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const { canvasDocument } = await pipe.convertDocxToHwpx(input);
  const output = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const zip = await JSZip.loadAsync(output);
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).not.toContain("<w:txbxContent>");
  expect(xml.match(/<w:p>/g)).toHaveLength(3);
  expect(xml).toContain('w:top="600" w:right="600" w:bottom="600" w:left="600"');
  expect(xml.match(/<w:jc w:val="center"/g)).toHaveLength(2);
  expect(xml.match(/<wp:inline\b/g)?.length ?? 0).toBe(Number(withPicture));
  const original = canvasDocument.pages[0].elements.slice(-2);
  expect(original[1].bounds.y - original[0].bounds.y).toBeCloseTo(23);
  for (const count of [0, 1, 2]) {
    zip.file("word/document.xml", xml.replace("<w:br/>", "<w:br/>".repeat(count)));
    const actual = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const ref = await flowingReport("\n".repeat(count), withPicture);
    const expected = await pipe.convertDocxToHwpx(await ref.generateAsync({ type: "nodebuffer" }));
    const tail = actual.canvasDocument.pages[0].elements.slice(-2);
    expect(tail.map(e => e.bounds)).toEqual(expected.canvasDocument.pages[0].elements.slice(-2).map(e => e.bounds));
    expect(tail[0].bounds.y - original[0].bounds.y).toBeCloseTo((count - 1) * 20.749, 1);
    expect(tail.map(e => e.paragraphAlign)).toEqual(["center", "center"]);
  }
});

it("keeps native body indents, paragraph spacing and individual pagination flags", async () => {
  const zip = await flowingReport("접수\n");
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace("<w:pPr>", '<w:pPr><w:keepNext/><w:keepLines/><w:widowControl w:val="0"/>' +
    '<w:ind w:left="240" w:right="80" w:hanging="100"/>').replace('w:after="160"', 'w:after="220"'));
  const { word, direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word).not.toContain("<w:txbxContent>");
  expect(word).toContain('<w:ind w:left="240" w:right="80" w:hanging="100"/>');
  expect(word).toContain('<w:keepNext w:val="1"/><w:keepLines w:val="1"/><w:widowControl w:val="0"/>');
  expect(word).toContain('w:after="220"');
  expect(via.pages[0].elements.map(e => e.bounds)).toEqual(direct.pages[0].elements.map(e => e.bounds));
});

it("falls back as a whole without consuming drawing ids if an element moves", async () => {
  const input = await (await flowingReport("\n")).generateAsync({ type: "nodebuffer" });
  const { direct } = await roundtrip(input);
  const page = direct.pages[0];
  expect(page.wordBody).toBeDefined();
  page.elements.at(-1)!.bounds.y += 8;
  const writer = new DocxCanvasRenderer();
  const output = await writer.buildZip(direct);
  const xml = await output.file("word/document.xml")!.async("string");
  expect(xml.match(/<w:txbxContent>/g)).toHaveLength(3);
  expect(xml).toContain('<wp:docPr id="1"');
  delete page.wordBody;
  const fallback = await writer.buildZip(direct);
  expect(xml).toBe(await fallback.file("word/document.xml")!.async("string"));
});

it.each(["empty paragraph", "trailing break", "columns", "extra page"])(
  "keeps page coordinates when a native body would lose layout (%s)", async kind => {
    const zip = await flowingReport("");
    const xml = await zip.file("word/document.xml")!.async("string");
    const changed = kind === "empty paragraph" ? xml.replace("</w:p>", "</w:p><w:p></w:p>") :
      kind === "trailing break" ? xml.replace("</w:p>", "<w:r><w:br/></w:r></w:p>") :
      kind === "columns" ? xml.replace("</w:sectPr>", '<w:cols w:num="2"/></w:sectPr>') :
      xml.replace("</w:p>", '<w:r><w:br w:type="page"/></w:r></w:p>');
    zip.file("word/document.xml", changed);
    const { direct, via, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(direct.pages[0].wordBody).toBeUndefined();
    expect(word).toContain("<w:txbxContent>");
    expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
    expect(via.pages).toHaveLength(direct.pages.length);
  }
);

it.each([
  ['w:gutter="0"', 'w:gutter="180"'],
  ['w:w="8400"', 'w:w="33800"'],
  ["</w:sectPr>", '<w:vAlign w:val="center"/></w:sectPr>'],
  ["<w:pPr>", '<w:pPr><w:ind w:left="-100"/>'],
  ["<w:r>", '<w:r><w:br w:type="column"/>'],
  ["<w:r>", '<w:r><w:footnoteReference w:id="5"/>'],
  ["<a:xfrm>", '<a:xfrm flipH="1">'],
])("leaves unsupported Word layout on the canvas (%s to %s)", async (before, after) => {
  const zip = await flowingReport("\n");
  if (after.includes("footnoteReference")) {
    zip.file("word/footnotes.xml", '<w:footnotes><w:footnote w:id="5"><w:p><w:r><w:t>NoteBody</w:t></w:r></w:p></w:footnote></w:footnotes>');
  }
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain(before);
  zip.file("word/document.xml", xml.replace(before, after));
  const { word, direct } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  if (after.includes("footnoteReference")) expect(word).toContain("NoteBody");
  expect(direct.pages[0].wordBody).toBeUndefined();
  expect(word).toContain("<w:txbxContent>");
});

it("does not claim a native body if an additional inline drawing is unresolved", async () => {
  const zip = await flowingReport("\n");
  const xml = await zip.file("word/document.xml")!.async("string");
  const picture = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0];
  const missing = picture.replace(/r:embed="[^"]*"/, 'r:embed="missing"');
  expect(missing).not.toBe(picture);
  zip.file("word/document.xml", xml.replace(picture, picture + missing));
  const { word, direct } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(direct.pages[0].wordBody).toBeUndefined();
  expect(word).toContain("<w:txbxContent>");
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
});

it.each([12, 15])("preserves Word compatibility mode %i for body wrapping only", async mode => {
  const zip = await flowingReport("\n");
  const settings = await zip.file("word/settings.xml")!.async("string");
  zip.file("word/settings.xml", settings.replace('w:val="15" w:name="compatibilityMode"',
    'w:name="compatibilityMode" w:val="' + mode + '"'));
  const { direct } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const writer = new DocxCanvasRenderer();
  const read = async () => (await writer.buildZip(direct)).file("word/settings.xml")!.async("string");
  expect(await read()).toContain('w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="' + mode + '"');
  direct.pages[0].elements.at(-1)!.bounds.y += 1;
  expect(await read()).not.toContain("compatibilityMode");
});

it.each([
  ["header", "pre", 40], ["header", "follow", 20], ["header", "single", 20],
  ["footer", "pre", 438], ["footer", "follow", 418], ["footer", "single", 438],
] as const)("measures tabs beside an independent tall %s picture (%s)", async (kind, mode, top) => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = "word/" + kind + "1.xml";
  const original = await zip.file(name)!.async("string");
  const icon = original.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="228600"').replaceAll('cy="152400"', 'cy="279400"');
  const imageLine = "<w:t>AB</w:t><w:tab/>" + icon;
  const textLine = "<w:tab/><w:t>XYZ</w:t>";
  const content = mode === "pre" ? textLine + "<w:br/>" + imageLine :
    mode === "follow" ? imageLine + "<w:cr/>" + textLine : imageLine;
  const p = '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="2000" w:leader="dot"/></w:tabs>' +
    '<w:spacing w:line="400" w:lineRule="exact"/><w:ind w:left="240" w:firstLine="120"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>' + content + '</w:r></w:p>';
  zip.file(name, original.replace(/<w:p>[\s\S]*?<\/w:p>/, p));
  const { direct, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    const pictures = doc.pages[0].elements.filter(e => e.type === "image" && e.bounds.height === 22);
    expect(pictures).toHaveLength(1);
    // The right edge meets the 100pt stop measured from a 30pt page margin.
    expect(pictures[0].bounds).toEqual({ x: 112, y: top, width: 18, height: 22 });
    expect(pictures[0].inlineRow).toBeUndefined();
  }
  for (const bytes of hwpx) {
    const xml = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    const tabs = Array.from(xml.matchAll(/<hp:tab width="(\d+)" leader="3" type="2"/g), m => Number(m[1]));
    expect(tabs).toEqual(mode === "pre" ? [6400, 5800] : mode === "follow" ? [5200, 7000] : [5200]);
  }
});

it.each([
  ["body", "left", true, 54], ["body", "right", false, 352],
  ["header", "center", false, 206], ["header", "left", true, 54],
  ["footer", "center", true, 203], ["footer", "left", false, 60],
] as const)("keeps the %s indent beside an oversized %s picture (break first=%s)", async (kind, align, pre, x) => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = kind === "body" ? "word/document.xml" : "word/" + kind + "1.xml";
  const original = await zip.file(name)!.async("string");
  const icon = original.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="228600"').replaceAll('cy="152400"', 'cy="279400"');
  const imageLine = "<w:t>AB</w:t>" + icon;
  const textLine = "<w:t>XYZ</w:t>";
  const p = '<w:p><w:pPr><w:jc w:val="' + align + '"/><w:spacing w:line="400" w:lineRule="exact"/>' +
    '<w:ind w:left="240" w:right="400" w:firstLine="120"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>' +
    (pre ? textLine + "<w:br/>" + imageLine : imageLine + "<w:br/>" + textLine) + '</w:r></w:p>';
  zip.file(name, kind === "body" ? original.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>") :
    original.replace(/<w:p>[\s\S]*?<\/w:p>/, p));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  // Text and image occupy 12 + 18pt. The right boundary is 370pt on both lines.
  for (const doc of [direct, via]) {
    const picture = doc.pages[0].elements.find(e => e.type === "image" && e.bounds.height === 22)!;
    expect(picture.bounds.x).toBe(x);
    expect(picture.inlineRow).toBeUndefined();
  }
});

it.each([
  ["body", "single", 198, 80], ["body", "middle", 201, 100],
  ["header", "before", 198, 40], ["header", "middle", 201, 40],
  ["footer", "after", 198, 418], ["footer", "middle", 201, 428],
] as const)("centers an oversized %s picture on its own physical line (%s)", async (kind, mode, x, y) => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = kind === "body" ? "word/document.xml" : "word/" + kind + "1.xml";
  const original = await zip.file(name)!.async("string");
  const icon = original.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="228600"').replaceAll('cy="152400"', 'cy="279400"');
  const mixed = "<w:t>AB</w:t>" + icon + "<w:t>XYZ</w:t>";
  const content = mode === "middle" ? "<w:t>OK</w:t><w:br/>" + icon + "<w:cr/><w:t>END</w:t>" :
    mode === "before" ? "<w:t>OK</w:t><w:br/>" + mixed :
    mode === "after" ? mixed + "<w:cr/><w:t>OK</w:t>" : mixed;
  const p = '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>' + content + '</w:r></w:p>';
  zip.file(name, kind === "body" ? original.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>") :
    original.replace(/<w:p>[\s\S]*?<\/w:p>/, p));
  const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const doc of [direct, via]) {
    const picture = doc.pages[0].elements.find(e => e.type === "image" && e.bounds.height === 22)!;
    // A mixed line is 48pt wide with 12pt preceding the image. An image alone occupies 18pt.
    expect(picture.bounds).toEqual({ x, y, width: 18, height: 22 });
    expect(picture.inlineRow).toBeUndefined();
    if (mode !== "middle") {
      const prefix = doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text === "AB"))!;
      expect(prefix.bounds.x).toBe(x - 12);
    }
  }
});

it.each([
  ["body", 20, 10, 13, false], ["header", 18, 11, 9, true],
  ["footer", 25.5, 13, 10.5, true], ["body", 15, 15, 15, false],
  ["header", 20, 17.5, 18, false], ["footer", 20, 17, 17.5, true],
] as const)("retains first-line leading on both sides of a tall %s picture at %spt spacing", async (kind, line, left, right, tab) => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = kind === "body" ? "word/document.xml" : "word/" + kind + "1.xml";
  const xml = await zip.file(name)!.async("string");
  const icon = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0].replaceAll('cy="152400"', 'cy="419100"');
  const text = (s: string, size: number) => '<w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="' +
    (2 * size) + '"/></w:rPr><w:t>' + s + '</w:t></w:r>';
  const p = '<w:p><w:pPr><w:spacing w:line="' + (20 * line) + '" w:lineRule="exact"/>' +
    (tab ? '<w:tabs><w:tab w:val="left" w:pos="1800"/></w:tabs>' : "") + '</w:pPr>' +
    text("West", left) + (tab ? '<w:r><w:tab/></w:r>' : "") + '<w:r>' + icon + '</w:r>' + text("East", right) + '</w:p>';
  zip.file(name, kind === "body" ? xml.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>") :
    xml.replace(/<w:p>[\s\S]*?<\/w:p>/, p));
  const { direct, via, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  for (const [s, size] of [["West", left], ["East", right]] as const) {
    // Each independent box uses its own font ascent, even on a common baseline.
    const leading = (line - size) * 0.8;
    for (const doc of [direct, via]) {
      const box = doc.pages[0].elements.find(e => e.textRuns?.some(r => r.text === s))!;
      expect(box.textRuns!.find(r => r.text === s)!.lineHeightRule).toBe("exact");
      expect(box.firstLineLeadingPt ?? 0).toBeCloseTo(leading);
    }
    for (const bytes of hwpx) {
      const section = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
      const rect = section.match(/<hp:rect\b[\s\S]*?<\/hp:rect>/g)!.find(b => b.includes("<hp:t>" + s + "</hp:t>"))!;
      expect(rect.match(/<hp:textMargin\b[^>]* top="(\d+)"/)![1]).toBe(String(Math.round(leading * 100)));
    }
  }
});

it.each([
  ["body", true, 80], ["header", false, 20], ["footer", true, 433],
] as const)("keeps the %s picture baseline when the smaller run comes last (prefix=%s)", async (kind, prefix, top) => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = kind === "body" ? "word/document.xml" : "word/" + kind + "1.xml";
  const xml = await zip.file(name)!.async("string");
  const icon = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0].replaceAll('cy="152400"', 'cy="419100"');
  const image = "<w:r>" + icon + "</w:r>";
  const run = (s: string, size: number) => '<w:r><w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="' +
    (2 * size) + '"/></w:rPr><w:t>' + s + '</w:t></w:r>';
  for (const [a, b] of [[8, 16], [16, 8]]) {
    const label = run("A", a) + run("B", b);
    const p = '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
      (prefix ? label + image : image + label) + '</w:p>';
    zip.file(name, kind === "body" ? xml.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + p + "<w:sectPr>") :
      xml.replace(/<w:p>[\s\S]*?<\/w:p>/, p));
    const { direct, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
    for (const doc of [direct, via]) {
      const elements = doc.pages[0].elements;
      const picture = elements.find(e => e.type === "image" && e.bounds.height === 33)!;
      const text = elements.find(e => e.textRuns?.map(r => r.text).join("") === "AB")!;
      expect(picture.bounds.y).toBe(top);
      expect(text.bounds.y).toBe(top + 33 - 16);
      expect(text.firstLineLeadingPt).toBeCloseTo(3.2);
    }
  }
});

it.each(["header", "footer"])("keeps each fixed tab ruler with its own manual break in the %s", async kind => {
  const zip = await JSZip.loadAsync(await makeInlineStoryReport());
  const name = "word/" + kind + "1.xml";
  const original = await zip.file(name)!.async("string");
  const icons = original.match(/<w:drawing>[\s\S]*?<\/w:drawing>/g)!;
  const font = '<w:rPr><w:rFonts w:ascii="Courier" w:hAnsi="Courier"/><w:sz w:val="20"/></w:rPr>';
  const pair = icons.map(icon =>
    '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="2000" w:leader="dot"/></w:tabs>' +
    '<w:spacing w:line="400" w:lineRule="exact"/><w:ind w:left="240" w:firstLine="120"/></w:pPr>' +
    "<w:r>" + font + "<w:tab/><w:t>XYZ</w:t><w:br/><w:t>AB</w:t><w:tab/></w:r>" +
    "<w:r>" + font + icon.replaceAll('cy="152400"', 'cy="101600"') + "</w:r></w:p>").join("");
  zip.file(name, original.replace(/<w:p>[\s\S]*?<\/w:p>/, pair));
  const { word, hwpx, via } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!.filter(b => b.includes("XYZ"));
  expect(boxes).toHaveLength(2);
  for (const box of boxes) {
    expect(box).toContain('<w:tab w:val="right" w:pos="2000" w:leader="dot"/>');
    expect(box).toContain('w:firstLine="120"');
    expect(box.match(/<w:br\b/g)).toHaveLength(1);
    expect(box.match(/<wp:inline\b/g)).toHaveLength(1);
  }
  const positions = via.pages[0].elements.filter(e => e.textRuns?.some(r => r.text.includes("XYZ")))
    .map(e => [e.bounds.y, e.bounds.height]);
  expect(positions).toEqual(kind === "header" ? [[20, 40], [60, 40]] : [[390, 40], [430, 40]]);
  for (const bytes of hwpx) {
    const section = await (await JSZip.loadAsync(bytes)).file("Contents/section0.xml")!.async("string");
    const widths = Array.from(section.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]));
    // 100pt ruler less 12pt left, 6pt first-line indent, and three 6pt glyphs.
    expect(widths).toEqual([6400, 6400, 6400, 6400]);
  }
});

async function multilineBeforePicture(align: string, width: number, tail: boolean, count: number) {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const source = await zip.file("word/document.xml")!.async("string");
  const image = source.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="165100"').replaceAll('cy="152400"', 'cy="419100"');
  const lines = ["Longer", "Two", "OK", "More"].slice(0, count - 1).concat("AB");
  const props = '<w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>';
  const p = '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/><w:jc w:val="' + align + '"/></w:pPr>' +
    '<w:r>' + props + '<w:t>' + lines.join("</w:t><w:br/><w:t>") + '</w:t></w:r><w:r>' + image + '</w:r>' +
    (tail ? '<w:r>' + props + '<w:t>XYZ</w:t></w:r>' : "") + '</w:p>';
  zip.file("word/document.xml", source.replace(/<w:body>[\s\S]*?<w:sectPr>/,
    "<w:body>" + p + "<w:p><w:r><w:t>Next</w:t></w:r></w:p><w:sectPr>")
    .replace('w:w="8400"', 'w:w="' + (width + 60) * 20 + '"'));
  return { lines, ...await roundtrip(await zip.generateAsync({ type: "nodebuffer" })) };
}

it.each([
  ["left", 43, true, 2, 42], ["center", 260, true, 3, 150.5], ["right", 60, true, 5, 59],
  ["center", 40, false, 2, 49.5], ["right", 40, false, 4, 57], ["both", 43, true, 2, 42],
] as const)("aligns only the last of the lines before a picture (%s, %ipt, tail=%s, %i lines)", async (
  align, width, tail, count, pictureX
) => {
  const { lines, direct, via, word, hwpx } = await multilineBeforePicture(align, width, tail, count);
  const joined = lines.join("\n");
  expect(direct.pages[0].elements[0].textRuns?.map(r => r.text)).toEqual([joined]);
  for (const doc of [direct, via]) {
    const elements = doc.pages[0].elements;
    const picture = elements.find(e => e.type === "image")!;
    const label = elements.find(e => e.textRuns?.map(r => r.text).join("") === joined)!;
    expect(picture.bounds.x).toBe(pictureX);
    expect(picture.bounds.y).toBe(30 + 20 * (count - 1));
    expect(label.bounds).toEqual({ x: 30, y: 30, width, height: 20 * count + 23 });
    expect(label.firstLineLeadingPt).toBe(8);
    expect(elements.at(-1)!.bounds.y).toBe(30 + 20 * count + 23);
  }
  // The gap and right indent apply to the last line only, inside one editable shape.
  const box = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!.find(x => x.includes("Longer"))!;
  expect(box.match(/<w:p>/g)).toHaveLength(2);
  expect(box.match(/<w:br\b/g) ?? []).toHaveLength(count - 2);
  expect(box).toContain('w:before="460"');
  expect(box).toContain('w:right="' + (tail ? 31 : 13) * 20 + '"');
  for (const bytes of hwpx) {
    const hp = await JSZip.loadAsync(bytes);
    const section = await hp.file("Contents/section0.xml")!.async("string");
    const header = await hp.file("Contents/header.xml")!.async("string");
    const text = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.find(x => x.includes("Longer"))!;
    const formats = [...text.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(([, id]) =>
      header.match(new RegExp('<hh:paraPr id="' + id + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0]);
    expect(formats).toHaveLength(count);
    for (const [i, f] of formats.entries()) {
      expect(f).toContain('lineSpacing type="FIXED" value="4000"');
      expect(f).toContain('prev value="' + (i === count - 1 ? 4600 : 0) + '"');
      expect(f).toContain('right value="' + (i === count - 1 ? (tail ? 6200 : 2600) : 0) + '"');
    }
  }
});

it("updates the last-line spacing after the user edits a label before a picture", async () => {
  const { direct } = await multilineBeforePicture("center", 260, true, 2);
  const label = direct.pages[0].elements[0].textRuns![0];
  const writer = new DocxCanvasRenderer();
  for (const text of ["Title\nRef", "Single"]) {
    label.text = text;
    const output = await writer.renderToBuffer(direct);
    const xml = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
    const content = xml.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)![0];
    expect(content.match(/<w:p>/g)).toHaveLength(text.includes("\n") ? 2 : 1);
    expect(content.includes('w:before="460"')).toBe(text.includes("\n"));
    expect(content.includes('w:right="620"')).toBe(text.includes("\n"));
    expect(label.text).toBe(text);
    const result = await new CanvasPipeline().convertDocxToHwpx(output);
    expect(result.canvasDocument.pages[0].elements[0].textRuns!.map(r => r.text).join("")).toBe(text);
  }
});

it.each([
  ["left", 50, 42, true, 2],
  ["center", 260, 150.5, true, 2],
  ["right", 260, 259, true, 2],
  ["center", 40, 34.5, false, 2],
  ["right", 60, 59, true, 3],
  ["left", 40, 30, false, 5],
] as const)("keeps manual breaks after a tall picture in one %s-aligned %spt box", async (align, width, pictureX, prefix, count) => {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const source = await zip.file("word/document.xml")!.async("string");
  const image = source.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0]
    .replaceAll('cx="152400"', 'cx="165100"').replaceAll('cy="152400"', 'cy="266700"');
  const lines = ["XYZ", "OK", "More", "Longer", "End"].slice(0, count);
  const props = '<w:rPr><w:rFonts w:ascii="Courier"/><w:sz w:val="20"/></w:rPr>';
  const p = '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/><w:jc w:val="' + align + '"/></w:pPr>' +
    (prefix ? '<w:r>' + props + '<w:t>AB</w:t></w:r>' : "") + '<w:r>' + image + '</w:r>' +
    '<w:r>' + props + '<w:t>' + lines.join("</w:t><w:br/><w:t>") + '</w:t></w:r></w:p>';
  zip.file("word/document.xml", source.replace(/<w:body>[\s\S]*?<w:sectPr>/,
    "<w:body>" + p + "<w:p><w:r><w:t>Next</w:t></w:r></w:p><w:sectPr>")
    .replace('w:w="8400"', 'w:w="' + (width + 60) * 20 + '"'));
  const { direct, via, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  // Only the first line starts after the optional 12pt prefix and 13pt picture.
  const start = (prefix ? 12 : 0) + 13;
  for (const doc of [direct, via]) {
    const elements = doc.pages[0].elements;
    const picture = elements.find(e => e.type === "image")!;
    const suffix = elements.find(e => e.textRuns?.[0].text === lines.join("\n"))!;
    expect(picture.bounds.x).toBe(pictureX);
    expect(picture.inlineRow).toBeUndefined();
    expect(suffix.paragraphIndent?.firstLinePt).toBe(start);
    expect(suffix.bounds.y).toBe(41);
    expect(suffix.bounds.height).toBe(20 * count);
    expect(elements.at(-1)!.bounds.y).toBe(41 + 20 * count);
  }
  expect(word.match(/<w:br\b/g)).toHaveLength(count - 1);
  expect(word).toContain('w:firstLine="' + start * 20 + '"');
});

async function mixedPictureCell(before: string, after: string, markSize?: number, pageHeight = 9800) {
  const zip = await JSZip.loadAsync(await pictureRows("Calibri", 10, 24, 240, true));
  const xml = await zip.file("word/document.xml")!.async("string");
  const mark = markSize ? '<w:rPr><w:sz w:val="' + 2 * markSize + '"/></w:rPr>' : "";
  const first = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/)![0]
    .replace('w:after="160"', 'w:after="0"').replace("</w:pPr>", mark + "</w:pPr>")
    .replace("<w:r>", before + "<w:r>").replace("</w:p>", after + "</w:p>");
  zip.file("word/document.xml", xml.replace(/<w:tr>[\s\S]*<\/w:tr>/, first)
    .replace('w:h="9800"', 'w:h="' + pageHeight + '"'));
  zip.file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>');
  return roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
}

it.each([
  ["<w:r><w:t>First</w:t><w:br/></w:r>", "", 1],
  ["", "<w:r><w:br/><w:t>Last</w:t></w:r>", 1],
  ["", "<w:r><w:br/><w:br/><w:t>Last</w:t></w:r>", 2],
] as const)("measures hard lines around an editable cell picture %s / %s", async (before, after, count) => {
  const { direct, via, hwpx } = await mixedPictureCell(before, after);
  // The picture line adds Calibri's descent. Each text line uses the full pitch.
  const height = 24 + 10 * (550 + count * 2500) / 2048;
  for (const doc of [direct, via]) {
    const table = doc.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.rowHeightsPt![0]).toBeCloseTo(height, 1);
    const metrics = table.cells[0][0].paragraphLayouts![0].autoLines!.metrics!;
    expect(metrics.totalHeightPt).toBeCloseTo(height, 2);
    expect(metrics.spacingPct).toHaveLength(count + 1);
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const cell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    expect(cell.match(/<hp:p\b/g)).toHaveLength(count + 1);
    expect(cell.match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

function blankFontSizes(xml: string, header: string) {
  return Array.from(xml.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t\/>/g), m =>
    Number(header.match(new RegExp('<hh:charPr id="' + m[1] + '" height="(\\d+)"'))![1]));
}

it.each([undefined, 14])("sizes the last picture cell line independently of the break (mark size %s)", async size => {
  const end = '<w:r><w:br/></w:r><w:r><w:rPr><w:sz w:val="36"/></w:rPr><w:br/></w:r>';
  const { direct, via, hwpx, word } = await mixedPictureCell("", end, size);
  const mark = size ?? 10;
  const height = 24 + (10 * 550 + (18 + mark) * 2500) / 2048;
  for (const doc of [direct, via]) {
    const table = doc.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.rowHeightsPt![0]).toBeCloseTo(height, 1);
    expect(table.cells[0][0].paragraphLayouts![0].autoLines!.heightPt).toBeCloseTo(mark * 2500 / 2048, 2);
  }
  expect(word.match(/<w:br\b/g)).toHaveLength(2);
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const cell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    const blanks = blankFontSizes(cell, header);
    expect(blanks).toEqual([1800, mark * 100]);
  }
});

it("keeps the picture paragraph's line pitch on earlier text-only pages", async () => {
  const lines = "<w:r><w:t>First</w:t><w:br/></w:r>".repeat(18);
  const { direct, via } = await mixedPictureCell(lines, "", undefined, 4120);
  // At 146pt the twelfth 10pt Calibri line would overflow by almost half a point.
  const pitch = 10 * 2500 / 2048;
  for (const doc of [direct, via]) {
    const heights = doc.pages.flatMap(p => p.elements.flatMap(e => e.tableData?.rowHeightsPt ?? []));
    expect(heights).toHaveLength(2);
    expect(heights[0]).toBeCloseTo(11 * pitch, 1);
    expect(heights[1]).toBeCloseTo(7 * pitch + 24 + 10 * 550 / 2048, 1);
  }
});

it.each([
  ["default", 1, 12],
  ["direct", 2, 18],
  ["character style", 2, 18],
] as const)("keeps editable blank lines after a body picture with a %s mark", async (kind, count, pt) => {
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", "안내"));
  const xml = await zip.file("word/document.xml")!.async("string");
  const fonts = '<w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/>';
  const large = '<w:rPr>' + fonts + '<w:sz w:val="36"/></w:rPr>';
  const mark = kind === "direct" ? large : kind === "default" ? "" :
    '<w:rPr><w:rStyle w:val="LargeMark"/></w:rPr>';
  const blank = '<w:r><w:rPr>' + fonts + '<w:sz w:val="32"/></w:rPr><w:cr/></w:r>';
  zip.file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr>' + fonts +
    '<w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="character" w:styleId="LargeMark">' + large + '</w:style></w:styles>');
  zip.file("word/document.xml", xml.replace("</w:pPr>", mark + "</w:pPr>")
    .replace("</w:p>", blank.repeat(count) + "</w:p>"));
  const { direct, via, word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g)).toHaveLength(count);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
  expect(word.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)![0]).toContain('w:sz w:val="' + 2 * pt + '"');
  for (const doc of [direct, via]) {
    const next = doc.pages[0].elements.at(-1)!;
    expect(next.textRuns![0].text).toBe("Next");
    const blankHeight = (16 * (count - 1) + pt) * 1.3 * 2724 / 2048;
    expect(next.bounds.y).toBeCloseTo(30 + 29.295 + blankHeight + 8, 1);
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const blanks = blankFontSizes(xml, header);
    expect(blanks).toEqual(count === 1 ? [1200] : [1600, 1800]);
    expect(xml.match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it.each([
  ["before", 240, 24],
  ["after", 240, 24],
  ["at the end of", 300, 24],
  ["after", 180, 5],
] as const)("keeps a hard break %s a wrapped picture group at %i twips with a %ipt picture", async (where, line, height) => {
  const prefix = where === "before" ? "확인\n입장" : "입장";
  const suffix = "가".repeat(70) + (where === "before" ? "" : where === "at the end of" ? "\n" : "\n확인");
  const zip = await JSZip.loadAsync(await manualPictureReport(prefix, suffix, line));
  const xml = await zip.file("word/document.xml")!.async("string");
  const defaults = '<w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕"/><w:sz w:val="24"/></w:rPr>';
  zip.file("word/document.xml", xml.replaceAll('cy="304800"', 'cy="' + height * 12700 + '"')
    .replace("</w:pPr>", defaults + "</w:pPr>"));
  const { direct, via, word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(1);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
  // Three visual lines share one pitch. The fourth has its own paragraph style.
  const pitch = 12 * 1.3 * 2724 / 2048;
  const first = height + 12 * (495 + 0.15 * 2724) / 2048;
  const total = height === 5 ? 3 * 12 * 0.9 + pitch * 0.75 : first + (4 * line / 240 - 1) * pitch;
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements.at(-1)!.bounds.y).toBeCloseTo(30 + total + 8, 1);
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.find(x => x.includes("<hp:pic "))!;
    const formats = [...box.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(([, id]) =>
      header.match(new RegExp('<hh:paraPr id="' + id + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0]);
    expect(formats).toHaveLength(2);
    const index = where === "before" ? 1 : 0;
    expect(formats[index]).toContain(height === 5 ? 'lineSpacing type="PERCENT" value="90"' : 'lineSpacing type="BETWEEN_LINES"');
    expect(formats[1 - index]).toContain('lineSpacing type="PERCENT"');
  }
});

it("preserves independent pitches for consecutive hard lines that both wrap around pictures", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("입장", "가".repeat(70)));
  const xml = await zip.file("word/document.xml")!.async("string");
  const content = xml.match(/<\/w:pPr>([\s\S]*?)<\/w:p>/)![1];
  const second = content.replaceAll('cy="304800"', 'cy="63500"')
    .replace(/<wp:docPr id="\d+"/, '<wp:docPr id="99"');
  zip.file("word/document.xml", xml.replace("</w:p>", "<w:r><w:br/></w:r>" + second + "</w:p>"));
  const { word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(1);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(2);
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.find(x => x.includes("<hp:pic "))!;
    expect(box.match(/<hp:p\b/g)).toHaveLength(2);
    expect(box.match(/<hp:pic\b/g)).toHaveLength(2);
  }
});

it("uses the rounded Courier width of a later hard line containing the picture", async () => {
  const zip = await JSZip.loadAsync(await manualPictureReport("A\n", "/".repeat(20)));
  const xml = await zip.file("word/document.xml")!.async("string");
  // A 12pt picture plus twenty Courier glyphs would round down to exactly 156pt.
  zip.file("word/document.xml", xml.replaceAll("맑은 고딕", "Courier New").replace('w:w="8400"', 'w:w="4320"'));
  const { direct, via, word } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(1);
  for (const doc of [direct, via]) {
    expect(doc.pages[0].elements[0].paragraphIndent?.rightPt).toBe(0.01);
  }
});

it.each([
  [240, 24], [300, 24], [240, 5], [200, 5],
] as const)("keeps the break and line advances of a bilingual wrap at %i twips with a %ipt picture", async (line, height) => {
  const zip = await JSZip.loadAsync(await manualPictureReport("Note", "가".repeat(40) + "\nEdit", line));
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replaceAll("맑은 고딕", "Calibri")
    .replaceAll('cy="304800"', 'cy="' + height * 12700 + '"'));
  const { direct, via, word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(1);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);
  // Two lines use the existing nominal advance. The taller drawing raises
  // only the first baseline. The English line has Calibri's measured pitch.
  const pitch = 12 * line / 200;
  const first = Math.max(12, height) + pitch - 12;
  const last = 12 * (2500 / 2048) * line / 240;
  for (const doc of [direct, via]) {
    const elements = doc.pages[0].elements;
    expect(elements.at(-1)!.bounds.y).toBeCloseTo(30 + first + pitch + last + 8, 1);
    const text = elements.find(e => e.type === "text")!;
    expect(text.autoLineSpacingPct).toHaveLength(2);
    if (height > 12) expect(text.autoLineGapsPt?.[0]).toBeCloseTo(pitch - 12);
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.find(x => x.includes("<hp:pic "))!;
    expect(box.match(/<hp:p\b/g)).toHaveLength(2);
    expect(box).toContain("Edit");
    if (height > 12) {
      const header = await pkg.file("Contents/header.xml")!.async("string");
      expect(header).toContain('lineSpacing type="BETWEEN_LINES" value="' + Math.round((pitch - 12) * 200) + '"');
    }
  }
});

it("keeps row identities while joining the two picture lines in a page with running text", async () => {
  const { direct, word, hwpx } = await roundtrip(await makeInlineStoryReport());
  const body = direct.pages[0].elements.filter(e => !e.wordStory).slice(-4);
  expect(body.map(e => e.type)).toEqual(["text", "image", "text", "image"]);
  const ids = body.map(e => e.inlineRow!.id);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).toBe(ids[3]);
  expect(ids[0]).not.toBe(ids[2]);
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(1);
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!;
  expect(boxes.find(b => b.includes("One "))).toContain("Two ");
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.find(x => x.includes("One "))!;
    expect(box).toContain("Two ");
    expect(box.match(/<hp:p\b/g)).toHaveLength(2);
    expect(box.match(/<hp:pic\b/g)).toHaveLength(2);
  }
});

it.each([
  ["flow", 2, 430, [2]],
  ["split", 4, 67, [2, 2]],
  ["keep", 3, 95, [2, 1]],
] as const)("joins only picture lines on the same page (%s)", async (kind, count, room, perPage) => {
  const zip = await flowingReport("");
  const xml = await zip.file("word/document.xml")!.async("string");
  const contents = xml.match(/<\/w:pPr>([\s\S]*?)<\/w:p>/)![1];
  const rows = Array.from({ length: count }, (_, i) => contents
    .replace("입장", "입장" + (i + 1)).replace(/<wp:docPr id="\d+"/, '<wp:docPr id="' + (i + 1) + '"'));
  zip.file("word/document.xml", xml.replace(contents, rows.join("<w:r><w:br/></w:r>"))
    .replace('w:h="9800"', 'w:h="' + (1200 + 20 * room) + '"')
    .replace("<w:pPr>", kind === "keep" ? '<w:pPr><w:keepNext/><w:widowControl w:val="0"/>' : "<w:pPr>"));
  const { direct, via, word, hwpx } = await roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
  expect(word.match(/<w:br\b/g) ?? []).toHaveLength(count - perPage.length);
  expect(word.match(/<wp:inline\b/g)).toHaveLength(count);
  if (kind === "flow") {
    expect(direct.pages[0].wordBody?.paragraphs).toHaveLength(3);
    expect(word).not.toContain("<w:txbxContent>");
  }
  expect(direct.pages.map(p => p.elements.filter(e => e.type === "image").length).filter(Boolean)).toEqual(perPage);
  expect(via.pages).toHaveLength(direct.pages.length);
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const boxes = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/g)!.filter(x => x.includes("<hp:pic "));
    expect(boxes.map(x => x.match(/<hp:p\b/g)!.length)).toEqual(perPage);
    expect(boxes.map(x => x.match(/<hp:pic\b/g)!.length)).toEqual(perPage);
  }
});

async function captionCell(line: number, room: number, contents: (picture: string) => string[]) {
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  const picture = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0].replaceAll('cx="152400"', 'cx="660400"');
  const rows = contents(picture);
  const table = '<w:tbl><w:tblPr><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/>' +
    '</w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:p><w:pPr>' +
    '<w:widowControl w:val="0"/><w:spacing w:line="' + line + '" w:lineRule="auto" w:before="0" w:after="0"/>' +
    '</w:pPr>' + rows.join("<w:r><w:br/></w:r>") + '</w:p></w:tc></w:tr></w:tbl>';
  zip.file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="맑은 고딕"/><w:sz w:val="20"/>' +
    '</w:rPr></w:rPrDefault></w:docDefaults></w:styles>');
  const next = '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact" w:before="0" w:after="0"/></w:pPr>' +
    '<w:r><w:t>Next</w:t></w:r></w:p>';
  zip.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?<w:sectPr>/,
    '<w:body>' + table + next + '<w:sectPr>')
    .replace('w:h="9800"', 'w:h="' + (1200 + room * 20) + '"'));
  return roundtrip(await zip.generateAsync({ type: "nodebuffer" }));
}

function splitCaption(line: number, placement: string, room: number) {
  const repeat = placement === "head" || placement === "tail";
  return captionCell(line, room, picture => {
    const text = (s: string) => '<w:r><w:t xml:space="preserve">' + s + '</w:t></w:r>';
    const caption = (placement === "head" && line === 180) || placement === "latin"
      ? "Please check in at the  front desk and collect your name card and the revised agenda."
      : "Please check your ticket and badge.  강의실에서 이름표와 자료를 받아 주세요.";
    return Array.from({ length: repeat ? 6 : 1 }, (_, i) => {
      const prefix = "Row" + (100 + i) + " ";
      const tall = repeat ? (placement === "head" ? i % 2 : !(i % 2)) : placement === "large";
      const image = "<w:r>" + picture.replaceAll('cy="152400"', 'cy="' + (tall ? 24 : 5) * 12700 + '"')
        .replace(/<wp:docPr id="\d+"/, '<wp:docPr id="' + (i + 1) + '"') + "</w:r>";
      return placement === "head" || placement === "latin" ? text(prefix) + image + text(caption)
        : text(prefix + caption) + image + (placement === "tail" ? text(" 끝") : "");
    });
  });
}

it.each([
  [180, "head", 95, [87, 78, 42], 90],
  [180, "tail", 95, [89.99, 89.99, 51.09], 130],
  [240, "head", 120, [110, 98, 50], 120],
  [300, "head", 150, [149, 148, 15], 150],
] as const)("keeps the original pitch across a page cut in a %i twip caption, picture at %s",
  async (line, placement, room, heights, pitch) => {
    const { direct, via, word, hwpx } = await splitCaption(line, placement, room);
    expect(word.match(/<wp:inline\b/g)).toHaveLength(6);
    for (const doc of [direct, via]) {
      expect(doc.pages).toHaveLength(3);
      const cells = doc.pages.map(p => p.elements.find(e => e.tableData)!.tableData!.cells[0][0]);
      cells.forEach((cell, i) => expect(cell.heightPt).toBeCloseTo(heights[i], 1));
      const metrics = cells.map(c => c.paragraphLayouts![0].autoLines?.metrics);
      // The last fragment at 300 twips contains only the final Korean word.
      const edge = placement === "tail" ? metrics[0]!.spacingPct.at(-1) : metrics[line === 300 ? 2 : 1]!.spacingPct[0];
      expect(edge).toBe(pitch);
      expect(doc.pages[2].elements.at(-1)!.bounds.y).toBeCloseTo(30 + heights[2], 1);
    }
    for (const bytes of hwpx) {
      const pkg = await JSZip.loadAsync(bytes);
      const section = await pkg.file("Contents/section0.xml")!.async("string");
      expect(section.match(/<hp:pic\b/g)).toHaveLength(6);
      expect(section.match(/<hp:tc\b/g)).toHaveLength(3);
    }
  }
);

it.each([
  ["latin", 24.41, 12.21, 122],
  ["large", 24, 26, 120],
  ["small", 34.58, 17.29, 346],
] as const)("retains the pitch of a detached %s caption fragment", async (kind, first, second, pct) => {
  const { direct, via, hwpx } = await splitCaption(240, kind, 35);
  for (const doc of [direct, via]) {
    const cells = doc.pages.flatMap(p => p.elements.flatMap(e => e.tableData?.cells[0] ?? []));
    expect(cells).toHaveLength(2);
    expect(cells[0].heightPt).toBeCloseTo(first, 1);
    expect(cells[1].heightPt).toBeCloseTo(second, 1);
    expect(cells[1].textRuns.some(r => r.inlinePicture)).toBe(kind !== "latin");
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const last = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!.at(-1)!;
    const id = last.match(/paraPrIDRef="(\d+)"/)![1];
    const style = header.match(/<hh:paraPr\b[\s\S]*?<\/hh:paraPr>/g)!.find(p => p.includes('id="' + id + '"'))!;
    expect(style).toContain('<hh:lineSpacing type="PERCENT" value="' + pct + '"');
  }
});

it.each([
  ["english", 35, [24.41, 12.21], 2, 244],
  ["korean", 35, [34.58, 17.29], 3, 346],
  ["following", 35, [34.58, 28.99], 3, 224],
  ["edited", 47, [46.47, 13.80], 2, 276],
  ["tall", 35, [27.60, 26], 3, 120],
] as const)("uses the caption's hard line for a detached cell picture (%s)", async (kind, room, heights, pages, pct) => {
  const { direct, via, hwpx } = await captionCell(240, room, picture => {
    const run = (body: string, face: string, size: number) =>
      '<w:r><w:rPr><w:rFonts w:ascii="' + face + '" w:hAnsi="' + face + '" w:eastAsia="' + face +
      '"/><w:sz w:val="' + size * 2 + '"/></w:rPr>' + body + '</w:r>';
    const text = (s: string, face: string, size = 10) => run("<w:t>" + s + "</w:t>", face, size);
    const image = picture.replaceAll('cy="152400"', 'cy="' + (kind === "tall" ? 24 : 5) * 12700 + '"');
    const icon = kind === "edited" ? run(image, "Courier New", 17) : "<w:r>" + image + "</w:r>";
    if (kind === "edited") return [text("Second", "Courier New", 9), text("머리", "맑은 고딕", 13),
      text("W".repeat(15), "Arial", 12) + icon];
    if (kind === "english" || kind === "tall") {
      return [kind === "tall" ? text("머리", "맑은 고딕", 13) : text("Head", "Calibri"), text("W".repeat(19), "Calibri") + icon];
    }
    const rows = [text("안내", "맑은 고딕"), text("가나다라마바사아자차카타파하가나다.", "맑은 고딕") + icon];
    if (kind === "following") rows.push(text("두번째", "Courier New", 9));
    return rows;
  });
  for (const doc of [direct, via]) {
    const cells = doc.pages.flatMap(p => p.elements.flatMap(e => e.tableData?.cells[0] ?? []));
    expect(cells).toHaveLength(2);
    cells.forEach((c, i) => expect(c.heightPt).toBeCloseTo(heights[i], 1));
    expect(doc.pages).toHaveLength(pages);
    if (kind === "edited") {
      expect(cells[1].paragraphLayouts![0]).toMatchObject({ pictureFonts: { fontFamily: "Arial" }, fontSizePt: 12 });
      expect(cells[1].textRuns[0]).toMatchObject({ fontFamily: "Courier New", fontSizePt: 17 });
    }
  }
  for (const bytes of hwpx) {
    const pkg = await JSZip.loadAsync(bytes);
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)![1];
    const id = cell.match(/paraPrIDRef="(\d+)"/)![1];
    const style = header.match(/<hh:paraPr\b[\s\S]*?<\/hh:paraPr>/g)!.find(p => p.includes('id="' + id + '"'))!;
    expect(style).toContain('<hh:lineSpacing type="PERCENT" value="' + pct + '"');
  }
});

it.each([false, true])("keeps different fonts at both ends of a cell fragment (reversed=%s)", async reverse => {
  const { direct, via, word } = await captionCell(240, 29, picture => {
    const mark = (font: string, size: number, value: string) => '<w:r><w:rPr><w:rFonts w:ascii="' + font +
      '" w:hAnsi="' + font + '"/><w:sz w:val="' + 2 * size + '"/></w:rPr><w:t>' + value + '</w:t></w:r>';
    const latin = mark("Calibri", 10, "W".repeat(19));
    const other = mark("Arial", 12, "W".repeat(15));
    const icon = (id: number) => "<w:r>" + picture.replaceAll('cy="152400"', 'cy="63500"')
      .replace(/<wp:docPr id="\d+"/, '<wp:docPr id="' + id + '"') + "</w:r>";
    return [mark("Calibri", 10, "Head"), (reverse ? other : latin) + icon(1), icon(2) + (reverse ? latin : other)];
  });
  expect(word.match(/<wp:inline\b/g)).toHaveLength(2);
  for (const doc of [direct, via]) {
    const cells = doc.pages.flatMap(p => p.elements.flatMap(e => e.tableData?.cells[0] ?? []));
    expect(cells).toHaveLength(3);
    const middle = cells[1];
    expect(middle.textRuns.filter(r => r.inlinePicture)).toHaveLength(2);
    expect(middle.heightPt).toBeCloseTo(26.01, 1);
    expect(middle.paragraphLayouts![0].autoLines!.metrics!.spacingPct).toEqual(reverse ? [241, 244] : [279, 276]);
    expect(middle.paragraphLayouts![0].pictureFonts?.fontFamily).toBe(reverse ? "Calibri" : "Arial");
  }
});

async function pictureOnlyCell(rows: (number | string)[][], rule: "auto" | "atLeast", line: number, room = 950, neighbor = "") {
  const pkg = await JSZip.loadAsync(await makeInlineReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const picture = xml.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/)![0].replaceAll('cx="152400"', 'cx="863600"');
  const paragraphs = rows.map(row => '<w:p><w:pPr><w:widowControl w:val="0"/><w:spacing w:line="' +
    line + '" w:lineRule="' + rule + '" w:before="0" w:after="0"/></w:pPr>' +
    row.map(item => typeof item === "number"
      ? "<w:r>" + picture.replaceAll('cy="152400"', 'cy="' + item * 12700 + '"') + "</w:r>" : item).join("") +
    "</w:p>").join("");
  const col = '<w:gridCol w:w="2200"/>';
  const side = neighbor ? "<w:tc>" + neighbor + "</w:tc>" : "";
  const table = '<w:tbl><w:tblPr><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/>' +
    '</w:tblCellMar></w:tblPr><w:tblGrid>' + col.repeat(neighbor ? 2 : 1) + '</w:tblGrid><w:tr><w:tc>' +
    paragraphs + '</w:tc>' + side + '</w:tr></w:tbl>';
  pkg.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + table + "<w:sectPr>")
    .replace('w:h="9800"', 'w:h="' + (1200 + room * 20) + '"'));
  pkg.file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>');
  return roundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
}

// The 110pt cell fits one 68pt picture on each line. Read the exported
// paragraph rules independently of the line heights reported by the parser.
async function pictureTops(bytes: Buffer) {
  const pkg = await JSZip.loadAsync(bytes);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  const styles = new Map(Array.from(header.matchAll(/<hh:paraPr id="(\d+)"[\s\S]*?<\/hh:paraPr>/g), m => [m[1], m[0]]));
  let top = Number(cell.match(/<hp:cellMargin\b[^>]* top="(\d+)"/)![1]) / 100;
  const result: number[] = [];
  for (const p of cell.matchAll(/<hp:p [^>]*paraPrIDRef="(\d+)"[\s\S]*?<\/hp:p>/g)) {
    const style = styles.get(p[1])!;
    const [, rule, value] = style.match(/<hh:lineSpacing type="(\w+)" value="(\d+)"/)!;
    top += Number(style.match(/<hc:prev value="(-?\d+)"/)![1]) / 200;
    for (const image of p[0].matchAll(/<hp:pic\b[\s\S]*?<hp:sz [^>]*height="(\d+)"/g)) {
      const height = Number(image[1]) / 100;
      result.push(top);
      top += rule === "BETWEEN_LINES" ? height + Number(value) / 200 : height * Number(value) / 100;
    }
  }
  return result;
}

it.each(["wrap", "break", "paragraph"])("respects a Word minimum on image-only lines separated by %s", async mode => {
  for (const [size, minimum, first] of [[5, 20, 11], [24, 30, 0], [24, 12, 0]]) {
    const images = [size, size, size, size];
    const rows = mode === "paragraph" ? images.map(h => [h]) : mode === "wrap" ? [images] :
      [images.flatMap((h, i) => i ? ["<w:r><w:br/></w:r>", h] : [h])];
    const { direct, word, hwpx } = await pictureOnlyCell(rows, "atLeast", minimum * 20);
    const pitch = Math.max(minimum, size);
    expect(direct.pages[0].elements[0].tableData!.rowHeightsPt![0]).toBeCloseTo(4 * pitch, 2);
    expect(word.match(/w:lineRule="atLeast"/g)).toHaveLength(rows.length);
    for (const bytes of hwpx) expect(await pictureTops(bytes)).toEqual(images.map((_, i) => first + i * pitch));
  }
});

it.each(["separate", "combined"])("carries fractional picture advances across %s paragraphs", async mode => {
  const images = Array.from({ length: 20 }, () => 24);
  const rows = mode === "separate" ? images.map(h => [h]) :
    [images.flatMap((h, i) => i && i !== 10 ? ["<w:r><w:br/></w:r>", h] : [h])];
  const { hwpx } = await pictureOnlyCell(rows, "auto", 240);
  for (const bytes of hwpx) {
    const tops = await pictureTops(bytes);
    expect(tops).toHaveLength(images.length);
    for (const [i, top] of tops.entries()) {
      // Calibri 10pt has a 550-unit descent. The paragraph percentage
      // alone would lose about 0.046pt after every 24pt picture.
      expect(Math.abs(top - i * (24 + 10 * 550 / 2048))).toBeLessThan(0.011);
    }
  }
});

function pictureBreak(face: string, size: number) {
  return '<w:r><w:rPr><w:rFonts w:ascii="' + face + '" w:hAnsi="' + face + '"/><w:sz w:val="' +
    (2 * size) + '"/></w:rPr><w:br/></w:r>';
}

it.each(["auto", "atLeast"] as const)("uses the default mark on the final blank line after a styled picture break (%s)", async rule => {
  const br = pictureBreak("Arial", 22);
  const { hwpx, word } = await pictureOnlyCell([[5, br, br, 24, br]], rule, rule === "auto" ? 240 : 400);
  expect(word.match(/<w:br\b/g)).toHaveLength(3);
  for (const buffer of hwpx) {
    const pkg = await JSZip.loadAsync(buffer);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const cell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    expect(blankFontSizes(cell, header)).toEqual([2200, 1000]);
    if (rule === "atLeast") {
      expect(cell).toMatch(/<hp:cellMargin\b[^>]* top="1100"/);
      // 20pt minimum, 22pt break at 120%, 24pt picture, 20pt minimum.
      expect(cell).toMatch(/<hp:cellSz\b[^>]* height="9040"/);
    }
  }
});

it.each([
  ["Arial", 22, 37.5], ["Courier New", 18, 32.6],
] as const)("keeps the %s break on the page it ends without changing the adjacent picture", async (font, size, first) => {
  const br = pictureBreak(font, size);
  const { direct, via, hwpx } = await pictureOnlyCell([[5, br, br, 24]], "auto", 240, 45);
  const again = await roundtrip(await new DocxCanvasRenderer().renderToBuffer(via));
  for (const doc of [direct, via, again.via]) {
    const tables = doc.pages.flatMap(p => p.elements.filter(e => e.tableData));
    expect(tables).toHaveLength(2);
    expect(tables[0].bounds.height).toBeCloseTo(first, 1);
    expect(tables[1].bounds.height).toBeCloseTo(26.69, 1);
  }
  for (const buffer of [...hwpx, ...again.hwpx]) {
    const pkg = await JSZip.loadAsync(buffer);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const cell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    expect(cell).toMatch(/<hp:cellMargin\b[^>]* top="452"/);
    expect(blankFontSizes(cell, header)).toEqual([size * 100]);
  }
});

it("keeps an isolated final picture paragraph mark on a page of its own through two exports", async () => {
  const br = pictureBreak("Arial", 22);
  const { via, hwpx } = await pictureOnlyCell([[5, br, 24, br]], "auto", 240, 45);
  const again = await roundtrip(await new DocxCanvasRenderer().renderToBuffer(via));
  for (const buffer of [...hwpx, ...again.hwpx]) {
    const pkg = await JSZip.loadAsync(buffer);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    expect(cells).toHaveLength(2);
    expect(cells[1]).toMatch(/<hp:cellMargin\b[^>]* top="110"/);
    expect(blankFontSizes(cells[1], header)).toEqual([1000]);
  }
});

it("retains the two blank lines between pictures on a page with minimum spacing", async () => {
  const first = pictureBreak("Arial", 8);
  const second = pictureBreak("Courier New", 18);
  const { via, hwpx } = await pictureOnlyCell([[24, first, first, second, 24]], "atLeast", 240, 35);
  const again = await roundtrip(await new DocxCanvasRenderer().renderToBuffer(via));
  for (const buffer of [...hwpx, ...again.hwpx]) {
    const pkg = await JSZip.loadAsync(buffer);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    expect(cells).toHaveLength(3);
    expect(blankFontSizes(cells[1], header)).toEqual([800, 1800]);
    const refs = [...cells[1].matchAll(/<hp:p [^>]*paraPrIDRef="(\d+)"/g)];
    const rules = refs.map(m => header.match(new RegExp('<hh:paraPr id="' + m[1] + '"[\\s\\S]*?</hh:paraPr>'))![0]);
    expect(rules[0]).toContain('lineSpacing type="PERCENT" value="150"');
    expect(rules[1]).toContain('lineSpacing type="PERCENT" value="120"');
  }
});

it("keeps a full-height paragraph beside a picture column whose row height rounds up", async () => {
  const label = (s: string, height: number) =>
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="' + height * 20 + '"/></w:pPr><w:r><w:t>' + s + '</w:t></w:r></w:p>';
  // Ten automatic picture lines round up from 266.855... to 266.86pt.
  // Neither the page nor the adjacent paragraph is shorter than 50pt.
  const paths = await pictureOnlyCell([Array(10).fill(24)], "auto", 240, 50, label("First", 20) + label("Full", 50));
  for (const doc of [paths.direct, paths.via]) {
    const frames = doc.pages.flatMap(p => p.elements.filter(e => e.tableData));
    expect(frames).toHaveLength(10);
    expect(frames.every(e => e.bounds.height <= 50)).toBe(true);
    expect(frames[1].bounds.height).toBe(50);
    expect(frames.map(e => e.tableData!.cells[0][1].textRuns[0]?.text).filter(Boolean)).toEqual(["First", "Full"]);
  }
});
