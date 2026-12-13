import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { inlineParagraphs } from "../src/canvas/renderer/inlineParagraphs.js";
import { makeInlineBreakReport, makeInlineReport } from "./fixtures/generalization/wordFlowReport.js";

// A 360pt measure takes 30 syllables or 29 syllables and one 12pt-wide picture.
// Reserve 70pt for two lines or 96pt for three without forcing a page break.
it.each([
  [2, 1], [2, 2], [2, 3], [2, 4], [3, 2], [3, 5],
])("remeasures %i lines per page with a tall picture on line %i", async (rows, line) => {
  const prefix = "일정".repeat(6 + 15 * (line - 1));
  const suffix = "확인".repeat(30 * rows - 4 - prefix.length / 2);
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace(/<\/w:p>[\s\S]*?(?=<w:sectPr>)/, "</w:p>")
    .replace('w:bottom="600"', rows === 2 ? 'w:bottom="7800"' : 'w:bottom="7280"')
    .replace('w:line="480" w:lineRule="exact"', 'w:line="320" w:lineRule="auto"')
    .replaceAll("Arial", "맑은 고딕").replaceAll('w:val="20"', 'w:val="24"')
    .replaceAll('cy="152400"', 'cy="304800"')
    .replace("Invoice 1048", prefix).replace(" End", suffix));

  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!;
  expect(boxes).toHaveLength(2);
  expect(boxes.join("")).not.toContain("<w:br");
  expect(word.match(/<wp:inline\b/g)).toHaveLength(1);

  const picturePage = line <= rows ? 0 : 1;
  const second = (line - 1) % rows === 1;
  const capacity = rows * 30;
  const story = prefix + "\uFFFC" + suffix;
  const pictures = direct.canvasDocument.pages.map(p => p.elements.filter(e => e.type === "image"));
  expect(pictures.map(p => p.length)).toEqual(picturePage ? [0, 1] : [1, 0]);
  const picture = pictures[picturePage][0].bounds;
  expect(picture).toMatchObject({ x: 174, width: 12, height: 24 });
  expect(picture.y).toBeCloseTo(30 + (second ? 27.67 : 0), 1);

  const via = await pipe.convertDocxToHwpx(output);
  for (const result of [via, direct]) {
    expect(result.canvasDocument.pages).toHaveLength(2);
    const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await hwpx.file("Contents/section0.xml")!.async("string");
    const header = await hwpx.file("Contents/header.xml")!.async("string");
    if (rows === 2) expect(header).not.toContain("BETWEEN_LINES");
    else expect(header).toContain('<hh:lineSpacing type="BETWEEN_LINES" value="2788" unit="HWPUNIT"/>');
    expect(section.match(/<hp:pic\b/g)).toHaveLength(1);
    expect(section.match(/treatAsChar="1"/g)).toHaveLength(1);
    expect(section).not.toContain("<hp:lineBreak");
    for (const [page, { elements }] of result.canvasDocument.pages.entries()) {
      const paragraphs = [...inlineParagraphs(elements)];
      expect(paragraphs).toHaveLength(1);
      const [box] = paragraphs;
      expect(box.textRuns!.map(r => r.inlinePicture ? "\uFFFC" : r.text).join(""))
        .toBe(story.slice(page * capacity, (page + 1) * capacity));
      expect(box.bounds).toMatchObject({ x: 30, y: 30, width: 360 });
      // Only the page with the 36.21pt picture line needs the adjustment.
      // The text-only page must keep its own leading and ordinary pitch.
      const mixed = page === picturePage;
      const context = (result === via ? "Reimported" : "Direct") + " page " + (page + 1);
      expect(box.bounds.height, context).toBeCloseTo(rows * 27.67 + (mixed ? 8.54 : 0), 1);
      expect(box.firstLineLeadingPt, context).toBeCloseTo(mixed ? (second ? 0.77 : 0) : 4.37, 1);
      const pitch = rows === 3 ? 177 : second ? 224 : 154;
      expect(box.autoLineSpacingPct, context).toEqual([mixed ? pitch : 231]);
      if (mixed && rows === 3) expect(box.autoLineGapPt, context).toBeCloseTo(13.94, 2);
      else expect(box.autoLineGapPt, context).toBeUndefined();
    }
  }
});

