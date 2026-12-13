import JSZip from "jszip";
import { expect, it } from "vitest";
import type { CanvasTextRun } from "../src/canvas/types.js";
import { measureWordAutoLines, wordRunSlicer, wordTextLines, wordTextPages, wordTextWidth } from "../src/canvas/parser/wordTextLayout.js";
import { expandHangulRatios } from "../src/canvas/utils/scriptFonts.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { computeEastAsiaTextScalePct, DocxCanvasRenderer, doesRunNeedEastAsiaScale } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { makeHangulWidthReport, makeScriptFontsReport, makeScriptWrapReport, makeThemeFontsReport } from "./fixtures/generalization/wordFlowReport.js";

async function convert(docx: Buffer) {
  const result = await new CanvasPipeline().convertDocxToHwpx(docx);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  return {
    doc: result.canvasDocument, pages: result.canvasDocument.pages,
    header: await pkg.file("Contents/header.xml")!.async("string"),
    section: await pkg.file("Contents/section0.xml")!.async("string"),
  };
}

function faces(header: string, section: string, text: string) {
  const ids = [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]*)<\/hp:t>/g)]
    .filter(m => m[2] === text).map(m => m[1]);
  return ids.map(id => {
    const style = header.match(new RegExp('<hh:charPr id="' + id + '"[^>]*>([\\s\\S]*?)</hh:charPr>'))![1];
    const face = (slot: string) => {
      const index = style.match(new RegExp('<hh:fontRef [^>]*?\\b' + slot + '="(\\d+)"'))![1];
      const family = header.match(new RegExp('<hh:fontface lang="' + slot.toUpperCase() + '"[^>]*>([\\s\\S]*?)</hh:fontface>'))![1];
      return family.match(new RegExp('<hh:font id="' + index + '" face="([^"]+)"'))![1];
    };
    return [face("latin"), face("hangul"), face("hanja"), face("japanese")];
  });
}

async function automaticBody(lines: string[], family = "Apple SD Gothic Neo", rule = 320, bottom = 600) {
  const xml = '<w:document><w:body><w:p><w:pPr><w:spacing w:lineRule="auto" w:line="' + rule + '"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="' + family + '" w:hAnsi="' + family + '" w:eastAsia="' + family + '"/>' +
    '<w:sz w:val="26"/></w:rPr><w:t>' + lines.join("</w:t><w:br/><w:t>") + '</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="440"/></w:pPr><w:r><w:t>End</w:t></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/><w:pgMar w:top="600" w:bottom="' + bottom + '" w:left="600" w:right="600"/></w:sectPr>' +
    '</w:body></w:document>';
  return new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
}

it("advances following paragraphs by the measured automatic height and restores leading after Word export", async () => {
  const direct = await convert(await automaticBody(["본문", "검토"]));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  for (const { pages, header, section } of [direct, await convert(docx)]) {
    const [body, next] = pages[0].elements;
    expect(body.bounds.height).toBeCloseTo(54.08);
    expect(next.bounds.y - body.bounds.y).toBeCloseTo(54.08);
    expect(body.firstLineLeadingPt).toBeCloseTo(3.64);
    expect(section).toMatch(/<hp:textMargin\b[^>]*top="364"/);
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="208"');
  }
});

it.each(["body", "table"])("retains the Word font and spacing without an eastAsia override in a %s", async area => {
  const text = "가나다라마바 사아자차카타파하";
  const p = '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Apple SD Gothic Neo"/><w:sz w:val="24"/></w:rPr>' +
    '<w:t>' + text + '</w:t></w:r></w:p>';
  const body = area === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="3200"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const source = '<w:document><w:body>' + body + '<w:p><w:r><w:t>End</w:t></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="4400" w:h="9800"/><w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/>' +
    '</w:sectPr></w:body></w:document>';
  const direct = await convert(await new JSZip().file("word/document.xml", source).generateAsync({ type: "nodebuffer" }));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word).not.toContain("f2w:fitPct");
  for (const { header, section } of [direct, await convert(docx)]) {
    expect(faces(header, section, text)[0][1]).toBe("Apple SD 산돌고딕 Neo");
    expect(section).toMatch(/<hp:(?:textMargin|cellMargin)\b[^>]*top="336"/);
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="156"');
  }
});

it("keeps distinct high ANSI and implicit East Asian fonts on Word runs and terminal marks", async () => {
  const font = '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Courier New"/><w:sz w:val="24"/></w:rPr>';
  const source = '<w:document><w:body><w:p><w:pPr>' + font + '</w:pPr><w:r>' + font +
    '<w:t>검토 É</w:t><w:br/></w:r></w:p></w:body></w:document>';
  const direct = await convert(await new JSZip().file("word/document.xml", source).generateAsync({ type: "nodebuffer" }));
  const pkg = await new DocxCanvasRenderer().buildZip(direct.doc);
  const xml = await pkg.file("word/document.xml")!.async("string");
  expect(xml.match(/w:ascii="Arial" w:hAnsi="Courier New" w:eastAsia="Arial"/g)).toHaveLength(2);
});

it("keeps Word's automatic line multiple for plain text without inline drawings", async () => {
  for (const [font, multiple, text] of [["Apple SD Gothic Neo", 320, "본문"], ["Arial", 360, "Memo"]] as const) {
    const { doc } = await convert(await automaticBody([text, text], font, multiple));
    const docx = await new DocxCanvasRenderer().renderToBuffer(doc);
    const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
    expect(word).toContain('w:line="' + multiple + '" w:lineRule="auto"');
  }
});

it("keeps fractional percentages until emission and preserves compact Word line multiples", async () => {
  for (const [line, pct] of [[180, 86], [201, 96], [253, 121], [277, 133]]) {
    const direct = await convert(await automaticBody(["Plan", "Note"], "Arial", line));
    const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
    const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
    expect(word).toContain('w:line="' + line + '" w:lineRule="auto"');
    for (const { pages, header } of [direct, await convert(docx)]) {
      const [body, next] = pages[0].elements;
      expect(body.textRuns![0].lineHeightPct).toBe(line / 2);
      expect(body.bounds.height).toBeCloseTo(26 * (2355 / 2048) * line / 240, 1);
      expect(next.bounds.y - body.bounds.y).toBeCloseTo(body.bounds.height, 1);
      expect(header).toContain('<hh:lineSpacing type="PERCENT" value="' + pct + '"');
    }
  }
});

it("does not expand two compact wrapped lines into a single wider Word box", async () => {
  const text = "W".repeat(29) + " i";
  const direct = await convert(await automaticBody([text], "Arial", 180));
  const round = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const { pages, header } of [direct, round]) {
    const body = pages[0].elements[0];
    expect(body.bounds.width).toBe(360);
    expect(body.bounds.height).toBeCloseTo(22.42);
    expect(body.textRuns![0].text).toBe(text);
    expect(body.autoLineSpacingPct).toEqual([86]);
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="86"');
  }
});

it("emits a positive HWPX percentage when the Word multiple rounds below one percent", async () => {
  const direct = await convert(await automaticBody(["Memo", "Memo"], "Arial", 1));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word).toContain('w:line="1" w:lineRule="auto"');
  for (const { header } of [direct, await convert(docx)]) {
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="1"');
  }
});

it("preserves narrow and odd automatic multiples in table paragraphs, including unmeasured fonts", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const narrow = rows[0].replace('w:line="240"', 'w:line="180"');
  const odd = rows[0].replace('w:line="240"', 'w:line="253"');
  const plain = narrow.replaceAll("Apple SD Gothic Neo", "Unknown Face").replaceAll("보고", "Plan");
  pkg.file("word/document.xml", xml.replace(rows.join(""), narrow + odd + plain));
  const direct = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word.match(/w:line="180" w:lineRule="auto"/g)).toHaveLength(2);
  expect(word).toContain('w:line="253" w:lineRule="auto"');
  for (const { pages, header } of [direct, await convert(docx)]) {
    const grid = pages[0].elements[0].tableData!;
    expect(grid.cells.map(row => row[0].paragraphLayouts![0].lineHeightPct)).toEqual([90, 126.5, 90]);
    expect(grid.rowHeightsPt![0]).toBeCloseTo(30.42);
    expect(grid.rowHeightsPt![1]).toBeCloseTo(42.757, 1);
    expect(grid.rowHeightsPt![2]).toBeCloseTo(23.4);
    for (const pct of [117, 164, 90]) expect(header).toContain('<hh:lineSpacing type="PERCENT" value="' + pct + '"');
  }
});

it("measures automatic Latin text using the Latin font height on both routes", async () => {
  for (const family of ["Arial", "Times New Roman"]) {
    const direct = await convert(await automaticBody(["Memo", "Note"], family, 360));
    const round = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
    for (const { pages, header } of [direct, round]) {
      expect(pages[0].elements[0].bounds.height).toBeCloseTo(44.85);
      expect(header).toContain('<hh:lineSpacing type="PERCENT" value="172"');
    }
  }
});

it("measures both scripts across a soft wrap without inserting a hard break", async () => {
  const pkg = await JSZip.loadAsync(await makeScriptWrapReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", xml.replaceAll('w:line="440" w:lineRule="exact"', 'w:line="320" w:lineRule="auto"'));
  const direct = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const round = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const { pages, section } of [direct, round]) {
    const body = pages[0].elements[2];
    expect(body.bounds.height).toBeCloseTo(42.33);
    expect(body.autoLineSpacingPct).toEqual([182]);
    expect(body.textRuns![0].text).not.toContain("\n");
    expect(section).toContain("<hp:t>" + body.textRuns![0].text + "</hp:t>");
  }
});

