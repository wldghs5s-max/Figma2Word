import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { inlineParagraphs } from "../src/canvas/renderer/inlineParagraphs.js";
import { makeInlineReport } from "./fixtures/generalization/wordFlowReport.js";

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