async function mixedPages(bottom: number) {
  // Three 360pt lines fill the first page. The 16pt word starts the fourth
  // line and takes the same width as four ordinary 12pt syllables.
  const prefix = "일정".repeat(21);
  const afterPicture = "확인".repeat(22) + "연락처";
  const emphasis = "재검토";
  const suffix = "신청 ".repeat(29).trimEnd();
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace(/<\/w:p>[\s\S]*?(?=<w:sectPr>)/, "</w:p>")
    .replace('w:bottom="600"', `w:bottom="${bottom}"`)
    .replace('w:line="480" w:lineRule="exact"', 'w:line="320" w:lineRule="auto"')
    .replaceAll("Arial", "맑은 고딕").replaceAll('w:val="20"', 'w:val="24"')
    .replaceAll('cy="152400"', 'cy="304800"')
    .replace("Invoice 1048", prefix)
    .replace(/<w:r>[\s\S]*?<\/w:r>/g, run => !run.includes(" End") ? run :
      run.replace(" End", afterPicture) +
      run.replace(" End", emphasis).replaceAll('w:val="24"', 'w:val="32"') +
      run.replace(" End", suffix)));

  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await pipe.convertDocxToHwpx(output);
  return { results: [direct, via], prefix, afterPicture, emphasis, suffix };
}

it("restores mixed-size text spacing on the page after a tall inline picture", async () => {
  const { results, prefix, afterPicture, emphasis, suffix } = await mixedPages(7280);
  for (const result of results) {
    const pages = result.canvasDocument.pages.map(page => [...inlineParagraphs(page.elements)]);
    expect(pages.map(page => page.length)).toEqual([1, 1]);
    const [[picture], [text]] = pages;
    expect([picture, text].map(box => box.textRuns!.map(r => r.inlinePicture ? "\uFFFC" : r.text).join("")))
      .toEqual([prefix + "\uFFFC" + afterPicture, emphasis + suffix]);
    expect(text.textRuns!.filter(r => r.fontSizePt === 16).map(r => r.text)).toEqual([emphasis]);
    expect(picture.bounds.height).toBeCloseTo(91.54, 1);
    expect(picture.autoLineGapPt).toBeCloseTo(13.94, 2);
    // The text-only shape uses 16pt, 12pt, 12pt line metrics without
    // inheriting the preceding picture's extra gap or character offset.
    expect(text.bounds).toMatchObject({ x: 30, y: 30, width: 360 });
    expect(text.bounds.height).toBeCloseTo(92.22, 1);
    expect(text.firstLineLeadingPt).toBeCloseTo(5.83, 1);
    expect(text.autoLineSpacingPct).toEqual([225]);
    expect(text.autoLineGapPt).toBeUndefined();
    expect(text.textRuns!.every(r => r.hwpxHangulRatioPct === 103)).toBe(true);
  }
});

it("excludes only the trailing space of the actual last line when fitting a page", async () => {
  // A page has 83.5pt available. The third line needs 84.63pt in total,
  // even after deducting its own 6.92pt instead of the 16pt word's 9.22pt.
  const { results, prefix, afterPicture, emphasis, suffix } = await mixedPages(7530);
  for (const result of results) {
    const chunks = result.canvasDocument.pages.map(page => [...inlineParagraphs(page.elements)]
      .flatMap(box => box.textRuns!.map(r => r.inlinePicture ? "\uFFFC" : r.text)).join(""));
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toBe(prefix + "\uFFFC" + afterPicture.slice(0, 17));
    expect(chunks.join("")).toBe(prefix + "\uFFFC" + afterPicture + emphasis + suffix);
  }
});

async function spacedPicturePages(textPage: number) {
  // Each line has 27 syllables (one replaced by the picture) and seven
  // spaces. The next word cannot fit even at the Viewer's default width.
  const first = "기재하신 정보와 연락처를 확인하고 다음 단계로 진행해 주십시오 ";
  const last = "보내주신 자료를 검토하고 필요한 서류를 추가 요청할 예정입니다";
  const plain = first + last;
  const mixed = first + "담당자는 관련 자료를\uFFFC 확인하고 필요한 서류를 다시 요청합니다";
  const [left, right] = (textPage ? [mixed, plain] : [plain, mixed]).join(" ").split("\uFFFC");
  const zip = await JSZip.loadAsync(await makeInlineReport());
  const xml = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", xml.replace(/<\/w:p>[\s\S]*?(?=<w:sectPr>)/, "</w:p>")
    .replace('w:bottom="600"', 'w:bottom="7800"')
    .replace('w:line="480" w:lineRule="exact"', 'w:line="320" w:lineRule="auto"')
    .replaceAll("Arial", "맑은 고딕").replaceAll('w:val="20"', 'w:val="24"')
    .replaceAll('cy="152400"', 'cy="304800"')
    .replace("Invoice 1048", left).replace(" End", right));

  return { plain, source: await zip.generateAsync({ type: "nodebuffer" }) };
}

it.each([0, 1])("keeps the width of spaced Hangul on a text-only page of a picture paragraph (index %i)", async page => {
  const { plain, source } = await spacedPicturePages(page);
  const pipe = new CanvasPipeline();
  const renderer = new DocxCanvasRenderer();
  let data: Buffer = source;
  for (const route of ["direct", "round", "again"]) {
    const result = await pipe.convertDocxToHwpx(data);
    expect(result.canvasDocument.pages, route).toHaveLength(2);
    const [box] = inlineParagraphs(result.canvasDocument.pages[page].elements);
    expect(box.textRuns!.map(r => r.text).join("").trimEnd(), route).toBe(plain);
    expect(box.autoLineSpacingPct, route).toEqual([231]);
    expect(box.bounds.height, route).toBeCloseTo(55.33, 1);
    expect(box.textRuns!.map(r => r.hwpxHangulRatioPct ?? 100), route).toEqual([104, 104]);
    if (route !== "again") data = await renderer.renderToBuffer(result.canvasDocument);
  }
});