it("excludes only the last line's extra multiple when fitting a page and keeps each line once", async () => {
  const lines = Array.from({ length: 18 }, (_, i) => "항목 " + (i + 1));
  // Sixteen lines take 432.64pt, but the last line's 6.76pt of extra
  // spacing can extend past the text area. Word fits 16 at 426pt, 15 at 425pt.
  for (const [available, split] of [[426, 16], [425, 15]]) {
    const input = await automaticBody(lines, "Apple SD Gothic Neo", 320, (460 - available) * 20);
    const { pages } = await convert(input);
    expect(pages).toHaveLength(2);
    for (const [i, page] of pages.entries()) {
      const body = page.elements[0];
      const slice = i ? lines.slice(split) : lines.slice(0, split);
      expect(body.textRuns!.map(r => r.text).join("")).toBe(slice.join("\n"));
      expect(body.firstLineLeadingPt).toBeCloseTo(3.64);
      expect(body.bounds.height).toBeCloseTo(27.04 * slice.length);
      expect(body.autoLineSpacingPct).toEqual(slice.map(() => 208));
    }
  }
});

async function automaticTable() {
  const row = (latin: string, east: string, text: string, spacing = 240, rule = "auto") =>
    '<w:tr><w:tc><w:p><w:pPr><w:spacing w:lineRule="' + rule + '" w:line="' + spacing + '"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="' + latin + '" w:hAnsi="' + latin + '" w:eastAsia="' + east + '"/>' +
    '<w:sz w:val="26"/></w:rPr><w:t>' + text.replaceAll("\n", "</w:t><w:br/><w:t>") + '</w:t></w:r></w:p></w:tc></w:tr>';
  const apple = "Apple SD Gothic Neo";
  const xml = "<w:document><w:body><w:tbl>" +
    row(apple, apple, "보고\n보고") + row(apple, apple, "Plan", 320) +
    row("Arial", apple, "보고\n\n보고") + row("Arial", apple, "Plan") +
    row("Arial", "Nanum Gothic", "보고", 320) + row("Arial", "나눔명조", "보고", 320) +
    row("Arial", "AppleGothic", "보고") + row(apple, apple, "보고", 400, "exact") +
    "</w:tbl></w:body></w:document>";
  return new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
}

async function mixedSizes(spans: Array<[number, string, string?]>, cell = false, spacing = 240, width = 360) {
  const runs = spans.map(([pt, text, face = "맑은 고딕"]) =>
    '<w:r><w:rPr><w:rFonts w:ascii="' + face + '" w:eastAsia="' + face + '"/><w:sz w:val="' + pt * 2 +
    '"/></w:rPr><w:t>' + text.replaceAll("\n", "</w:t><w:br/><w:t>") + "</w:t></w:r>").join("");
  const p = '<w:p><w:pPr><w:spacing w:lineRule="auto" w:line="' + spacing + '"/></w:pPr>' + runs + '</w:p>';
  const body = cell ? "<w:tbl><w:tr><w:tc>" + p + "</w:tc></w:tr></w:tbl>" : p;
  const xml = "<w:document><w:body>" + body +
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="440"/></w:pPr><w:r><w:t>End</w:t></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="' + (width + 60) * 20 + '" w:h="9800"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>';
  const direct = await convert(await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" }));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  return [direct, await convert(docx)];
}

it("preserves the spelling of the Word family when its localized line pitch differs", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const english = rows[5].replace("나눔명조", "Nanum Myeongjo");
  pkg.file("word/document.xml", xml.replace(rows.join(""), rows[5] + english));
  const direct = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word).toContain('w:eastAsia="나눔명조"');
  for (const { pages } of [direct, await convert(docx)]) {
    const grid = pages[0].elements[0].tableData!;
    expect(grid.rowHeightsPt![0]).toBeCloseTo(22.53, 1);
    expect(grid.rowHeightsPt![1]).toBeCloseTo(25.92, 1);
    expect(grid.cells.map(row => row[0].paragraphLayouts![0].autoLines?.metrics?.spacingPct)).toEqual([[173], [199]]);
  }
});

it("accounts for changing leading when the next automatic line has larger text", async () => {
  for (const { pages } of await mixedSizes([[10, "보고\n"], [17, "확인"]], true)) {
    const grid = pages[0].elements[0].tableData!;
    expect(grid.rowHeightsPt![0]).toBeCloseTo(46.686, 1);
    expect(grid.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.spacingPct).toEqual([198, 173]);
  }
});

it("uses the largest text on each automatic line for mixed-size body paragraphs", async () => {
  const results = await mixedSizes([[12, "문"], [16, "서\n"], [12, "확"], [9, "인"]]);
  for (const { pages } of results) {
    const [body, end] = pages[0].elements;
    expect(end.bounds.y - body.bounds.y).toBeCloseTo(48.415, 1);
    expect(body.firstLineLeadingPt).toBeCloseTo(5.833);
    expect(body.textRuns!.map(r => r.text).join("")).toBe("문서\n확인");
    expect(body.textRuns!.map(r => r.fontSizePt)).toEqual([12, 16, 12, 9]);
    expect(body.textRuns!.every(r => r.lineHeightPct === 120)).toBe(true);
  }
});

it("uses the size of the intervening break in a mixed-size automatic table cell", async () => {
  const results = await mixedSizes([[13, "보"], [17, "고\n"], [13, "\n보"], [17, "고"]], true);
  for (const { pages, header, section } of results) {
    const grid = pages[0].elements[0].tableData!;
    const layout = grid.cells[0][0].paragraphLayouts![0].autoLines;
    // The second break is 13pt. The visible lines on either side are 17pt.
    expect(grid.rowHeightsPt![0]).toBeCloseTo(81.268, 1);
    expect(layout?.metrics?.totalHeightPt).toBeCloseTo(81.268);
    expect(layout?.metrics?.lastTrailingPt).toBeCloseTo(6.197);
    const blank = section.match(/<hp:run charPrIDRef="(\d+)"><hp:t\/><\/hp:run>/)![1];
    expect(header).toContain('<hh:charPr id="' + blank + '" height="1300"');
  }
});

it("measures the font and size of each run together on a multilingual line", async () => {
  for (const { pages } of await mixedSizes([[10, "문서"], [16, "Memo", "Arial"]])) {
    const [body, end] = pages[0].elements;
    // Arial supplies the ascent and Malgun Gothic supplies the descent.
    expect(end.bounds.y - body.bounds.y).toBeCloseTo(19.42, 1);
    expect(body.autoLineSpacingPct).toEqual([121]);
  }
});

it("combines the ascent and descent of different fonts in an automatic table cell", async () => {
  for (const { pages } of await mixedSizes([[10, "보"], [16, "Hi", "Arial"]], true)) {
    const grid = pages[0].elements[0].tableData!;
    const metrics = grid.cells[0][0].paragraphLayouts![0].autoLines?.metrics;
    expect(grid.rowHeightsPt![0]).toBeCloseTo(19.42, 1);
    expect(metrics?.firstLeadingPt).toBeCloseTo(1.199);
    expect(metrics?.lastTrailingPt).toBeCloseTo(2.22, 1);
  }
});

it("keeps a line's measured height independent of font sizes after a hard break", async () => {
  const pair: Array<[number, string, string]> = [[13, "첫", "맑은 고딕"], [13, "줄", "Apple SD Gothic Neo"]];
  const [alone] = await mixedSizes(pair);
  const [more] = await mixedSizes([...pair, [13, "\n"], [17, "끝"]]);
  expect(more.pages[0].elements[0].bounds.height - alone.pages[0].elements[0].bounds.height).toBeCloseTo(29.395, 1);
});

it("uses the largest em as the HWPX reference when the smaller font has the greater ascent", async () => {
  const text: Array<[number, string, string]> = [[12, "보", "맑은 고딕"], [16, "Hi", "Times New Roman"]];
  for (const { pages } of await mixedSizes(text)) {
    const body = pages[0].elements[0];
    expect(body.bounds.height).toBeCloseTo(20.75, 1);
    expect(body.firstLineLeadingPt).toBeCloseTo(1.2, 1);
  }
  for (const { pages } of await mixedSizes(text, true)) {
    const grid = pages[0].elements[0].tableData!;
    expect(grid.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.firstLeadingPt).toBeCloseTo(1.2, 1);
  }
});

it("keeps a mixed-size soft wrap editable and uses the smaller last line in the total", async () => {
  const results = await mixedSizes([[17, "가".repeat(20)], [10, "나".repeat(3)]]);
  for (const { pages, section } of results) {
    const [body, end] = pages[0].elements;
    expect(end.bounds.y - body.bounds.y).toBeCloseTo(46.686, 1);
    expect(body.bounds.width).toBeCloseTo(360);
    expect(body.autoLineSpacingPct).toHaveLength(1);
    expect(body.textRuns!.map(r => r.text).join("")).toBe("가".repeat(20) + "나나나");
    expect(section).toContain("<hp:t>나나나</hp:t>");
  }
});

it("paginates mixed-size automatic lines without carrying leading across the page break", async () => {
  const lines = Array.from({ length: 20 }, (_, i) => "문단 " + (i + 1));
  const spans = lines.map((line, i): [number, string] => [i % 2 ? 17 : 10, line + (i < 19 ? "\n" : "")]);
  for (const { pages } of await mixedSizes(spans)) {
    expect(pages).toHaveLength(2);
    for (const [i, page] of pages.entries()) {
      const body = page.elements[0];
      const part = i ? lines.slice(18) : lines.slice(0, 18);
      expect(body.textRuns!.map(run => run.text).join("")).toBe(part.join("\n"));
      expect(body.firstLineLeadingPt).toBeCloseTo(3.646, 1);
      expect(body.bounds.height).toBeCloseTo(i ? 46.686 : 420.172, 1);
      expect(body.autoLineSpacingPct).toHaveLength(part.length);
      expect(body.autoLineSpacingPct!.at(-1)).toBe(173);
    }
  }
});

it("restores the measured Hangul advance only for soft-wrapped Malgun Gothic", async () => {
  const spans: Array<[number, string]> = [[10, "가".repeat(35)], [17, "나다라"]];
  for (const { header, pages } of await mixedSizes(spans)) {
    const body = pages[0].elements[0];
    expect(body.textRuns!.map(r => r.text).join("")).toBe("가".repeat(35) + "나다라");
    expect(header).toContain('<hh:ratio hangul="103" latin="100"');
  }
  for (const { header } of await mixedSizes([[10, "가\n"], [17, "나다라"]])) {
    expect(header).not.toContain('<hh:ratio hangul="103"');
  }
});

it("distinguishes explicit Malgun Gothic from fallback glyphs across localized Word names", async () => {
  for (const face of ["맑은 고딕", "Malgun Gothic", "MalgunGothic"]) {
    const direct = await convert(await automaticBody(["보고", "업무 Memo"], face, 320));
    const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
    const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
    expect(xml).toContain('w:eastAsia="' + face + '"');
    for (const { pages, header } of [direct, await convert(docx)]) {
      const [body, next] = pages[0].elements;
      expect(next.bounds.y - body.bounds.y).toBeCloseTo(59.94, 1);
      expect(body.autoLineSpacingPct).toEqual([231, 231]);
      expect(header).toContain('<hh:lineSpacing type="PERCENT" value="231"');
    }
  }
});

it("reserves the full height of a Malgun Gothic cell including its blank manual line", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const row = rows[2].replaceAll("Arial", "Malgun Gothic").replaceAll("Apple SD Gothic Neo", "맑은 고딕");
  pkg.file("word/document.xml", xml.replace(rows.join(""), row));
  const direct = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const round = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const { pages, header, section } of [direct, round]) {
    const grid = pages[0].elements[0].tableData!;
    expect(grid.rowHeightsPt![0]).toBeCloseTo(67.435, 1);
    expect(grid.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.spacingPct).toEqual([173, 173, 173]);
    expect(faces(header, section, "보고")[0].slice(0, 2)).toEqual(["맑은 고딕", "맑은 고딕"]);
  }
});

it("measures Hangul fallback in Word body text without replacing the source font", async () => {
  for (const face of ["Arial", "Times New Roman", "Courier New", "Helvetica", "Calibri"]) {
    const direct = await convert(await automaticBody(["보고", "업무 Memo"], face, 320));
    const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
    const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
    expect(xml).toContain('w:eastAsia="' + face + '"');
    for (const { pages, header } of [direct, await convert(docx)]) {
      const [body, next] = pages[0].elements;
      expect(body.bounds.height).toBeCloseTo(45.067);
      expect(next.bounds.y - body.bounds.y).toBeCloseTo(45.067, 1);
      expect(body.textRuns![0].eastAsiaFontFamily).toBe(face);
      expect(header).toContain('<hh:lineSpacing type="PERCENT" value="173"');
    }
  }
});

it("applies the fallback only to Hangul in the East Asian slot, retaining the empty line face", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const mixed = rows[2].replace('w:ascii="Arial" w:hAnsi="Arial"', 'w:ascii="AppleGothic" w:hAnsi="AppleGothic"')
    .replace('w:eastAsia="Apple SD Gothic Neo"', 'w:eastAsia="Arial"');
  const plain = rows[0].replaceAll("Apple SD Gothic Neo", "Arial");
  const other = plain.replaceAll("보고", "報告");
  pkg.file("word/document.xml", xml.replace(rows.join(""), mixed + plain + other));
  const direct = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const round = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const { pages, header } of [direct, round]) {
    const table = pages[0].elements[0].tableData!;
    expect(table.rowHeightsPt![0]).toBeCloseTo(54.35, 1);
    expect(table.rowHeightsPt![1]).toBeCloseTo(33.8);
    const percentages = table.cells.map(row => row[0].paragraphLayouts![0].autoLines?.metrics?.spacingPct);
    expect(percentages).toEqual([[130, 158, 130], [130, 130], undefined]);
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="130"');
  }
});

it("measures automatic cell lines with the font actually used on each line", async () => {
  const { pages } = await convert(await automaticTable());
  const table = pages[0].elements[0].tableData!;
  // An empty manual line in the mixed run uses the Latin slot.
  const expected = [40.56, 27.04, 56.16, 15.6, 25.91, 22.53, 20.55, 20];
  expect(table.rowHeightsPt).toHaveLength(expected.length);
  table.rowHeightsPt!.forEach((height, i) => expect(height).toBeCloseTo(expected[i], 1));
  expect(table.cells[1][0].paragraphLayouts![0].lineHeightPct).toBe(160);
});

it("exports font-specific spacing to both HWPX routes while retaining Word line multiples", async () => {
  const direct = await convert(await automaticTable());
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(word.match(/w:line="320" w:lineRule="auto"/g)).toHaveLength(3);
  for (const { header, section } of [direct, await convert(docx)]) {
    const styles = new Map([...header.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:paraPr>/g)]
      .map(m => [m[1], m[2]]));
    const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    const values = cells.map(c => [...c.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)]
      .map(m => Number(styles.get(m[1])!.match(/<hh:lineSpacing type="\w+" value="(\d+)"/)![1])));
    expect(values).toEqual([[156, 156], [208], [156, 120, 156], [120], [199], [173], [158], [4000]]);
    expect(cells[0]).toMatch(/<hp:cellMargin\b[^>]*top="364"/);
  }
});

it("uses the break style for trailing empty lines and avoids inferring other scripts from a Latin face", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const end = rows[2].replace("<w:br/><w:t>보고</w:t>", "<w:br/>");
  const other = rows[1].replace('w:eastAsia="Apple SD Gothic Neo"', 'w:eastAsia="Arial"');
  pkg.file("word/document.xml", xml.replace(rows.join(""), end + other.replace("Plan", "報告") + other.replace("Plan", "かな")));
  const { pages } = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const table = pages[0].elements[0].tableData!;
  expect(table.cells[0][0].paragraphLayouts![0].autoLines?.metrics?.spacingPct).toEqual([156, 120, 120]);
  expect(table.rowHeightsPt![0]).toBeCloseTo(51.48);
  for (const row of table.cells.slice(1)) expect(row[0].paragraphLayouts![0].autoLines?.metrics).toBeUndefined();
});

it("keeps automatic soft wraps editable and does not add leading beyond an exact row", async () => {
  const pkg = await JSZip.loadAsync(await automaticTable());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  const row = rows[0].replace(/<w:t>[\s\S]*?<\/w:r>/, "<w:t>가나다라마바</w:t></w:r>");
  const tight = row.replace("가나다라마바", "가").replace("<w:tr>",
    '<w:tr><w:trPr><w:trHeight w:val="260" w:hRule="exact"/></w:trPr>');
  pkg.file("word/document.xml", xml.replace(rows.join(""),
    '<w:tblGrid><w:gridCol w:w="800"/></w:tblGrid>' + row + tight));
  const { pages, section } = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const table = pages[0].elements[0].tableData!;
  expect(table.rowHeightsPt![0]).toBeCloseTo(60.84);
  expect(table.rowHeightsPt![1]).toBe(13);
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  expect(cells[0].match(/<hp:p\b/g)).toHaveLength(1);
  expect(cells[0]).toContain("<hp:t>가나다라마바</hp:t>");
  expect(cells[1]).toMatch(/<hp:cellMargin\b[^>]*top="0"/);
});

it("keeps mixed text editable in one run with separate Latin and East Asian references in body and table", async () => {
  const { doc, pages, header, section } = await convert(await makeScriptFontsReport());
  const label = "일정 확인  WWW MMM WWW MMM";
  const runs = pages[0].elements.map(e => e.textRuns?.[0]).filter(r => r?.text === label);
  expect(runs.map(r => [r!.fontFamily, r!.eastAsiaFontFamily])).toEqual([
    ["Courier New", "Nanum Gothic"], ["Arial", "Nanum Gothic"], ["Times New Roman", "Nanum Myeongjo"],
  ]);
  const expected = [
    ["Courier New", "나눔고딕", "나눔고딕", "나눔고딕"],
    ["Arial", "나눔고딕", "나눔고딕", "나눔고딕"],
    ["Times New Roman", "나눔명조", "나눔명조", "나눔명조"],
  ];
  expect(faces(header, section, label)).toEqual([...expected, ...expected]);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(10);
  expect(doesRunNeedEastAsiaScale(runs[0]!)).toBe(false);
  const word = await (await new DocxCanvasRenderer().buildZip(doc)).file("word/document.xml")!.async("string");
  expect(word).toContain('w:ascii="Courier New" w:hAnsi="Courier New" w:eastAsia="Nanum Gothic"');
});