it("does not infer inline paragraph widths from a mismatched title or a resized label", async () => {
  const { source } = await spacedPicturePages(0);
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(source);
  const output = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const zip = await JSZip.loadAsync(output);
  const xml = await zip.file("word/document.xml")!.async("string");
  for (const changed of [xml.replace(/o:title="inline_[^"]+"/, 'o:title="Label"'),
    xml.replace(/;height:[\d.]+pt/, ";height:80pt")]) {
    expect(changed).not.toBe(xml);
    zip.file("word/document.xml", changed);
    const parsed = await pipe.convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const [box] = parsed.canvasDocument.pages[0].elements;
    expect(box.textRuns!.map(r => r.hwpxHangulRatioPct ?? 100)).toEqual([100, 100]);
    if (changed.includes('o:title="Label"')) expect(box.wordBoxWrap).toBeUndefined();
  }
});

it.each([false, true])("keeps text before a manual break in an image paragraph on the page, narrow = %s", async narrow => {
  const pkg = await JSZip.loadAsync(await makeInlineBreakReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  if (narrow) pkg.file("word/document.xml", xml.replace(/<w:pgMar\b[^>]*>/,
    '<w:pgMar w:top="600" w:bottom="600" w:left="40" w:right="60"/>'));
  const pipe = new CanvasPipeline();
  const writer = new DocxCanvasRenderer();
  let doc = (await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }))).canvasDocument;
  for (let pass = 0; pass < 5; pass++) {
    const result = await pipe.convertDocxToHwpx(await writer.renderToBuffer(doc));
    doc = result.canvasDocument;
    const boxes = doc.pages.flatMap(p => p.elements).filter(e => e.textRuns?.[0].text === "Section");
    expect(boxes.map(e => e.paragraphAlign)).toEqual(["left", "center", "right"]);
    expect(boxes.map(e => [e.bounds.x, e.bounds.width])).toEqual(narrow
      ? [[2, 418], [0, 419], [0, 417]] : [[30, 368], [26, 368], [22, 368]]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(9);
  }
});

it.each([
  ["full", 5, 3, 30],
  ["keep", 5, 3, 50],
  ["table", 5, 3, 30],
  ["pageBreakBefore", 3, 3, 30],
  ["empty", 5, 3, 50],
  ["fit", 4, 2, 70],
  ["leadingKeep", 2, 2, 50],
] as const)("counts manual blank lines around an inline picture at a page boundary (%s)", async (kind, breaks, count, y) => {
  const pkg = await JSZip.loadAsync(await makeInlineReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const drawing = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)![0];
  const line = (body: string, props = "") => '<w:p><w:pPr><w:widowControl w:val="0"/>' + props +
    '<w:spacing w:line="400" w:lineRule="exact" w:before="0" w:after="0"/></w:pPr><w:r>' + body + "</w:r></w:p>";
  const leading = kind === "leadingKeep";
  const lines = "<w:br/>".repeat(breaks);
  const picture = line(leading ? lines + drawing : drawing + lines, leading || kind === "keep" ? "<w:keepNext/>" : "");
  const tail = line("<w:t>Tail</w:t>", kind === "pageBreakBefore" ? "<w:pageBreakBefore/>" : "");
  const end = kind === "table" ? "<w:tbl><w:tr><w:tc>" + tail + "</w:tc></w:tr></w:tbl>" : tail;
  // The 60pt body holds three lines. Only one contains a picture.
  pkg.file("word/document.xml", xml.replace(/<w:body>[\s\S]*?(?=<w:sectPr>)/,
    "<w:body>" + picture + (kind === "empty" ? line("") : "") + end).replace('w:bottom="600"', 'w:bottom="8000"'));
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const again = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  for (const result of [direct, again]) {
    const pages = result.canvasDocument.pages;
    expect(pages.map(p => p.elements.length)).toEqual(leading ? [0, 2] : count === 3 ? [1, 0, 1] : [1, 1]);
    expect(pages[leading ? 1 : 0].elements[0].type).toBe("image");
    expect(pages.at(-1)!.elements.at(-1)!.bounds.y).toBe(y);
    const out = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await out.file("Contents/section0.xml")!.async("string");
    expect(section.match(/pageBreak="1"/g)).toHaveLength(count - 1);
    expect(section.match(/<hp:pic\b/g)).toHaveLength(1);
    expect(section.match(/<hp:t>Tail<\/hp:t>/g)).toHaveLength(1);
  }
});