it("measures narrow and wide Latin letters in Korean paragraphs before choosing the page boundary", async () => {
  const { pages } = await convert(await makeScriptWrapReport());
  expect(pages.map(p => p.elements.length)).toEqual([13, 3]);
  expect(pages[0].elements.slice(0, 4).map(e => e.bounds.height)).toEqual([22, 22, 44, 22]);
  expect(pages[1].elements[0].textRuns![0].text).toBe("Row 7");
});

it("inherits font slots independently across defaults, paragraph and character styles and run overrides", async () => {
  const pkg = new JSZip();
  pkg.file("word/styles.xml", `<w:styles>
    <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="Nanum Gothic"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:rFonts w:ascii="Courier New"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="Base"/><w:rPr><w:rFonts w:eastAsia="Nanum Myeongjo"/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="Em"><w:rPr><w:rFonts w:ascii="Times New Roman"/></w:rPr></w:style>
  </w:styles>`);
  pkg.file("word/document.xml", `<w:document><w:body>
    <w:p><w:r><w:t>기본 A</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr>
      <w:r><w:t>상속 B</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Em"/></w:rPr><w:t>강조 C</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Em"/><w:rFonts w:eastAsia="A &amp; B"/></w:rPr><w:t>지정 D</w:t></w:r>
      <w:r><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr><w:t>영문 E</w:t></w:r>
    </w:p></w:body></w:document>`);
  const { pages, header, section } = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  const runs = pages[0].elements.flatMap(e => e.textRuns!);
  expect(runs.map(r => [r.fontFamily, r.eastAsiaFontFamily])).toEqual([
    ["Arial", "Nanum Gothic"], ["Courier New", "Nanum Myeongjo"], ["Times New Roman", "Nanum Myeongjo"],
    ["Times New Roman", "A & B"], ["Arial", "Nanum Myeongjo"],
  ]);
  expect(faces(header, section, "지정 D")[0].slice(0, 2)).toEqual(["Times New Roman", "A &amp; B"]);
});

it("measures Hangul with the East Asian face and keeps the native family names on DOCX export", async () => {
  const { pages, header, doc } = await convert(await makeHangulWidthReport());
  expect(pages).toHaveLength(1);
  expect(pages[0].elements.filter((_, i) => i % 2 === 0).map(e => e.bounds.height)).toEqual([22, 44, 22, 44, 22, 44]);
  for (const face of ["나눔고딕", "나눔명조", "Apple SD 산돌고딕 Neo"]) expect(header).toContain('face="' + face + '"');
  const word = await (await new DocxCanvasRenderer().buildZip(doc)).file("word/document.xml")!.async("string");
  for (const face of ["Nanum Gothic", "Nanum Myeongjo", "Apple SD Gothic Neo"]) expect(word).toContain('w:eastAsia="' + face + '"');
});

it("resolves the linked theme and its Korean supplemental fonts ahead of cached run faces", async () => {
  const { pages, header, section } = await convert(await makeThemeFontsReport());
  const first = pages[0].elements[0].textRuns![0];
  expect([first.fontFamily, first.highAnsiFontFamily, first.eastAsiaFontFamily])
    .toEqual(["Courier New", "Courier New", "Nanum Gothic"]);
  const refs = faces(header, section, "일정 확인  WWW MMM WWW MMM");
  expect(refs.map(row => row.slice(0, 2))).toEqual([
    ["Courier New", "나눔고딕"], ["Arial", "나눔명조"], ["Arial", "나눔명조"],
    ["Courier New", "나눔고딕"], ["Arial", "나눔명조"], ["Arial", "나눔명조"],
  ]);
});

it("uses the high ANSI face for accented letters without splitting the Canvas text or duplicating an image", async () => {
  const pkg = await JSZip.loadAsync(await makeScriptFontsReport());
  const document = await pkg.file("word/document.xml")!.async("string");
  const text = "Résumé Ωμέγα Über 한글";
  pkg.file("word/document.xml", document.replace(/<w:rFonts\b[^>]*\/>/,
    '<w:rFonts w:ascii="Arial" w:hAnsi="Courier New" w:eastAsia="Nanum Gothic"/>')
    .replace("일정 확인  WWW MMM WWW MMM", text));
  const { pages, header, section } = await convert(await pkg.generateAsync({ type: "nodebuffer" }));
  expect(pages[0].elements[0].textRuns![0].text).toBe(text);
  expect(faces(header, section, "é").map(f => f[0])).toEqual(["Courier New", "Courier New"]);
  expect(faces(header, section, "Ü")[0][0]).toBe("Courier New");
  expect(faces(header, section, "sum")[0][0]).toBe("Arial");
  expect(section.match(/<hp:pic\b/g)).toHaveLength(10);
  const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
  const words = [...box.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
  expect(words).toBe(text + " 끝");
});

it("keeps the document default for Korean separate from the Latin language on Word re-export", async () => {
  const { doc } = await convert(await makeHangulWidthReport());
  const zip = await new DocxCanvasRenderer().buildZip(doc);
  const styles = await zip.file("word/styles.xml")!.async("string");
  expect(styles).toContain('w:eastAsia="ko-KR"');
  expect(styles).not.toContain('w:val="ko-KR"');
  const reopened = await convert(await zip.generateAsync({ type: "nodebuffer" }));
  const runs = reopened.pages[0].elements.flatMap(e => e.textRuns ?? []);
  expect(runs.filter(r => r.text.startsWith("가나다")).map(r => r.eastAsiaFontFamily)).toEqual([
    "Nanum Gothic", "Nanum Gothic", "Nanum Myeongjo", "Nanum Myeongjo", "Apple SD Gothic Neo", "Apple SD Gothic Neo",
  ]);
  expect(runs.every(r => r.fontFamily === "Arial")).toBe(true);
});

it("retains the grid width of cells containing different fonts and pictures on DOCX export", async () => {
  const { doc } = await convert(await makeScriptFontsReport());
  const word = await (await new DocxCanvasRenderer().buildZip(doc)).file("word/document.xml")!.async("string");
  const cells = [...word.matchAll(/<v:rect\b[^>]*alt="[^"]*_c_\d+_\d+"[^>]*>/g)].map(m => m[0]);
  expect(cells).toHaveLength(5);
  for (const cell of cells) {
    expect(cell).toContain("width:360.000pt");
    expect(cell).toContain("mso-wrap-style:square");
  }
});

it("uses cached faces for missing themes and a linked theme's explicit East Asian face when available", async () => {
  const cached = await JSZip.loadAsync(await makeThemeFontsReport());
  cached.remove("word/theme/alternate.xml");
  const fallback = await convert(await cached.generateAsync({ type: "nodebuffer" }));
  expect(fallback.pages[0].elements[0].textRuns![0]).toMatchObject({
    fontFamily: "Times New Roman", eastAsiaFontFamily: "AppleMyungjo",
  });

  const explicit = await JSZip.loadAsync(await makeThemeFontsReport());
  const theme = await explicit.file("word/theme/alternate.xml")!.async("string");
  explicit.file("word/theme/alternate.xml", theme.replace('<a:ea typeface=""/>', '<a:ea typeface="Apple SD Gothic Neo"/>'));
  const override = await convert(await explicit.generateAsync({ type: "nodebuffer" }));
  expect(override.pages[0].elements[0].textRuns![0]).toMatchObject({
    fontFamily: "Courier New", eastAsiaFontFamily: "Apple SD Gothic Neo",
  });
});

it("preserves the positions and widths of short, single-line Word cells with different alignments", async () => {
  const { doc } = await convert(await makeScriptFontsReport());
  const table = doc.pages[0].elements.find(e => e.tableData)!;
  doc.pages[0].elements = [table];
  table.bounds = { x: 30, y: 38, width: 360, height: 18 };
  const colWidthsPt = [108, 144, 108];
  const alignments = ["left", "center", "right"] as const;
  table.tableData = {
    rowCount: 1, colCount: 3, colWidthsPt, rowHeightsPt: [18],
    cells: [colWidthsPt.map((widthPt, col) => ({
      row: 0, col, widthPt, heightPt: 18, singleLine: true, align: alignments[col],
      textAutoResize: "WIDTH_AND_HEIGHT", textRuns: [{ text: ["항목", "Review", "완료"][col], fontSizePt: 11 }],
    }))],
  };
  const word = await (await new DocxCanvasRenderer().buildZip(doc)).file("word/document.xml")!.async("string");
  const cells = [...word.matchAll(/<v:rect\b[^>]*alt="[^"]*_c_\d+_\d+"[^>]*>/g)].map(m => m[0]);
  expect(cells).toHaveLength(3);
  for (const [col, cell] of cells.entries()) {
    expect(cell).toContain("margin-left:" + [30, 138, 282][col] + ".000pt");
    expect(cell).toContain("width:" + colWidthsPt[col] + ".000pt");
    expect(cell).toContain("mso-wrap-style:square");
  }
});

it("uses the high ANSI advance before wrapping and leaves combining marks attached", async () => {
  const zip = new JSZip();
  const row = (text: string) => '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Courier New"/><w:sz w:val="24"/></w:rPr>' +
    '<w:t>' + text + '</w:t></w:r></w:p>';
  zip.file("word/document.xml", '<w:document><w:body>' + row("Ü".repeat(49)) + row("Ü".repeat(50)) +
    row("aÉ\u0301e\u0301") + '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>');
  const { pages, header, section } = await convert(await zip.generateAsync({ type: "nodebuffer" }));
  expect(pages[0].elements.map(e => e.bounds.height)).toEqual([20, 40, 20]);
  expect(faces(header, section, "É\u0301")[0][0]).toBe("Courier New");
  expect(faces(header, section, "e\u0301")[0][0]).toBe("Arial");
});

it("retains Word default language slots while leaving the existing Figma export defaults alone", async () => {
  const source = new JSZip().file("word/document.xml",
    "<w:document><w:body><w:p><w:r><w:t>Résumé</w:t></w:r></w:p></w:body></w:document>");
  source.file("word/styles.xml", '<w:styles><w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:lang w:val="fr-FR" w:eastAsia="ja-JP" w:bidi="he-IL"/>' +
    '</w:rPr></w:rPrDefault></w:docDefaults></w:styles>');
  const { doc } = await convert(await source.generateAsync({ type: "nodebuffer" }));
  const renderer = new DocxCanvasRenderer();
  const native = await (await renderer.buildZip(doc)).file("word/styles.xml")!.async("string");
  expect(native).toContain('<w:lang w:val="fr-FR" w:eastAsia="ja-JP" w:bidi="he-IL"/>');
  const fromFigma = await new CanvasPipeline().convertFigma({
    id: "form", name: "Form", type: "FRAME", visible: true,
    absoluteBoundingBox: { x: 0, y: 0, width: 600, height: 700 },
    children: [{
      id: "label", name: "Name", type: "TEXT", visible: true, characters: "성명 (Full Name)",
      absoluteBoundingBox: { x: 80, y: 100, width: 160, height: 24 },
      style: { fontFamily: "Inter", fontSize: 16 },
    }],
  }, { format: "docx" });
  const figma = await (await JSZip.loadAsync(fromFigma.docxBuffer!)).file("word/styles.xml")!.async("string");
  expect(figma).toContain('<w:lang w:val="ko-KR" w:eastAsia="ko-KR" w:bidi="ar-SA"/>');
});

it.each([
  ["Courier New", 1.1328, 151],
  ["Calibri", 1.2207, 163],
  ["Helvetica", 1.21, 161],
] as const)("keeps the measured %s pitch for automatic lines without pictures", async (face, pitch, pct) => {
  const initial = await convert(await automaticBody(["Plan", "Note"], face, 320));
  const word = await new DocxCanvasRenderer().renderToBuffer(initial.doc);
  for (const { pages, header } of [initial, await convert(word)]) {
    const body = pages[0].elements[0];
    expect(body.bounds.height).toBeCloseTo(26 * pitch * 320 / 240, 1);
    expect(body.textRuns![0].fontFamily).toBe(face);
    expect(header).toContain('<hh:lineSpacing type="PERCENT" value="' + pct + '"');
  }
});

it("fits Calibri paragraphs by glyph width and honors the page boundary on both routes", async () => {
  const text = "Please submit the initial filing for invoice by Friday.";
  const input = await automaticBody([text], "Calibri", 240, (460 - 40) * 20);
  const direct = await convert(input);
  const via = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const { pages, section } of [direct, via]) {
    expect(pages).toHaveLength(1);
    const [body, end] = pages[0].elements;
    expect(body.bounds.height).toBeCloseTo(15.87, 1);
    expect(end.bounds.y - body.bounds.y).toBeCloseTo(15.87, 1);
    expect(section).toContain("<hp:t>" + text + "</hp:t>");
  }
});

it("keeps Calibri as the primary face and limits the optional substitute to Latin prose", async () => {
  const text = "Please confirm invoice 1048";
  const direct = await convert(await automaticBody([text], "Calibri", 240));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(xml).toContain('w:ascii="Calibri"');
  expect(xml).not.toContain("Gill Sans");
  for (const { header, section } of [direct, await convert(docx)]) {
    expect(faces(header, section, text)).toEqual([Array(4).fill("Calibri")]);
    const latin = header.match(/<hh:fontface lang="LATIN"[^>]*>[\s\S]*?<\/hh:fontface>/)![0];
    expect(latin).toContain('face="Calibri" type="TTF" isEmbedded="0"><hh:substFont face="Gill Sans" type="TTF" isEmbedded="0"/></hh:font>');
    expect(header.match(/<hh:substFont\b/g)).toHaveLength(1);
    expect(header).not.toMatch(/<hh:ratio [^>]*latin="(?!100")/);
  }
});

it("leaves native fallback in place for capitals, Hangul and unrelated Latin faces", async () => {
  for (const [text, face] of [["MWW WMW MW total", "Calibri"], ["내역 확인", "Calibri"], ["Memo", "Arial"]]) {
    const { header } = await convert(await automaticBody([text], face, 240));
    expect(header).not.toContain("substFont");
  }
});

it("uses the ASCII font slot for spaces in Korean text, including tracking and trimming", () => {
  for (const [fontFamily, space] of [
    ["Malgun Gothic", 3.516], ["나눔고딕", 2.8], ["Nanum Myeongjo", 2.998], ["Apple SD Gothic Neo", 2.63],
  ] as const) {
    const run = { text: " ", fontSizePt: 10, fontFamily, letterSpacingPt: 0.3 };
    expect(wordTextWidth([run])).toBeCloseTo(space + 0.3, 2);
    expect(wordTextWidth([run], true)).toBe(0);
    expect(wordTextWidth([{ ...run, fontFamily: "Arial", eastAsiaFontFamily: fontFamily }])).toBeCloseTo(3.08);
  }
});

it.each([
  ["Malgun Gothic", 2048, 4033, 4353, 60.75],
  ["나눔고딕", 1000, 2180, 2180, 69.084],
  ["Apple SD Gothic Neo", 1000, 1663, 1788, 56.532],
] as const)("uses the %s ASCII slot for dates and mixed identifiers", (fontFamily, em, normal, bold, date) => {
  const run = { text: "Wi.1", fontSizePt: 12, fontFamily };
  expect(wordTextWidth([run])).toBeCloseTo(12 * normal / em, 5);
  expect(wordTextWidth([{ ...run, fontWeight: 700 }])).toBeCloseTo(12 * bold / em, 5);
  expect(wordTextWidth([{ ...run, text: "2026.12.13." }])).toBeCloseTo(date, 5);
  expect(wordTextWidth([{ ...run, fontFamily: "Arial", eastAsiaFontFamily: fontFamily }]))
    .toBeCloseTo(12 * (0.944 + 0.222 + 0.278 + 0.556), 5);
});

it("moves the Korean word with its final punctuation across runs and a page boundary", () => {
  const font = { fontFamily: "맑은 고딕", fontSizePt: 12, lineHeightRule: "exact" as const, lineHeightPt: 16 };
  const runs = ["신청 ", "확인", "합니다", "."].map((text, i) => ({ ...font, text, color: i ? "#B71212" : "#1F54AB" }));
  const story = runs.map(r => r.text).join("");
  const letters = 7 * 12 + 12 * 720 / 2048;
  const lines = wordTextLines(runs, letters + 1);
  expect(lines.map(l => story.slice(l.start, l.end))).toEqual(["신청 ", "확인합니다."]);
  const pages = [...wordTextPages(runs, lines, 16, 16, false)];
  expect(pages.map(p => p.runs.map(r => r.text).join(""))).toEqual(["신청 ", "확인합니다."]);
  expect(wordTextLines(runs, letters + 4)).toHaveLength(1);
});

const hangingText = "국제학술대회 참가자는 기념품수령신청서를 작성한 후 안내소에서 교환권을 받습니다";
it.each([
  [14, 276, 252, 103],
  [16, 316, 292, 104],
  [16, 318, 294, 105],
] as const)("protects an earlier line when widening a later Korean word at %spt across %spt", (fontSizePt, first, width, tail) => {
  const text = hangingText;
  // Only the 14pt case can use a common scale. At 16pt, applying the
  // second line's minimum to the whole paragraph overflows the first.
  for (const parts of [[text], text.split(/( )/), text.match(/.{1,3}/gu)!]) {
    const runs: CanvasTextRun[] = parts.map(text => ({ text, fontSizePt, fontFamily: "Malgun Gothic" }));
    const lines = wordTextLines(runs, width, first);
    expect(lines.map(l => text.slice(l.start, l.end).trim())).toEqual([
      "국제학술대회 참가자는 기념품수령신청서를", "작성한 후 안내소에서 교환권을", "받습니다",
    ]);
    measureWordAutoLines(runs, lines, 120, "flow");
    expect(runs.map(r => r.text)).toEqual(parts);
    const expanded = expandHangulRatios(runs);
    expect(expanded.map(r => r.text).join("")).toBe(text);
    expect(expanded.flatMap(r => [...r.text.trim().replaceAll(" ", "")].map(() => r.hwpxHangulRatioPct)))
      .toEqual([...Array(19).fill(103), ...Array(17).fill(tail)]);
  }
});

it("refits widths on a new page and keeps changes relative to sliced rows across CRLF", () => {
  const tight = "가".repeat(17) + " 가";
  const text = [hangingText, tight, "끝"].join("\r\n");
  const runs: CanvasTextRun[] = [{ text, fontSizePt: 16, fontFamily: "Malgun Gothic", color: "#B71212" }];
  const lines = wordTextLines(runs, 294, 318);
  measureWordAutoLines(runs, lines, 120, "flow");
  const take = wordRunSlicer(runs);
  const span = expandHangulRatios(take(lines[1].start, lines[3].end));
  expect(span.map(r => [r.text, r.hwpxHangulRatioPct, r.color])).toEqual([
    ["작성한 후 안내소에서 교환권을 받습니다", 105, "#B71212"], ["\r\n" + tight, 103, "#B71212"],
  ]);
  expect(take(lines[4].start, lines[4].end)[0].hwpxHangulRatioPct).toBe(105);
  const pages = [...wordTextPages(runs, lines, 30, 60, false)];
  expect(pages.map(p => p.runs[0].hwpxHangulRatioPct)).toEqual([undefined, 105, undefined]);
  expect(pages.flatMap(p => p.runs).some(r => r.hwpxHangulRatioChanges)).toBe(false);
});

it("replaces earlier HWPX width changes when measuring the same editable run again", () => {
  const text = [hangingText, "가".repeat(17) + " 가", "끝"].join("\r\n");
  const runs: CanvasTextRun[] = [{ text, fontSizePt: 16, fontFamily: "Malgun Gothic" }];
  for (const width of [294, 294, 800]) {
    measureWordAutoLines(runs, wordTextLines(runs, width, width + 24), 120, "flow");
    const spans = expandHangulRatios(runs);
    expect(spans.map(r => r.text).join("")).toBe(text);
    expect(spans.map(r => r.hwpxHangulRatioPct)).toEqual(width === 294 ? [103, 105, 103, 105] : [undefined]);
  }
});

it("limits short-word corrections to the measured 108 percent range", () => {
  const runs: CanvasTextRun[] = [{ text: Array(15).fill("가").join(" "), fontSizePt: 12, fontFamily: "맑은 고딕" }];
  // The 14th word narrowly overflows in Word but would fit at 108% in Viewer.
  const lines = wordTextLines(runs, 12 * (14 + 13 * 720 / 2048) - 0.01);
  expect(lines[0].end).toBe(26);
  measureWordAutoLines(runs, lines, 120, "flow");
  expect(runs[0].hwpxHangulRatioPct).toBeUndefined();
});

it("counts all the spaces before a word when checking Viewer capacity", () => {
  const runs: CanvasTextRun[] = [{
    text: "회의 자료와 참석자 명단은 오늘   오후까지 보내 주세요", fontSizePt: 12, fontFamily: "맑은 고딕",
  }];
  const lines = wordTextLines(runs, 220);
  measureWordAutoLines(runs, lines, 120, "flow");
  expect(runs[0].hwpxHangulRatioPct).toBeUndefined();
});

it("keeps syllable wrapping on later pages after a line ends before a punctuation pair", () => {
  const runs = [{ text: "가".repeat(30) + "." + "가".repeat(70), fontFamily: "맑은 고딕", fontSizePt: 12 }];
  const lines = wordTextLines(runs, 360, 360, true);
  measureWordAutoLines(runs, lines, 120, "flow", true);
  const pages = [...wordTextPages(runs, lines, 50, 50, false)];
  expect(pages.map(p => p.runs[0].hwpxHangulRatioPct)).toEqual([103, 103]);
});

it("does not infer Korean word widths from unknown spaces, tracked text or mixed scripts", () => {
  for (const style of [{ fontFamily: "Arial" }, { letterSpacingPt: 0.1 }, { listTabWidthPt: 4 }, { eastAsiaFontFamily: "나눔고딕" }]) {
    const runs: CanvasTextRun[] = [{
      text: "회의 자료와 참석자 명단은 오늘 오후까지 보내 주세요", fontSizePt: 12,
      fontFamily: "맑은 고딕", eastAsiaFontFamily: "맑은 고딕", ...style,
    }];
    const lines = wordTextLines(runs, 220);
    measureWordAutoLines(runs, lines, 120, "flow");
    expect(runs[0].hwpxHangulRatioPct).toBeUndefined();
  }
});

it("keeps the opening and closing brackets with a Korean word when the group fits a fresh line", () => {
  const text = "접수 (확인사항) [등록완료]";
  const lines = wordTextLines([{ text, fontFamily: "맑은 고딕", fontSizePt: 12 }], 82);
  expect(lines.map(l => text.slice(l.start, l.end))).toEqual(["접수 ", "(확인사항) ", "[등록완료]"]);
});

it("keeps a final syllable with its stop even when Word permits syllable breaks", () => {
  const font = { fontFamily: "맑은 고딕", fontSizePt: 12 };
  for (const mark of [".", ",", "?", "!", ")", "]"]) {
    const text = "신청 확인합니다" + mark;
    const runs = [text.slice(0, -1), mark].map(text => ({ ...font, text }));
    const lines = wordTextLines(runs, 89, 89, true);
    expect(lines.map(l => text.slice(l.start, l.end))).toEqual(["신청 확인합니", "다" + mark]);
  }
});

it("keeps a stop with the last syllable of a long word and measures each line's own runs", () => {
  const font = { fontFamily: "맑은 고딕", lineHeightRule: "exact" as const, fontSizePt: 12 };
  const runs = ["가가가가가", "나", "."].map((text, i) => ({ ...font, text, lineHeightPt: i === 1 ? 24 : 16 }));
  const text = runs.map(r => r.text).join("");
  const lines = wordTextLines(runs, 37);
  expect(lines.map(l => [text.slice(l.start, l.end), l.height])).toEqual([["가가가", 16], ["가가", 16], ["나.", 24]]);
  expect(wordTextLines(runs, 10).map(l => text.slice(l.start, l.end)).join("")).toBe(text);
});

it("does not squeeze Korean text based on an estimated advance", () => {
  for (const [fontFamily, eastAsiaFontFamily] of [["Unknown", "맑은 고딕"], ["나눔명조", "나눔명조"]]) {
    const runs = [{ text: "ACME 123 가.", fontFamily, eastAsiaFontFamily, fontSizePt: 12 }];
    const lines = wordTextLines(runs, wordTextWidth(runs) + 0.1);
    expect(lines[0].fitSingleLine).toBeUndefined();
  }
});

it.each(["Arial", "Calibri", "Courier New", "맑은 고딕"])("measures nonbreaking and optional separators in %s", fontFamily => {
  const width = (text: string, trim = false) => wordTextWidth([{ text, fontFamily, fontSizePt: 12, letterSpacingPt: .3 }], trim);
  expect(width("A\u00adB")).toBeCloseTo(width("AB"), 6);
  expect(width("A\u2011B")).toBeCloseTo(width("A-B"), 6);
  expect(width("A\u00a0B")).toBeCloseTo(width("A B"), 6);
  expect(width("A\u00a0", true)).toBeCloseTo(width("A "), 6);
});

it.each(["AB\u2011CD", "AB\u00a0CD", "한글\u2011라벨", "문서\u00a0ID"])("moves %s together across runs", token => {
  const run = (text: string) => ({ text, fontFamily: "Arial", fontSizePt: 12 });
  const prefix = "ABC ";
  const runs = [run(prefix + token.slice(0, 2)), run(token[2]), run(token.slice(3))];
  const width = wordTextWidth([run(prefix + token.slice(0, 3))]) + .1;
  const lines = wordTextLines(runs, Math.max(width, wordTextWidth([run(token)]) + .1), width);
  expect(lines.map(l => (prefix + token).slice(l.start, l.end))).toEqual([prefix, token]);
});

it.each(["👩‍💼\u00a0표", "표\u2011🇰🇷", "표\u00a01️⃣", "✈️\u2011표", "가\u202f표", "e\u0301\u202f표"])(
  "keeps %s together at a page boundary across styles", token => {
    const prefix = "등록심사상세 ";
    const runs = Array.from(prefix + token, (text, i) => ({
      text, fontFamily: "맑은 고딕", fontSizePt: 12, color: i % 2 ? "#113355" : "#335577",
    }));
    const lines = wordTextLines(runs, 96);
    const pages = [...wordTextPages(runs, lines, 16, 16, false)];
    expect(pages.map(p => p.runs.map(r => r.text).join(""))).toEqual([prefix, token]);
  },
);

it("keeps soft hyphens invisible until a line uses the optional break", () => {
  const run = (text: string) => ({ text, fontFamily: "Courier New", fontSizePt: 10 });
  const text = "AB\u00adCDE";
  const lines = (width: number) => wordTextLines([run(text)], width).map(l => text.slice(l.start, l.end));
  expect(lines(wordTextWidth([run("ABCDE")]) + .01)).toEqual([text]);
  expect(lines(wordTextWidth([run("AB-")]) + .01)).toEqual(["AB\u00ad", "CDE"]);
});

it("round trips the two native Word hyphen elements while keeping their run style", async () => {
  const body = '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>one</w:t><w:noBreakHyphen/><w:t>two</w:t>' +
    '<w:softHyphen/><w:t>three</w:t></w:r></w:p>';
  const src = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + "</w:body></w:document>");
  const result = await convert(await src.generateAsync({ type: "nodebuffer" }));
  const expected = "one\u2011two\u00adthree";
  expect(result.pages[0].elements[0].textRuns).toMatchObject([{ text: expected, fontWeight: 700 }]);
  expect(result.section).toContain(expected);
  const exported = await new DocxCanvasRenderer().renderToBuffer(result.doc);
  const xml = await (await JSZip.loadAsync(exported)).file("word/document.xml")!.async("string");
  expect(xml.match(/<w:(?:noBreakHyphen|softHyphen)\/>/g)).toEqual(["<w:noBreakHyphen/>", "<w:softHyphen/>"]);
  expect((await convert(exported)).section).toContain(expected);
});

it.each(["Arial", "Courier New", "맑은 고딕"])("scales glyph advances but keeps absolute tracking in %s", fontFamily => {
  const run = { text: "가AB", fontFamily, fontSizePt: 10 };
  const natural = wordTextWidth([run]);
  const wide = { ...run, textScalePct: 150, letterSpacingPt: 1 };
  expect(wordTextWidth([wide])).toBeCloseTo(natural * 1.5 + 3, 5);
  expect(wordTextLines([wide], natural + 3, natural + 3).length).toBeGreaterThan(1);
});

it("keeps signed spacing, horizontal scale and an explicit 100% reset separate in both formats", async () => {
  const r = (props: string, text: string) => '<w:r><w:rPr>' + props + '</w:rPr><w:t>' + text + '</w:t></w:r>';
  const p = '<w:p><w:pPr><w:pStyle w:val="Wide"/></w:pPr>' + r("", "한") +
    r('<w:rStyle w:val="Narrow"/>', "A") + r('<w:w w:val="100"/>', "B") +
    r('<w:w w:val="80"/><w:spacing w:val="-10"/>', "끝") + '</w:p>';
  const styles = '<w:styles><w:style w:type="paragraph" w:styleId="Wide"><w:rPr><w:w w:val="125"/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="Narrow"><w:rPr><w:w w:val="60"/></w:rPr></w:style></w:styles>';
  const input = new JSZip().file("word/styles.xml", styles).file("word/document.xml", "<w:document><w:body>" + p + "</w:body></w:document>");
  const { doc, header, section } = await convert(await input.generateAsync({ type: "nodebuffer" }));
  const runs = doc.pages[0].elements[0].textRuns!;
  expect(runs.map(r => r.textScalePct)).toEqual([125, 60, 100, 80]);
  expect(runs[3].letterSpacingPt).toBe(-.5);
  for (const [i, run] of runs.entries()) {
    const id = section.match(new RegExp('<hp:run charPrIDRef="(\\d+)"><hp:t>' + run.text + '</hp:t>'))![1];
    const style = header.match(new RegExp('<hh:charPr id="' + id + '"[\\s\\S]*?</hh:charPr>'))![0];
    const scale = [125, 60, 100, 80][i];
    expect(style).toContain('<hh:ratio hangul="' + scale + '" latin="' + scale + '"');
  }
  const output = await new DocxCanvasRenderer().renderToBuffer(doc);
  const xml = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  expect([...xml.matchAll(/<w:w w:val="(\d+)"/g)].map(m => Number(m[1]))).toEqual([125, 60, 100, 80]);
});

async function markedLine(cell: boolean, mark: number, mode: "trailing" | "space" | "empty" | "blank" | "separate", exact = false) {
  const font = (size: number) => '<w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="' + size * 2 + '"/></w:rPr>';
  const run = (size: number, token: string) => '<w:r>' + font(size) + token + '</w:r>';
  const text = '<w:t>Label</w:t>';
  const props = '<w:pPr><w:spacing w:lineRule="' + (exact ? 'exact" w:line="400' : 'auto" w:line="240') +
    '"/>' + font(mark) + '</w:pPr>';
  const space = run(mark, '<w:t xml:space="preserve"> </w:t>');
  const visible = mark === 22 ? 9 : 22;
  const p = (runs: string) => '<w:p>' + props + runs + '</w:p>';
  const body = mode === "empty" || mode === "blank"
    ? p(run(visible, text)) + p(mode === "blank" ? space : "") + p(run(visible, text))
    : p(mode === "separate" ? run(visible, text) + run(mark, "<w:br/>")
      : run(visible, text + "<w:br/>") + (mode === "space" ? space : ""));
  const block = cell ? "<w:tbl><w:tr><w:tc>" + body + "</w:tc></w:tr></w:tbl>" : body;
  const xml = "<w:document><w:body>" + block + p(run(12, "<w:t>Next</w:t>")) + "</w:body></w:document>";
  return convert(await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" }));
}

for (const cell of [false, true]) {
  it.each([9, 22])("sizes only the final empty line from its %i pt mark (cell=" + cell + ")", async size => {
    const original = await markedLine(cell, size, "trailing");
    const y = (result: typeof original) => result.pages[0].elements.at(-1)!.bounds.y;
    expect(y(original)).toBeCloseTo(y(await markedLine(cell, size, "space")), 2);
    expect(y(original)).toBeCloseTo(y(await markedLine(cell, size, "separate")), 2);
    const id = original.section.match(/<hp:run charPrIDRef="(\d+)"><hp:t\/><\/hp:run>/)![1];
    expect(original.header).toContain('<hh:charPr id="' + id + '" height="' + size * 100 + '"');
    const output = await new DocxCanvasRenderer().renderToBuffer(original.doc);
    const xml = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
    const before = xml.slice(0, xml.indexOf("Label"));
    expect(before.slice(before.lastIndexOf("<w:pPr>"), before.lastIndexOf("</w:pPr>")))
      .toContain('<w:sz w:val="' + size * 2 + '"');
  });

  it("keeps exact lines fixed and respects styled empty paragraphs (cell=" + cell + ")", async () => {
    const y = async (mode: Parameters<typeof markedLine>[2], exact = false) =>
      (await markedLine(cell, 22, mode, exact)).pages[0].elements.at(-1)!.bounds.y;
    expect(await y("trailing", true)).toBe(await y("space", true));
    expect(await y("empty")).toBeCloseTo(await y("blank"), 2);
  });
}

it("measures decomposed Korean syllables across styled runs and keeps whole source ranges on each page", () => {
  const first = "결과물입".normalize("NFD");
  const last = "니다".normalize("NFD");
  const runs = Array.from(first + last, (text, i) => ({
    text, fontFamily: "맑은 고딕", fontSizePt: 12, color: i % 2 ? "#112233" : "#445566",
  }));
  expect(wordTextWidth(runs)).toBeCloseTo(72);
  const lines = wordTextLines(runs, 48);
  const pages = [...wordTextPages(runs, lines, 15, 15, false)];
  expect(pages.map(p => p.runs.map(r => r.text).join(""))).toEqual([first, last]);
  expect(pages.flatMap(p => p.runs)).toEqual(runs);
  const mixed: CanvasTextRun[] = runs.map(r => ({ ...r }));
  mixed.at(-1)!.fontSizePt = 13;
  measureWordAutoLines(mixed, wordTextLines(mixed, 48), 120, "flow");
  expect(mixed.map(r => r.hwpxHangulRatioPct)).toEqual(Array(mixed.length).fill(103));
  // A precomposed open syllable can be followed by a separate final consonant.
  expect(wordTextWidth([{ ...runs[0], text: "가\u11A8" }])).toBeCloseTo(12);
  expect(wordTextWidth([{ ...runs[0], text: "ㄱㅏ" }])).toBeGreaterThan(20);
});

it("maps HWPX scale changes back to decomposed Korean, leaving line breaks and source text intact", () => {
  const text = [hangingText, "가".repeat(17) + " 가", "끝"].join("\r\n");
  const fit = (value: string) => {
    const runs: CanvasTextRun[] = [{ text: value, fontSizePt: 16, fontFamily: "Malgun Gothic" }];
    measureWordAutoLines(runs, wordTextLines(runs, 294, 318), 120, "flow");
    const spans = expandHangulRatios(runs);
    expect(spans.map(r => r.text).join("")).toBe(value);
    return spans.map(r => [r.text.normalize("NFD"), r.hwpxHangulRatioPct]);
  };
  expect(fit(text.normalize("NFD"))).toEqual(fit(text));
});

it.each(["body", "table"])("keeps the original Korean jamo and tab geometry in a %s after DOCX re-export", async where => {
  const source = "확인".normalize("NFD");
  const font = '<w:rPr><w:rFonts w:ascii="맑은 고딕"/><w:sz w:val="24"/></w:rPr>';
  const text = Array.from(source, c => '<w:r>' + font + '<w:t>' + c + '</w:t></w:r>').join("");
  const p = '<w:p>' + text + '<w:r>' + font + '<w:tab/><w:t>등록</w:t></w:r></w:p>';
  const body = where === "body" ? p :
    '<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
  const direct = await convert(await new JSZip().file("word/document.xml", "<w:document><w:body>" +
    body + "</w:body></w:document>").generateAsync({ type: "nodebuffer" }));
  const word = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
  for (const { section } of [direct, await convert(word)]) {
    expect(section).toContain('<hp:tab width="1200"');
    expect(section.replace(/<[^>]*>|\s/g, "")).toContain(source + "등록");
  }
});

it("preserves the Word wrapping choice when a single-line label exceeds 80 code units in decomposed Korean", async () => {
  const input = await JSZip.loadAsync(await makeScriptWrapReport());
  const writer = new DocxCanvasRenderer();
  const exported = async () => {
    const { doc } = await convert(await input.generateAsync({ type: "nodebuffer" }));
    return (await writer.buildZip(doc)).file("word/document.xml")!.async("string");
  };
  const control = await exported();
  const source = await input.file("word/document.xml")!.async("string");
  input.file("word/document.xml", source.replaceAll("문서 검토", "문서 검토".normalize("NFD")));
  expect(await exported()).toEqual(control.replaceAll("문서 검토", "문서 검토".normalize("NFD")));
});

it("uses one substituted em for each decomposed Korean syllable in a Figma label", () => {
  const runs = Array.from("출발".normalize("NFD"), text => ({ text, fontFamily: "Inter", fontSizePt: 12 }));
  expect(computeEastAsiaTextScalePct({
    id: "label", type: "text", zIndex: 1, style: {}, textRuns: runs,
    bounds: { x: 0, y: 0, width: 22, height: 16 }, sourceNodeType: "TEXT",
  }, true, false, false, false)).toBe(91);
  expect(runs.map(r => r.text).join("")).toBe("출발".normalize("NFD"));
});

it.each([
  ["🙋🏽", 448, 36], ["👩‍💼", 320, 25], ["🇰🇷", 320, 26],
  ["e\u0301", 4, 0], ["✈️", 4, 0], ["1\uFE0F\u20E3", 4, 0],
] as const)("never cuts %s between runs, visual lines or pages", (cluster, width, count) => {
  const prefix = "가".repeat(count);
  const source = prefix + cluster + "합니다";
  const runs = Array.from(source, (text, i) => ({ text, fontSizePt: 12, fontFamily: "맑은 고딕",
    color: i % 2 ? "#003366" : "#235577" }));
  const lines = wordTextLines(runs, width);
  const pages = [...wordTextPages(runs, lines, 16, 16, false)];
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.filter(p => p.runs.map(r => r.text).join("").includes(cluster))).toHaveLength(1);
  expect(pages.flatMap(p => p.runs.map(r => [r.text, r.color]))).toEqual(runs.map(r => [r.text, r.color]));
  expect(lines.some(l => source.slice(l.start, l.end).includes(cluster))).toBe(true);
});

it("measures one emoji advance per joined symbol and preserves surrounding Hangul offsets", () => {
  const run = { fontSizePt: 12, fontFamily: "Arial", letterSpacingPt: 1 };
  const first = "가각".normalize("NFD") + "👨‍👩‍👧‍👦";
  const text = first + "\r\n🙋🏽🇺🇸🇰🇷";
  const runs = Array.from(text, text => ({ ...run, text }));
  expect(wordTextWidth(runs.slice(0, Array.from(first).length))).toBeCloseTo(39);
  const lines = wordTextLines(runs, 26);
  expect(lines.map(l => text.slice(l.start, l.end))).toEqual(["가각".normalize("NFD"), "👨‍👩‍👧‍👦", "🙋🏽🇺🇸", "🇰🇷"]);
});

it("keeps the ASCII face when a combining accent belongs to a different font slot", () => {
  const run = { fontFamily: "Arial", highAnsiFontFamily: "Courier", fontSizePt: 12 };
  const runs = [{ ...run, text: "i" }, { ...run, text: "\u0301é" }];
  expect(wordTextWidth(runs)).toBeCloseTo((0.222 + 0.6) * 12);
  expect(wordTextLines(runs, 10)).toHaveLength(1);
});

it.each(["body", "table"])("keeps the same ruler stop after accented text across runs in a %s", async where => {
  const canonical = "Hồ Chí Minh";
  const section = async (source: string) => {
    const rPr = '<w:rPr><w:rFonts w:ascii="맑은 고딕"/><w:sz w:val="24"/></w:rPr>';
    const text = Array.from(source, c => '<w:r>' + rPr + '<w:t xml:space="preserve">' + c + '</w:t></w:r>').join("");
    const p = '<w:p>' + text + '<w:r>' + rPr + '<w:tab/><w:t>등록</w:t></w:r></w:p>';
    const body = where === "body" ? p :
      '<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' + p + '</w:tc></w:tr></w:tbl>';
    const direct = await convert(await new JSZip().file("word/document.xml", "<w:document><w:body>" +
      body + "</w:body></w:document>").generateAsync({ type: "nodebuffer" }));
    const word = await new DocxCanvasRenderer().renderToBuffer(direct.doc);
    return [direct, await convert(word)].map(({ section }) => {
      expect(section.replace(/<[^>]*>/g, "")).toContain(source);
      return Number(section.match(/<hp:tab width="(\d+)"/)?.[1]);
    });
  };
  expect(await section(canonical)).toEqual([3503, 3503]);
  expect(await section(canonical.normalize("NFD"))).toEqual([3503, 3503]);
});

it.each([
  ["나눔고딕", " – "],
  ["맑은 고딕", "\u00a0•\u00a0"],
  ["Apple SD Gothic Neo", "\u2009→\u2009"],
  ["맑은 고딕", "\u202f…\u202f"],
  ["나눔고딕", "\u3000—\u3000"],
  ["Arial", " “ "],
])("keeps %s line metrics when Word splits the spaces around %s", (fontFamily, separator) => {
  const span = (text: string, fontSizePt: number): CanvasTextRun => ({
    text, fontFamily, fontSizePt, lineHeightRule: "auto", lineHeightPct: 120,
  });
  const measure = (parts: string[], target: "flow" | "cell") => {
    const runs = [span("확인", 13), ...parts.map(t => span(t, 15)), span("종료", 13)];
    const lines = wordTextLines(runs, 120);
    const metrics = measureWordAutoLines(runs, lines, 120, target)?.metrics;
    expect(metrics).toBeDefined();
    return metrics;
  };
  for (const target of ["flow", "cell"] as const) {
    expect(measure([separator], target)).toEqual(measure(Array.from(separator), target));
  }
});

it.each([true, false])("keeps the empty line on each side of a page break, explicit end mark = %s", marked => {
  const run = (text: string, fontSizePt: number): CanvasTextRun => ({
    text, fontSizePt, fontFamily: "Arial", lineHeightPt: 12, lineHeightRule: "exact",
  });
  const runs = [run("A\n", 10), run("\n", 22)];
  if (marked) runs.push({ ...run("", 15), paragraphMark: true });
  const lines = wordTextLines(runs, 240);
  const pages = [...wordTextPages(runs, lines, 24, 24, false)];
  expect(pages.map(p => p.runs.map(r => r.text).join(""))).toEqual(["A\n", ""]);
  expect(pages.map(p => p.runs.at(-1))).toMatchObject([
    { paragraphMark: true, fontSizePt: 22 }, { paragraphMark: true, fontSizePt: marked ? 15 : 22 },
  ]);
});

it.each(["marked", "unmarked", "middle", "terminal"])("keeps the size of a manual blank line (%s)", async mode => {
  const cell = mode === "middle" || mode === "terminal";
  const font = cell ? "Arial" : "맑은 고딕";
  const style = (pt: number) => '<w:rPr><w:rFonts w:ascii="' + font + '" w:hAnsi="' + font +
    '" w:eastAsia="맑은 고딕"/><w:sz w:val="' + (pt * 2) + '"/></w:rPr>';
  const run = (pt: number, body: string) => "<w:r>" + style(pt) + body + "</w:r>";
  const rule = mode === "terminal" ? "exact" : "auto";
  const spacing = '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="' + rule + '"/>';
  const mark = mode === "marked" ? style(22) : "";
  const runs = cell ? run(22, "<w:t>A</w:t><w:br/>") +
    (mode === "middle" ? run(10, "<w:cr/>") + run(22, "<w:t>B</w:t>") : "")
    : run(10, "<w:br/>") + run(22, "<w:cr/>");
  const p = '<w:p><w:pPr><w:widowControl w:val="0"/>' + spacing + mark + "</w:pPr>" + runs + "</w:p>";
  const content = cell ? '<w:tbl><w:tblGrid><w:gridCol w:w="6000"/></w:tblGrid><w:tr><w:tc>' + p +
    "</w:tc></w:tr></w:tbl>" : p;
  const xml = "<w:document><w:body>" + content +
    '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:t>Next</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="1990"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>';
  const first = await convert(await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" }));
  const via = await convert(await new DocxCanvasRenderer().renderToBuffer(first.doc));
  for (const result of [first, via]) {
    const sizes = Array.from(result.section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t\/><\/hp:run>/g), ([, id]) =>
      Number(result.header.match(new RegExp('<hh:charPr id="' + id + '" height="(\\d+)"'))![1]) / 100);
    expect(sizes).toEqual(cell ? [mode === "middle" ? 10 : 22] : [10, 22, 22]);
    if (mode === "middle") expect(result.pages).toHaveLength(2);
  }
});

it.each([
  ["Times New Roman", "Georgia", "바탕"],
  ["맑은 고딕", "맑은 고딕", "맑은 고딕"],
])("keeps %s on the last blank line of a cell even at the default size", async (ascii, high, east) => {
  const fonts = '<w:rFonts w:ascii="' + ascii + '" w:hAnsi="' + high + '" w:eastAsia="' + east + '"/>';
  const paragraph = '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>' +
    '<w:r><w:rPr>' + fonts + '<w:sz w:val="20"/></w:rPr><w:br/></w:r></w:p>';
  const xml = '<w:document><w:body><w:tbl><w:tblGrid><w:gridCol w:w="6000"/></w:tblGrid>' +
    '<w:tr><w:tc>' + paragraph + '</w:tc></w:tr></w:tbl></w:body></w:document>';
  const first = await convert(await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" }));
  const bytes = await new DocxCanvasRenderer().renderToBuffer(first.doc);
  const via = await convert(bytes);
  const cell = via.pages[0].elements[0].tableData!.cells[0][0];
  expect(cell.textRuns.at(-1)).toMatchObject({
    text: "", paragraphMark: true, fontSizePt: 10,
    fontFamily: ascii, highAnsiFontFamily: high, eastAsiaFontFamily: east,
  });
  for (const { section } of [first, via]) {
    const blanks = Array.from(section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t\/><\/hp:run>/g), m => m[1]);
    expect(blanks).toHaveLength(2);
    expect(blanks[1]).toBe(blanks[0]);
  }
});
