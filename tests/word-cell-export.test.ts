import JSZip from "jszip";
import { expect, it } from "vitest";
import { restoreTableGrid, tableGridSuffix } from "../src/canvas/geometry/vmlTableGrid.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import type { CanvasTableCell } from "../src/canvas/types.js";
import { makeCellAlignmentReport, makeMixedIndentReport } from "./fixtures/generalization/wordFlowReport.js";

async function tableRoundtrip(input: Buffer) {
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertDocxToHwpx(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const via = await pipeline.convertDocxToHwpx(docx);
  const table = (result: typeof direct) => result.canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
  const hwpx = await JSZip.loadAsync(via.hwpxBuffer!);
  const section = await hwpx.file("Contents/section0.xml")!.async("string");
  const header = await hwpx.file("Contents/header.xml")!.async("string");
  return { source: table(direct), target: table(via), word, section, header };
}

it("uses real paragraphs in DOCX cells, preserving mixed alignment, collapsed gaps and the intervening empty line", async () => {
  const { source, target, word, section } = await tableRoundtrip(await makeCellAlignmentReport());
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!;
  expect(boxes.map(b => b.match(/<w:p>/g)?.length)).toEqual([3, 3, 2, 3]);
  expect(word).not.toContain("<w:br/>");
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
  expect(target.cells.flat().map(c => c.paragraphLayouts)).toEqual(source.cells.flat().map(c => c.paragraphLayouts));
  expect(target.cells[1][0].paragraphs?.[1]).toEqual([]);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(10);
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  expect(cells.map(c => c.match(/<hp:p\b/g)?.length)).toEqual([3, 3, 2, 3]);
});

it("retains the first-line baseline independently of source cell insets", async () => {
  const { source, target, section } = await tableRoundtrip(await makeCellAlignmentReport());
  const cells = target.cells.flat();
  expect(cells.map(c => c.innerPaddingPt)).toEqual(source.cells.flat().map(c => c.innerPaddingPt));
  expect(cells.map(c => c.firstLineLeadingPt)).toEqual(source.cells.flat().map(c => c.firstLineLeadingPt));
  expect([...section.matchAll(/<hp:cellMargin [^>]*top="(\d+)"/g)].map(m => +m[1])).toEqual([560, 880, 720, 400]);
});

it("distinguishes text leading from picture baseline offsets on alternating fixed lines", async () => {
  const pkg = await JSZip.loadAsync(await makeCellAlignmentReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  pkg.file("word/document.xml", body.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, ""));
  const { source, target } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    const layouts = table.cells[0][0].paragraphLayouts!;
    expect(layouts[0].singleLineOffsetPt).toBeCloseTo(8);
    expect(layouts[1].singleLineOffsetPt).toBeCloseTo(10.4);
    expect(layouts[2].singleLineOffsetPt).toBeCloseTo(4);
  }
});

it("distinguishes a manual line break from a new paragraph and measures the hanging indent again", async () => {
  const { source, target, word } = await tableRoundtrip(await makeMixedIndentReport());
  const indents = (cell: CanvasTableCell) => cell.paragraphLayouts?.[0].paragraphIndent;
  expect(target.cells.flat().map(indents)).toEqual(source.cells.flat().map(indents));
  const boxes = word.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/g)!
    .filter(b => b.includes("<wp:inline") && b.includes("Continuation"));
  expect(boxes.map(b => b.match(/<w:p>/g)?.length)).toEqual([1, 1]);
  expect(boxes.every(b => b.includes("<w:br/>"))).toBe(true);
  for (const cell of target.cells.flat()) {
    expect(cell.paragraphs).toBeUndefined();
    expect(cell.textRuns.map(r => r.text).join("")).toContain("\nContinuation");
    expect(cell.textRuns.filter(r => r.inlinePicture)).toHaveLength(1);
  }
});

it("keeps plain text and empty paragraphs with exact, minimum and proportional heights", async () => {
  const para = (align: string, rule: string, height: number, text: string) =>
    '<w:p><w:pPr><w:spacing w:line="' + height + '" w:lineRule="' + rule + '"/><w:jc w:val="' + align +
    '"/></w:pPr>' + (text ? '<w:r><w:t>' + text + '</w:t></w:r>' : '') + '</w:p>';
  const content = para("center", "atLeast", 360, "Title") + para("left", "exact", 195, "") +
    para("both", "auto", 360, "Description");
  const empty = para("right", "exact", 310, "");
  const body = '<w:document><w:body><w:tbl><w:tr><w:tc>' + content + '</w:tc><w:tc>' + empty +
    '</w:tc></w:tr></w:tbl></w:body></w:document>';
  const source = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
  const { word, target } = await tableRoundtrip(source);
  expect(target.cells[0][0].paragraphLayouts?.map(p => [p.align, p.lineHeightRule, p.lineHeightPt ?? p.lineHeightPct]))
    .toEqual([["center", "atLeast", 18], ["left", "exact", 9.75], ["justify", "auto", 180]]);
  expect(target.cells[0][1].paragraphLayouts?.[0]).toMatchObject({ align: "right", lineHeightPt: 15.5 });
  expect(word).toContain('w:line="360" w:lineRule="auto"');
});

function cellParagraphStyles(header: string, section: string) {
  const styles = new Map([...header.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:paraPr>/g)]
    .map(m => [m[1], m[2]]));
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  return cells.map(c => [...c.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(m => styles.get(m[1])!));
}

function fixedCellSpacing(header: string, section: string) {
  return cellParagraphStyles(header, section).map(paragraphs => paragraphs.map(style => {
    return [Number(style.match(/<hh:lineSpacing type="FIXED" value="(\d+)"/)![1]) / 200,
      Number(style.match(/<hc:prev value="(-?\d+)"/)![1]) / 200];
  }));
}

it("positions adjacent fixed lines by their baselines without changing the source heights or exceeding the gap", async () => {
  const line = (height: number, before: number) =>
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="' + height * 20 + '" w:before="' + before * 20 +
    '"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>Line</w:t></w:r></w:p>';
  const xml = '<w:document><w:body><w:tbl><w:tr><w:tc>' + line(20, 0) + line(30, 10) + line(20, 0) +
    '</w:tc></w:tr></w:tbl></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const result = await pipe.convertDocxToHwpx(input);
  const cell = result.canvasDocument.pages[0].elements[0].tableData!.cells[0][0];
  expect(cell.paragraphLayouts?.map(p => [p.lineHeightPt, p.spaceBeforePt])).toEqual([[20, 0], [30, 10], [20, 0]]);
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const [layout] = fixedCellSpacing(header, section);
  expect(layout).toEqual([[20, 0], [22, 18], [20, 0]]);
});

it("preserves measured zero leading between exact lines shorter and taller than the font", async () => {
  const paragraph = (height: number, br = false) =>
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="' + height * 20 + '"/></w:pPr>' +
    '<w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>Text</w:t>' +
    (br ? "<w:br/><w:t>Next</w:t>" : "") + "</w:r></w:p>";
  const row = (content: string) => "<w:tr><w:tc>" + content + "</w:tc></w:tr>";
  const xml = "<w:document><w:body><w:tbl>" +
    row(paragraph(12) + paragraph(18) + paragraph(20)) +
    row(paragraph(18) + paragraph(12) + paragraph(20)) +
    row(paragraph(18) + paragraph(12, true) + paragraph(20)) +
    "</w:tbl></w:body></w:document>";
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  for (const doc of [direct, via]) {
    const table = doc.canvasDocument.pages[0].elements[0].tableData!;
    expect(table.rowHeightsPt).toEqual([50, 50, 62]);
    const pkg = await JSZip.loadAsync(doc.hwpxBuffer!);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    // Word measures 0, 4 and 5.6pt above 13pt text in 12, 18 and 20pt lines.
    expect(fixedCellSpacing(header, section)).toEqual([
      [[12, 0], [18, 4], [20, 1.6]],
      [[14, 0], [12, 0], [20, 5.6]],
      [[14, 0], [12, 0], [12, 0], [20, 5.6]],
    ]);
    const [a, b, c] = table.cells.flat().map(cell => cell.paragraphLayouts!);
    expect(a[0].singleLineOffsetPt).toBe(0);
    expect(b[1].singleLineOffsetPt).toBe(0);
    expect(c[1].wrappedLines).toMatchObject({ count: 2, firstLineLeadingPt: 0 });
  }
});

function markHeights(header: string, section: string) {
  const sizes = new Map([...header.matchAll(/<hh:charPr id="(\d+)" height="(\d+)"/g)].map(m => [m[1], Number(m[2])]));
  const marks = [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t\/><\/hp:run>/g)];
  return marks.map(m => sizes.get(m[1]));
}

function cellLine(height: number, mark?: number, rule = "exact") {
  return '<w:p><w:pPr><w:spacing w:lineRule="' + rule + '" w:line="' + height * 20 + '"/>' +
    (mark ? '<w:rPr><w:sz w:val="' + mark * 2 + '"/></w:rPr></w:pPr>' :
      '</w:pPr><w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>Text</w:t></w:r>') + "</w:p>";
}

async function cellRows(...rows: string[]) {
  const contents = rows.map(content => '<w:tr><w:trPr><w:trHeight w:val="1920" w:hRule="exact"/></w:trPr>' +
    '<w:tc><w:tcPr><w:vAlign w:val="bottom"/></w:tcPr>' + content + "</w:tc></w:tr>");
  const xml = "<w:document><w:body><w:tbl>" + contents.join("") + "</w:tbl></w:body></w:document>";
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  return Promise.all([direct, via].map(async result => {
    const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await pkg.file("Contents/header.xml")!.async("string");
    const section = await pkg.file("Contents/section0.xml")!.async("string");
    return { header, section };
  }));
}

it("keeps empty fixed paragraphs editable and carries the baseline across them in both HWPX routes", async () => {
  const a = cellLine(16), b = cellLine(26), blank = cellLine(12, 10);
  const wrapped = b.replace("</w:t>", "</w:t><w:br/><w:t>Next</w:t>");
  const outputs = await cellRows(a + blank + b, b + blank + a, blank + a + b,
    a + b + cellLine(12, 20), b + blank + blank + a, wrapped + blank + a);
  for (const { header, section } of outputs) {
    expect(fixedCellSpacing(header, section)).toEqual([
      [[16, 0], [12, 0], [26, 8]],
      [[26, 0], [12, 0], [16, -8]],
      [[12, 0], [16, 2.4], [26, 8]],
      [[16, 0], [26, 8], [12, -18.4]],
      [[26, 0], [12, 0], [12, 0], [16, -8]],
      [[26, 0], [26, 0], [12, 0], [16, -8]],
    ]);
    expect(markHeights(header, section)).toEqual([1000, 1000, 1000, 2000, 1000, 1000, 1000]);
  }
});

it("does not leak a leading mark's size into automatic paragraphs or consecutive hard breaks", async () => {
  const content = cellLine(12, 20) + cellLine(12, 10, "auto") + cellLine(12, 11, "atLeast") +
    '<w:p><w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>A</w:t><w:br/><w:br/><w:t>B</w:t></w:r></w:p>';
  for (const { header, section } of await cellRows(content)) {
    expect(markHeights(header, section)).toEqual([2000, 1000, 1100, 1300]);
  }
});

it("keeps percentage spacing on blank lines between fixed text and reserves the trailing mark", async () => {
  const a = cellLine(16), b = cellLine(26), blank = cellLine(12, 18, "auto");
  const outputs = await cellRows(a + cellLine(18, 10, "auto") + b, b + cellLine(12, 7.5, "atLeast") + a, a + b + blank);
  for (const { header, section } of outputs) {
    const formats = cellParagraphStyles(header, section);
    expect(formats.map(p => p.map(s => Number(s.match(/<hc:prev value="(-?\d+)"/)![1]) / 200)))
      .toEqual([[0, 0, 8], [0, 0, -8], [0, 8, -10.4]]);
    const blanks = [formats[0][1], formats[1][1], formats[2][2]];
    expect(blanks.map(s => Number(s.match(/<hh:lineSpacing type="PERCENT" value="(\d+)"/)![1])))
      .toEqual([180, 160, 120]);
    const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    expect(cells[2]).toMatch(/<hp:cellMargin\b[^>]*bottom="360"/);
  }
});

it("reserves the extra space below the last automatic line without repeating it on hard breaks", async () => {
  const wide = cellLine(16, undefined, "auto");
  const broken = wide.replace("</w:t>", "</w:t><w:br/><w:br/><w:t>Last</w:t>");
  const single = cellLine(12, undefined, "auto");
  for (const { header, section } of await cellRows(wide, broken, cellLine(12, 20) + broken, single)) {
    const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
    const bottom = cells.map(c => Number(c.match(/<hp:cellMargin\b[^>]*bottom="(\d+)"/)?.[1] ?? 0));
    // 13pt at 160% reserves 5.2pt beyond the ordinary 120% line.
    expect(bottom).toEqual([520, 520, 520, 0]);
    const styles = cellParagraphStyles(header, section);
    expect(styles[1]).toHaveLength(3);
    expect(styles[1].every(s => s.includes('<hh:lineSpacing type="PERCENT" value="160"'))).toBe(true);
  }
});

async function wrappedCells() {
  const pkg = await JSZip.loadAsync(await makeCellAlignmentReport());
  const body = await pkg.file("word/document.xml")!.async("string");
  const sample = body.match(/<w:p>[\s\S]*?<\/w:p>/)![0];
  const para = (height: number, gap: number, later: boolean, plain = false) => {
    const p = sample.replace('w:line="440"', 'w:line="' + height * 20 + '"').replace('w:after="120"', 'w:after="0"')
      .replace('w:before="0"', 'w:before="' + gap * 20 + '"')
      .replace("Alpha ", later ? "Please review the schedule for the team meeting and share the notes " : "Review ")
      .replace(" End", later ? " with all members." : " the schedule for the team meeting and share notes with all members.");
    return plain ? p.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, "") : p;
  };
  const row = (anchor: string, content: string) =>
    '<w:tr><w:trPr><w:trHeight w:val="2640" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    '<w:tcMar><w:top w:w="40" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/></w:tcMar>' +
    '<w:vAlign w:val="' + anchor + '"/></w:tcPr>' + content + '</w:tc></w:tr>';
  const rows = row("top", para(18, 0, true) + para(28, 5, false)) +
    row("bottom", para(28, 0, false) + para(18, 2, true)) +
    row("center", para(18, 0, false, true) + para(28, 6, true, true));
  let id = 0;
  pkg.file("word/document.xml", body.replace(/<w:tr>[\s\S]*<\/w:tr>/, rows)
    .replace(/<wp:docPr id="\d+"/g, () => '<wp:docPr id="' + ++id + '"'));
  return pkg.generateAsync({ type: "nodebuffer" });
}

it("retains measured wrap counts and first-line leading without inserting manual breaks", async () => {
  const { source, target, word, section } = await tableRoundtrip(await wrappedCells());
  for (const table of [source, target]) {
    const layouts = table.cells.flat().flatMap(c => c.paragraphLayouts!);
    expect(layouts.map(p => p.wrappedLines?.count)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(layouts.map(p => p.wrappedLines?.firstLineLeadingPt)).toEqual(
      [4.8, 10.4, 10.4, 4.8, 4.8, 12.8].map(n => expect.closeTo(n)));
    expect(layouts.every(p => p.singleLineOffsetPt === undefined)).toBe(true);
    expect(layouts.map(p => p.spaceBeforePt)).toEqual([0, 5, 0, 2, 0, 6]);
  }
  expect(word).not.toContain("<w:br");
  expect(word.match(/<wp:inline\b/g)).toHaveLength(4);
  expect(section.match(/<hp:pic\b/g)).toHaveLength(4);
});

it("shifts only the paragraph boundary when the next wrapped line height changes", async () => {
  const { header, section } = await tableRoundtrip(await wrappedCells());
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  const spacing = fixedCellSpacing(header, section);
  expect(spacing).toEqual([[[18, 0], [28, 13]], [[28, 0], [18, -6]], [[18, 0], [28, 14]]]);
  expect(cells.map(c => c.match(/<hp:cellMargin [^>]*top="(\d+)" bottom="(\d+)"/)!.slice(1)))
    .toEqual([["440", "300"], ["1240", "660"], ["680", "620"]]);
});

it("does not estimate missing line boxes or add bottom space to overfull cells", async () => {
  const pkg = await JSZip.loadAsync(await wrappedCells());
  const body = await pkg.file("word/document.xml")!.async("string");
  const rows = body.match(/<w:tr>[\s\S]*?<\/w:tr>/g)!;
  pkg.file("word/document.xml", body
    .replace(rows[0], rows[0].replace('w:lineRule="exact"', 'w:lineRule="auto"'))
    .replace(rows[1], rows[1].replaceAll('cy="152400"', 'cy="406400"'))
    .replace(rows[2], rows[2].replace('w:val="2640"', 'w:val="1200"')));
  const { source, section } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  expect(source.cells[0][0].paragraphLayouts![0].wrappedLines).toBeUndefined();
  expect(source.cells[1][0].paragraphLayouts!.every(p => !p.wrappedLines)).toBe(true);
  expect(source.cells[2][0].paragraphLayouts!.map(p => p.wrappedLines?.count)).toEqual([2, 2]);
  expect([...section.matchAll(/<hp:cellMargin [^>]*bottom="(\d+)"/g)].map(m => +m[1])).toEqual([300, 300, 300]);
});

it("tracks the size of each wrapped line when a large label ends before the final line", async () => {
  const pkg = await JSZip.loadAsync(await wrappedCells());
  const body = await pkg.file("word/document.xml")!.async("string");
  const example = body.match(/<w:p>[\s\S]*?<\/w:p>/g)!.find(p => p.includes(">Review "))!;
  const mixed = example.replace('w:before="100"', 'w:before="0"')
    .replace('w:line="560"', 'w:line="480"')
    .replace('<w:sz w:val="24"/><w:szCs w:val="24"/>', '<w:sz w:val="28"/><w:szCs w:val="28"/>')
    .replace('<w:sz w:val="24"/><w:szCs w:val="24"/>', '<w:sz w:val="20"/><w:szCs w:val="20"/>');
  const row = (p: string) => '<w:tr><w:trPr><w:trHeight w:val="1800" w:hRule="exact"/></w:trPr>' +
    '<w:tc><w:tcPr><w:vAlign w:val="bottom"/></w:tcPr>' + p + '</w:tc></w:tr>';
  pkg.file("word/document.xml", body.replace(/<w:tr>[\s\S]*<\/w:tr>/,
    row(mixed) + row(mixed.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, ""))));
  const { source, target, word, section, header } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    const boxes = table.cells.flat().map(c => c.paragraphLayouts![0].wrappedLines?.boxes);
    expect(boxes.map(lines => lines?.map(l => l.heightPt))).toEqual([[14, 10], [14, 10]]);
    expect(boxes[0]![1].start).toBe(boxes[1]![1].start + 1);
  }
  const offsets = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<hh:offset hangul="(-?\d+)"/g)]
    .map(m => [m[1], Number(m[2])]));
  const cells = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!;
  expect(cells.map(c => c.match(/<hp:p\b/g)?.length)).toEqual([1, 1]);
  expect(word).not.toContain("<w:br/>");
  for (const [i, cell] of cells.entries()) {
    const parts = [...cell.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]*)<\/hp:t>/g)];
    expect(parts.map(m => m[2]).join("")).toBe(source.cells[i][0].textRuns.map(r => r.text).join(""));
    expect(offsets.get(parts.at(-1)![1])).toBe(i ? 32 : 60);
  }
});

it("anchors a taller picture on the second line and adjusts the first line without moving the drawing", async () => {
  const pkg = await JSZip.loadAsync(await wrappedCells());
  const body = await pkg.file("word/document.xml")!.async("string");
  const first = body.match(/<w:p>[\s\S]*?<\/w:p>/)![0];
  pkg.file("word/document.xml", body.replace(first, first.replace('w:line="360"', 'w:line="520"')
    .replaceAll('cy="152400"', 'cy="228600"')));
  const { source, target, section, header } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    const lines = table.cells[0][0].paragraphLayouts![0].wrappedLines!.boxes!;
    expect(lines.map(l => [l.heightPt, !!l.hasPicture])).toEqual([[12, false], [18, true]]);
  }
  const firstCell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  expect(firstCell).toMatch(/<hp:cellMargin [^>]*top="480"/);
  const para = firstCell.match(/<hp:p\b[\s\S]*?<\/hp:p>/)![0];
  const offsets = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<hh:offset hangul="(-?\d+)"/g)]
    .map(m => [m[1], Number(m[2])]));
  expect([...para.matchAll(/<hp:run charPrIDRef="(\d+)">/g)].map(m => offsets.get(m[1]))).toEqual([70, 20, 0, 20]);
});

it("uses unkerned Word cell text by default and distinguishes the inherited and direct size thresholds", async () => {
  const run = (text: string, props = "", size = 24) =>
    '<w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="' + size + '"/>' + props + '</w:rPr><w:t>' + text + '</w:t></w:r>';
  const rows = '<w:p>' + run("Volume") + run("Wide", '<w:kern w:val="24"/>') +
    run("Friday", '<w:kern w:val="26"/>') + run("Monday", '<w:rStyle w:val="Kern"/>') +
    run("Small", '<w:rStyle w:val="Kern"/>', 18) + run("Reset", '<w:rStyle w:val="Kern"/><w:kern w:val="0"/>') + '</w:p>';
  const pkg = new JSZip()
    .file("word/document.xml", "<w:document><w:body><w:tbl><w:tr><w:tc>" + rows + "</w:tc></w:tr></w:tbl></w:body></w:document>")
    .file("word/styles.xml", '<w:styles><w:style w:type="character" w:styleId="Kern"><w:rPr><w:kern w:val="21"/></w:rPr></w:style></w:styles>');
  const { source, target, word, section, header } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    expect(table.cells[0][0].textRuns.map(r => r.kerningMinPt)).toEqual([0, 12, 13, 10.5, 10.5, 0]);
  }
  expect(word.match(/<w:kern w:val="21"\/>/g)).toHaveLength(2);
  const flags = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*useKerning="(\d)"/g)].map(m => [m[1], m[2]]));
  const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  expect([...cell.matchAll(/<hp:run charPrIDRef="(\d+)">/g)].map(m => flags.get(m[1])))
    .toEqual(["0", "1", "0", "1", "0", "0"]);
});

// Word moves v-text-anchor to the shape, removes o:title and omits VML
// defaults on save. Keep the fixture independent of Word and its metadata.
function savedRect(row: number, anchor: string, stroke = "", textbox = "", shapeId = "s_2_" + row) {
  return '<w:r><w:pict><v:rect id="' + shapeId + '" o:spid="_x0000_s' + (1200 + row) +
    '" alt="report_c_' + row + '_0" style="position:absolute;margin-left:30pt;margin-top:' + (30 + row * 90) +
    'pt;width:5in;height:90pt;v-text-anchor:' + anchor + '" filled="f" ' + stroke + '>' +
    '<v:textbox ' + textbox + '><w:txbxContent><w:p><w:pPr><w:spacing w:line="440" w:lineRule="exact"/>' +
    '</w:pPr><w:r><w:t>Edited</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect></w:pict></w:r>';
}

function savedBoxes(...shapes: string[]) {
  return new JSZip().file("word/document.xml", "<w:document><w:body><w:p>" + shapes.join("") +
    "</w:p></w:body></w:document>").generateAsync({ type: "nodebuffer" });
}

it.each([
  [0, "0.1"], [3, "0.12"], [4, "0.2"], [5, "0.2"], [6, "0.25"], [7, "0.3"], [8, "0.4"], [12, "0.5"], [24, "1.0"],
] as const)("keeps all four Word cell edges at %i eighths of a point through a compact rectangle", async (size, mm) => {
  const sides = ["top", "bottom", "left", "right", "insideH", "insideV"];
  const rules = sides.map(side => '<w:' + side + ' w:val="' + (size ? "single" : "nil") +
    '" w:sz="' + size + '" w:color="284578"/>').join("");
  const cell = '<w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc>';
  const row = '<w:tr>' + cell.repeat(2) + '</w:tr>';
  const xml = '<w:document><w:body><w:tbl><w:tblPr><w:tblBorders>' + rules + '</w:tblBorders></w:tblPr>' +
    row.repeat(2) + '</w:tbl></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const { source, target, word, section, header } = await tableRoundtrip(input);
  expect(word).not.toContain("<v:line ");
  expect(target.cells.flat().map(c => c.borders)).toEqual(source.cells.flat().map(c => c.borders));
  expect(target.cells[0][0].borders!.left.widthPt).toBe(size / 8);
  expect(section).toMatch(/<hp:tbl\b[^>]*borderFillIDRef="1"/);
  const edge = size ? 'type="SOLID" width="' + mm + ' mm" color="#284578"' : 'type="NONE" width="0.1 mm"';
  const cells = [...section.matchAll(/<hp:tc\b[^>]*borderFillIDRef="(\d+)"/g)];
  expect(cells).toHaveLength(4);
  for (const [, ref] of cells) {
    const fill = header.split('<hh:borderFill id="' + ref + '"')[1].split("</hh:borderFill>")[0];
    for (const side of sides.slice(0, 4)) expect(fill).toContain("<hh:" + side + "Border " + edge);
  }
});

it("reads a Word-edited compact grid from its current outlines, including disabled and default lines", async () => {
  const input = await savedBoxes(...["", 'stroked="f"', 'strokecolor="#c36" strokeweight="1.5pt"']
    .map((stroke, r) => savedRect(r, "top", stroke).replace("report_c_", "flow_tbl_2_row_4_c_")));
  const { source, target } = await tableRoundtrip(input);
  for (const table of [source, target]) {
    const cells = table.cells.flat();
    expect(cells.map(c => c.borders?.left)).toEqual([
      { color: "#000000", widthPt: 0.75, style: "SOLID" },
      { color: "#000000", widthPt: 0, style: "NONE" },
      { color: "#CC3366", widthPt: 1.5, style: "SOLID" },
    ]);
    expect(cells[0].borders!.top).not.toBe(cells[0].borders!.left);
  }
});

it("keeps the legacy border model on unrelated rectangles with cell-like names", async () => {
  const input = await savedBoxes(savedRect(0, "top"), savedRect(1, "top", 'stroked="f"'));
  const { source, target } = await tableRoundtrip(input);
  for (const table of [source, target]) expect(table.cells.flat().every(c => !c.borders)).toBe(true);
});

it("distinguishes an unlined Word cell from one with a separate editable rule", async () => {
  const first = savedRect(0, "top", 'stroked="f"').replace("report_c_", "flow_tbl_3_c_");
  const last = savedRect(1, "top", 'stroked="f"').replace("report_c_", "flow_tbl_3_c_");
  const rule = '<w:r><w:pict><v:line id="s_2_0_edge0" alt="flow_tbl_3_edge_h_0_0_1" strokecolor="#248" ' +
    'from="30pt,30pt" to="390pt,30pt"/></w:pict></w:r>';
  const { source, target, word } = await tableRoundtrip(await savedBoxes(first, last, rule));
  for (const table of [source, target]) {
    expect(table.cells[0][0].borders?.top).toEqual({ style: "SOLID", color: "#224488", widthPt: 0.75 });
    expect(Object.values(table.cells[1][0].borders!).map(e => e.style)).toEqual(Array(4).fill("NONE"));
  }
  expect(word.match(/<v:line\b/g)).toHaveLength(1);
});

it.each([0, 2])("preserves %i repeating rows on each page through positioned Word cells", async count => {
  const rows = Array.from({ length: 5 }, (_, i) => "<w:tr><w:trPr>" +
    (i < count ? "<w:tblHeader/>" : "") + '<w:trHeight w:val="440" w:hRule="exact"/></w:trPr>' +
    "<w:tc><w:p><w:r><w:t>Row " + i + "</w:t></w:r></w:p></w:tc></w:tr>").join("");
  const xml = "<w:document><w:body><w:tbl>" + rows + '</w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="3200"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const word = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const via = await pipe.convertDocxToHwpx(docx);
  for (const result of [direct, via]) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.headerRowCount)).toEqual([count, count]);
    expect(tables[1].cells.map(row => row[0].textRuns[0].text)).toEqual(count ? ["Row 0", "Row 1", "Row 4"] : ["Row 4"]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect([...section.matchAll(/<hp:tbl\b[^>]*repeatHeader="(\d)"/g)].map(m => m[1])).toEqual(count ? ["1", "1"] : ["0", "0"]);
    expect([...section.matchAll(/<hp:tc\b[^>]*header="(\d)"/g)].map(m => m[1]).join("")).toBe(count ? "1100110" : "00000");
  }
  expect([...word.matchAll(/<v:rect\b[^>]*\bid="[^"]*_hdr(\d+)"/g)].map(m => +m[1])).toEqual([count, count]);
});

it("reads header and inset markers together on a single cell saved by Word", async () => {
  const { source, target, word, section } = await tableRoundtrip(await savedBoxes(
    savedRect(0, "top", "", 'inset="5.4pt,0,4.8pt,0"', "s_2_0_inset14_hdr0")));
  for (const table of [source, target]) {
    expect(table.headerRowCount).toBe(0);
    expect(table.cells[0][0].innerPaddingPt?.right).toBe(5.5);
  }
  expect(word).toMatch(/<v:rect\b[^>]*\bid="s_\d+_\d+_inset14_hdr0"/);
  expect(section).toMatch(/<hp:tbl\b[^>]*repeatHeader="0"/);
  expect(section).toMatch(/<hp:tc\b[^>]*header="0"/);
});

it.each([["", ""], ["_hdr3", ""], ["_hdr0", "_hdr2"]])(
  "keeps legacy header defaults for missing or inconsistent cell markers (%s, %s)", async (first, second) => {
    const { source, target, word, section } = await tableRoundtrip(await savedBoxes(
      savedRect(0, "top", "", "", "s_2_0" + first), savedRect(1, "top", "", "", "s_2_1" + second)));
    expect(source.headerRowCount).toBeUndefined();
    expect(target.headerRowCount).toBeUndefined();
    expect(word).not.toContain("_hdr");
    expect(section).toMatch(/<hp:tbl\b[^>]*repeatHeader="1"/);
    expect([...section.matchAll(/<hp:tc\b[^>]*header="(\d)"/g)].map(m => m[1])).toEqual(["1", "0"]);
  });

it("reads resaved shape anchors and gives explicit textbox alignment precedence", async () => {
  const { source, target, section } = await tableRoundtrip(await savedBoxes(
    savedRect(0, "top"), savedRect(1, "middle"), savedRect(2, "bottom"),
    savedRect(3, "bottom", "", 'style="v-text-anchor:top"')));
  for (const table of [source, target]) {
    expect(table.cells.flat().map(c => c.verticalAlign)).toEqual(["top", "center", "bottom", "top"]);
  }
  expect(section).toContain('vertAlign="BOTTOM"');
});

it("keeps the usable Word grid width when a VML outline consumes both inner edges", async () => {
  for (const [size, left, right, expected] of [
    [2, 108, 108, 5.2], [4, 108, 108, 4.9], [6, 108, 108, 4.7], [8, 108, 108, 4.4],
    [0, 108, 108, 5.4], [4, 108, 0, -0.5], [4, 3, 3, -0.15], [4, 0, 0, 0],
  ]) {
    const sides = ["left", "right", "top", "bottom"].map(side =>
      '<w:' + side + ' w:val="' + (size ? 'single' : 'nil') + '" w:sz="' + size + '"/>').join("");
    const body = '<w:document><w:body><w:tbl><w:tr><w:tc><w:tcPr><w:tcBorders>' + sides +
      '</w:tcBorders><w:tcMar><w:left w:type="dxa" w:w="' + left + '"/><w:right w:type="dxa" w:w="' +
      right + '"/></w:tcMar></w:tcPr><w:p><w:r><w:t>Volume 24</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
    const input = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
    const { source, target, word } = await tableRoundtrip(input);
    const inset = word.match(/<v:textbox [^>]*inset="([^"]+)"/)![1].split(",").map(parseFloat);
    expect(inset).toEqual([left / 20, 0, expected, 0]);
    expect(target.cells[0][0].innerPaddingPt).toEqual(source.cells[0][0].innerPaddingPt);
    expect(target.colWidthsPt).toEqual(source.colWidthsPt);
  }
});

it("keeps distinct Word grid sides and draws a shared rule only once across a DOCX round trip", async () => {
  const borders = '<w:tblBorders><w:top w:val="double" w:color="BC0011" w:sz="16"/>' +
    '<w:left w:val="single" w:color="004455" w:sz="12"/><w:bottom w:val="nil"/>' +
    '<w:right w:val="dashed" w:color="0000CC" w:sz="8"/><w:insideV w:val="dotted" w:sz="6"/></w:tblBorders>';
  const cell = '<w:tc><w:p><w:r><w:t>Header</w:t></w:r></w:p></w:tc>';
  const body = '<w:document><w:body><w:tbl><w:tblPr>' + borders + '</w:tblPr><w:tr>' + cell + cell +
    '</w:tr></w:tbl></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
  const { source, target, word, section, header } = await tableRoundtrip(input);
  expect(target.cells[0].map(c => c.borders)).toEqual(source.cells[0].map(c => c.borders));
  expect(word.match(/<v:line\b/g)).toHaveLength(5);
  expect(word.match(/<v:rect [^>]*stroked="f"/g)).toHaveLength(2);
  expect(section).not.toContain("<hp:line ");
  expect(section.match(/<hp:tc\b/g)).toHaveLength(2);
  expect(header).toContain('<hh:topBorder type="DOUBLE_SLIM"');
  expect(header).toContain('<hh:rightBorder type="DOT"');
  expect(header).toContain('<hh:rightBorder type="DASH"');
});

it("recovers the adjusted inset once after Word saves a cell, retaining later margin edits", async () => {
  const { source, target, word } = await tableRoundtrip(await savedBoxes(
    savedRect(0, "top", "", 'inset="5.4pt,0,4.8pt,0"', "s_2_0_inset14")));
  for (const table of [source, target]) {
    expect(table.cells[0][0].innerPaddingPt).toEqual({ left: 5.4, right: 5.5, top: 0, bottom: 0 });
    expect(table.cells[0][0].textRuns[0].text).toBe("Edited");
  }
  expect(word).toContain('inset="5.40pt,0.00pt,4.80pt,0.00pt"');
});

it("reserves the complete double rule in automatic rows and reimports its VML width only once", async () => {
  const row = (fixed: boolean) =>
    '<w:tr>' + (fixed ? '<w:trPr><w:trHeight w:hRule="exact" w:val="700"/></w:trPr>' : '') +
    '<w:tc><w:tcPr><w:tcBorders><w:bottom w:val="double" w:sz="16" w:color="A81522"/></w:tcBorders></w:tcPr>' +
    '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr><w:r><w:t>Rate</w:t></w:r></w:p></w:tc></w:tr>';
  const xml = '<w:document><w:body><w:tbl>' + row(false) + row(false) + row(true) + '</w:tbl></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const { source, target, word, header } = await tableRoundtrip(input);
  for (const table of [source, target]) {
    expect(table.cells[1][0].borders?.top).toEqual({ color: "#A81522", widthPt: 6, style: "DOUBLE_SLIM" });
    expect(table.rowHeightsPt).toEqual([23, 26, 35]);
  }
  expect(word.match(/strokeweight="6pt"><v:stroke linestyle="thinThin"/g)).toHaveLength(3);
  expect(header).toContain('<hh:bottomBorder type="DOUBLE_SLIM" width="2.0 mm" color="#A81522"');
});

it("counts double rules when paginating automatic rows and repeats only the header", async () => {
  const rows = Array.from({ length: 17 }, (_, i) =>
    '<w:tr>' + (i === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : "") +
    '<w:tc><w:tcPr><w:tcBorders><w:bottom w:val="double" w:sz="24"/></w:tcBorders></w:tcPr>' +
    '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr><w:r><w:t>Row ' +
    (i + 1) + '</w:t></w:r></w:p></w:tc></w:tr>').join("");
  const body = '<w:document><w:body><w:tbl>' + rows + '</w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="9800"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertDocxToHwpx(input);
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  for (const result of [direct, via]) {
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowCount)).toEqual([14, 4]);
    expect(tables[1].cells.map(row => row[0].textRuns[0].text)).toEqual(["Row 1", "Row 15", "Row 16", "Row 17"]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/pageBreak="1"/g)).toHaveLength(1);
  }
});

it("reads saved grid lines in inches and leaves moved or unrelated lines as drawings", async () => {
  const rule = (id: string, alt: string, y: number) =>
    '<w:r><w:pict><v:line id="' + id + '" o:spid="_x0000_s' + (1300 + y) + '" alt="' + alt +
    '" style="position:absolute" from="30pt,' + y + 'pt" to="390pt,' + y + 'pt">' +
    '<v:stroke dashstyle="1 1"/></v:line></w:pict></w:r>';
  const input = await savedBoxes(
    savedRect(0, "top", 'stroked="f"'),
    rule("s_2_0_edge0", "report_edge_h_0_0_1", 30).replace("390pt", "5.41667in"),
    rule("s_2_0_edge1", "report_edge_h_1_0_1", 117),
    rule("other", "report_edge_h_1_0_1", 120));
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(input);
  const elements = canvasDocument.pages[0].elements;
  const cell = elements.find(e => e.tableData)!.tableData!.cells[0][0];
  expect(cell.borders?.top).toEqual({ style: "DOT", color: "#000000", widthPt: 0.75 });
  expect(cell.borders?.bottom.style).toBe("NONE");
  expect(elements.filter(e => e.type === "line").map(e => e.bounds.y)).toEqual([117, 120]);
});

it("expands Word's short RGB values in saved fills, outlines and individual grid lines", async () => {
  const filled = savedRect(0, "top", 'stroked="f"').replace('filled="f"', 'filled="t" fillcolor="#Fec"');
  const line = '<w:r><w:pict><v:line id="s_2_0_edge0" alt="report_edge_h_0_0_1" strokecolor="#249" ' +
    'from="30pt,30pt" to="390pt,30pt"/></w:pict></w:r>';
  const { source, target, header } = await tableRoundtrip(await savedBoxes(filled, line));
  for (const table of [source, target]) {
    const cell = table.cells[0][0];
    expect(cell.backgroundColor).toBe("#FFEECC");
    expect(cell.borders?.top.color).toBe("#224499");
  }
  expect(header).toContain('color="#224499"');
  expect(header).toContain('faceColor="#FFEECC"');
  const plain = await tableRoundtrip(await savedBoxes(savedRect(0, "top", 'strokecolor="#c36"')));
  expect(plain.source.cells[0][0].borderColor).toBe("#CC3366");
  expect(plain.target.cells[0][0].borderColor).toBe("#CC3366");
});

it("expands short background, shadow and gradient colors while retaining full RGB values", async () => {
  const doc = await savedBoxes(
    '<w:r><w:pict><v:rect id="bg_0" style="position:absolute" fillcolor="#abc"/></w:pict></w:r>',
    '<w:r><w:pict><v:rect id="box" style="position:absolute;width:80pt;height:40pt" fillcolor="#246">' +
    '<v:fill type="gradient" color2="#FeD" colors="25% #9b0;50% #122334"/>' +
    '<v:shadow on="t" color="#234"/></v:rect></w:pict></w:r>');
  const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(doc);
  const page = canvasDocument.pages[0];
  expect(page.backgroundColor).toBe("#AABBCC");
  const style = page.elements[0].style;
  expect(style.shadow?.color).toBe("#223344");
  expect(style.gradient?.stops.map(s => s.color)).toEqual(["#224466", "#99BB00", "#122334", "#FFEEDD"]);
});

it("restores omitted VML inset defaults without adding padding to explicit zeros", async () => {
  const { source, target } = await tableRoundtrip(await savedBoxes(
    savedRect(0, "top"), savedRect(1, "top", "", 'inset="0,0,0,0"'),
    savedRect(2, "top", "", 'inset="5.4pt,0,5.4pt,0"')));
  for (const table of [source, target]) {
    expect(table.cells.flat().map(c => c.innerPaddingPt)).toEqual([
      { left: 7.2, top: 3.6, right: 7.2, bottom: 3.6 },
      { left: 0, top: 0, right: 0, bottom: 0 },
      { left: 5.4, top: 0, right: 5.4, bottom: 0 },
    ]);
  }
});

it("preserves implicit black and 0.75pt VML outlines as well as colored and disabled borders", async () => {
  const { source, target } = await tableRoundtrip(await savedBoxes(
    savedRect(0, "top"), savedRect(1, "top", 'strokeweight=".5pt"'),
    savedRect(2, "top", 'strokecolor="#00A0B0" strokeweight="2pt"'),
    savedRect(3, "top", 'stroked="f"')));
  for (const table of [source, target]) {
    expect(table.cells.flat().map(c => [c.borderColor, c.borderWidth])).toEqual([
      ["#000000", 0.75], ["#000000", 0.5], ["#00A0B0", 2], [undefined, 0],
    ]);
  }
});

it("recovers a single exported cell after Word removes its title, without promoting unrelated labels", async () => {
  const pipeline = new CanvasPipeline();
  const saved = await pipeline.convertDocxToHwpx(await savedBoxes(savedRect(0, "top")));
  const cell = saved.canvasDocument.pages[0].elements[0].tableData!.cells[0][0];
  expect(cell.textRuns[0].text).toBe("Edited");
  expect(cell.paragraphLayouts?.[0].lineHeightPt).toBe(22);
  const label = await pipeline.convertDocxToHwpx(await savedBoxes(savedRect(0, "top", "", "", "label")));
  expect(label.canvasDocument.pages[0].elements[0].tableData).toBeUndefined();
});

it("reserves the final fixed line's space below the baseline when centering or bottom-aligning a cell", async () => {
  const pkg = await JSZip.loadAsync(await makeCellAlignmentReport());
  const xml = await pkg.file("word/document.xml")!.async("string");
  const mixed = xml.match(/<w:p>[\s\S]*?<\/w:p>/)![0].replace('w:after="120"', 'w:after="0"');
  const plain = mixed.replace(/<w:drawing>[\s\S]*?<\/w:drawing>/, "");
  const row = (alignment: string, content: string) =>
    '<w:tr><w:trPr><w:trHeight w:val="1500" w:hRule="exact"/></w:trPr><w:tc><w:tcPr>' +
    '<w:tcMar><w:bottom w:w="60" w:type="dxa"/></w:tcMar><w:vAlign w:val="' + alignment +
    '"/></w:tcPr>' + content + '</w:tc></w:tr>';
  const rows = row("top", mixed) + row("bottom", mixed + mixed) + row("center", plain) +
    row("bottom", plain.replace('w:lineRule="exact"', 'w:lineRule="atLeast"'));
  pkg.file("word/document.xml", xml.replace(/<w:tr>[\s\S]*<\/w:tr>/, rows));
  const { source, target, section } = await tableRoundtrip(await pkg.generateAsync({ type: "nodebuffer" }));
  for (const table of [source, target]) {
    expect(table.cells.flat().map(c => c.innerPaddingPt?.bottom)).toEqual([3, 3, 3, 3]);
  }
  expect([...section.matchAll(/<hp:cellMargin [^>]*bottom="(\d+)"/g)].map(m => +m[1])).toEqual([300, 740, 500, 300]);
});

function fullyMergedTable(vertical: boolean, horizontal: boolean, tail = false) {
  const rows = [371, 643, 882, ...(tail ? [550] : [])].map((height, r) => {
    const merge = !vertical || r === 3 ? "" : r ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>';
    const span = horizontal ? '<w:gridSpan w:val="2"/>' : "";
    const cells = Array.from({ length: horizontal ? 1 : 2 }, (_, c) =>
      "<w:tc><w:tcPr>" + span + merge + "</w:tcPr><w:p><w:r><w:t>" +
      (vertical && r && r < 3 ? "" : "Item " + r + c) + "</w:t></w:r></w:p></w:tc>").join("");
    return '<w:tr><w:trPr><w:trHeight w:hRule="exact" w:val="' + height + '"/></w:trPr>' + cells + "</w:tr>";
  });
  const xml = '<w:document><w:body><w:tbl><w:tblPr><w:tblBorders>' +
    '<w:bottom w:val="single" w:sz="8" w:color="004488"/></w:tblBorders></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="2340"/><w:gridCol w:w="3800"/></w:tblGrid>' +
    rows.join("") + "</w:tbl></w:body></w:document>";
  return new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
}

it.each([[true, false, false], [true, false, true], [false, true, false], [true, true, false]])(
  "retains hidden Word grid boundaries (vertical %s, horizontal %s, following row %s)", async (v, h, tail) => {
    const { source, target, word, section } = await tableRoundtrip(await fullyMergedTable(v, h, tail));
    expect(source.rowCount).toBe(tail ? 4 : 3);
    expect(source.colCount).toBe(2);
    expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
    expect(target.colWidthsPt).toEqual(source.colWidthsPt);
    expect(target.headerRowCount).toBe(0);
    const cells = (rows: CanvasTableCell[][]) => rows.map(row => row.map(c =>
      [c.row, c.col, c.rowSpan ?? 1, c.colSpan ?? 1, c.borders?.bottom]));
    expect(cells(target.cells)).toEqual(cells(source.cells));
    expect(word.match(/<v:rect\b/g)).toHaveLength(source.cells.flat().length);
    expect(section).toContain('rowCnt="' + source.rowCount + '" colCnt="2"');
    expect(section).toContain('<hp:cellSpan colSpan="' + (h ? 2 : 1) + '" rowSpan="' + (v ? 3 : 1) + '"');
    expect(section.match(/<hp:tc\b/g)).toHaveLength(source.cells.flat().length);
    expect(section).not.toContain("<hp:line ");
  });

function savedGrid(row: number, marker: string) {
  return savedRect(row, "top", 'stroked="f"', 'inset="5.4pt,0,4.8pt,0"', "s_2_" + row + marker)
    .replace("report_c_", "flow_tbl_3_row_4_part_1_c_");
}

it("keeps hidden splits through a Word-style save with no title and rounded outer edges", async () => {
  const first = savedGrid(0, "_inset14_hdr1_grid_r2500_9002_18002_c12300_36000");
  const second = savedGrid(1, "").replace("_c_1_0", "_c_2_0");
  const { source, target } = await tableRoundtrip(await savedBoxes(first, second));
  for (const t of [source, target]) {
    expect(t.rowHeightsPt).toEqual([25, 65, 90]);
    expect(t.colWidthsPt).toEqual([123, 237]);
    expect(t.headerRowCount).toBe(1);
    expect(t.cells[0][0].innerPaddingPt?.right).toBe(5.5);
    expect(t.cells[2][0].borders?.bottom.style).toBe("NONE");
  }
});

it.each(["r0_9000_18000", "r8300_8100_18000", "r2500_9000_20000", "r2500_8500_18000",
  "r2500_bad_18000", "r" + "1_".repeat(120) + "18000"])(
  "ignores incompatible grid data without dropping current cell formatting (case %#)", async value => {
    const { source } = await tableRoundtrip(await savedBoxes(
      savedGrid(0, "_inset14_hdr1_grid_" + value), savedGrid(1, "").replace("_c_1_0", "_c_2_0")));
    expect(source.rowHeightsPt).toEqual([90, 90]);
    expect(source.headerRowCount).toBe(1);
    expect(source.cells[0][0].innerPaddingPt?.right).toBe(5.5);
  });

it("keeps geometry authoritative after edits to cell addresses or duplicate header markers", async () => {
  for (const next of ["", "_hdr0_grid_r2500_9000_18000"]) {
    const { source } = await tableRoundtrip(await savedBoxes(
      savedGrid(0, "_hdr1_grid_r2500_9000_18000"), savedGrid(1, next)));
    expect(source.rowHeightsPt).toEqual([90, 90]);
    expect(source.headerRowCount).toBe(next ? undefined : 1);
  }
});

it("keeps an unlined table continuation free of default outer rules", async () => {
  const { source, target, section } = await tableRoundtrip(await savedBoxes(savedGrid(0, "_hdr0"), savedGrid(1, "")));
  for (const t of [source, target]) expect(t.cells[1][0].borders?.top.style).toBe("NONE");
  expect(section).toMatch(/<hp:tbl\b[^>]*borderFillIDRef="1"/);
});

it.each([true, false])("retains narrow trailing Word tracks without inflating the table (merged %s)", async merged => {
  const input = await JSZip.loadAsync(await fullyMergedTable(merged, false, true));
  const xml = await input.file("word/document.xml")!.async("string");
  input.file("word/document.xml", xml.replace('w:w="3800"', 'w:w="120"').replace('w:val="550"', 'w:val="140"'));
  const { source, target } = await tableRoundtrip(await input.generateAsync({ type: "nodebuffer" }));
  expect(source.colWidthsPt[1]).toBe(6);
  expect(source.rowHeightsPt?.[3]).toBeLessThan(10);
  expect(target.colWidthsPt).toEqual(source.colWidthsPt);
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
});

it("ignores an incomplete or overlapping grid while retaining a moved table", async () => {
  const first = savedGrid(0, "_hdr0_grid_r2500_9000_18000").replace("margin-top:30pt", "margin-top:70pt");
  const next = savedGrid(1, "").replace("_c_1_0", "_c_2_0").replace("margin-top:120pt", "margin-top:160pt");
  const read = async (...cells: string[]) => (await tableRoundtrip(await savedBoxes(...cells))).source.rowHeightsPt;
  expect(await read(first, next)).toEqual([25, 65, 90]);
  expect(await read(first, next, next)).toEqual([90, 90]);
  expect(await read(first)).toEqual([90]);
  expect(await read(first, next.replace("width:5in", "width:4in"))).toEqual([90, 90]);
  expect(await read(first, next.replace("height:90pt", "height:80pt"))).toEqual([90, 80]);
});

it("ignores a grid hint on foreign rectangles or on a later cell", async () => {
  const hint = "_hdr0_grid_r2500_9000_18000";
  const first = savedGrid(0, hint);
  const second = savedGrid(1, "").replace("_c_1_0", "_c_2_0");
  const foreign = (s: string) => s.replace("flow_tbl_3_row_4_part_1", "report");
  for (const rects of [[foreign(first), foreign(second)], [first.replace(hint, ""), second.replace("s_2_1", "s_2_1" + hint)]]) {
    const { source } = await tableRoundtrip(await savedBoxes(...rects));
    expect(source.rowHeightsPt).toEqual([90, 90]);
  }
});

it.each([
  // The extra 7pt above and below a 13pt run splits into 5.6pt and 1.4pt.
  ["single", 2, 20, 13, "center", 0.125, 573, 153],
  ["single", 14, 20, 13, "bottom", 0.875, 648, 228],
  ["double", 10, 15.75, 12.5, "top", 1.875, 448, 188],
  ["single", 1, 20, 13, "top", 0.0625, 566, 6],
  ["single", 8, 20, 13, "center", 0.5, 610, 190],
] as const)("rounds %s rules of %i eighths after adding the text offset", async (kind, size, pitch, font, align, inset, top, bottom) => {
  const edges = ["top", "bottom"].map(side => '<w:' + side + ' w:val="' + kind + '" w:sz="' + size + '"/>').join("");
  const xml = '<w:document><w:body><w:tbl><w:tblPr><w:tblBorders>' + edges +
    '</w:tblBorders></w:tblPr><w:tr><w:tc><w:tcPr><w:vAlign w:val="' + align + '"/></w:tcPr>' +
    '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="' + pitch * 20 + '"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Courier New"/><w:sz w:val="' + font * 2 + '"/></w:rPr><w:t>Data</w:t></w:r>' +
    '</w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
  const pipe = new CanvasPipeline();
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const direct = await pipe.convertDocxToHwpx(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  for (const route of [direct, await pipe.convertDocxToHwpx(docx)]) {
    const data = route.canvasDocument.pages[0].elements[0].tableData!;
    expect(data.cells[0][0].innerPaddingPt).toMatchObject({ top: inset, bottom: inset });
    const section = await (await JSZip.loadAsync(route.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section).toContain('top="' + top + '" bottom="' + bottom + '"/>');
  }
});

it("preserves sixteenth-point cell insets when compensating for a Word outline", async () => {
  const box = savedRect(0, "middle", 'strokeweight="1pt"', 'inset="0.0625pt,0.1875pt,1.5625pt,0.875pt"', "s_2_0_hdr0")
    .replace("report_c_", "flow_tbl_0_c_");
  const { source, target, word } = await tableRoundtrip(await savedBoxes(box));
  expect(word).toContain("_inset20_hdr0");
  expect(source.cells[0][0].innerPaddingPt).toEqual({ left: 0.0625, top: 0.1875, right: 1.5625, bottom: 0.875 });
  expect(target.cells[0][0].innerPaddingPt).toEqual(source.cells[0][0].innerPaddingPt);
});

it.each([2, 102, 205])("keeps VML shape ids distinct across a %i-cell table, its neighbour and following text", async count => {
  const table = (n: number, prefix: string) => "<w:tbl><w:tblGrid>" + '<w:gridCol w:w="50"/>'.repeat(n) +
    "</w:tblGrid><w:tr>" + Array.from({ length: n }, (_, c) =>
      "<w:tc><w:p><w:r><w:t>" + prefix + c + "</w:t></w:r></w:p></w:tc>").join("") + "</w:tr></w:tbl>";
  const body = table(count, "A") + (count > 2 ? table(3, "B") : "") + "<w:p><w:r><w:t>Summary</w:t></w:r></w:p>";
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + "</w:body></w:document>");
  const pipe = new CanvasPipeline();
  const { canvasDocument } = await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  // Moving the summary makes this a positioned document even for a small
  // table that now normally exports as native Word rows.
  const summary = canvasDocument.pages[0].elements.at(-1)!;
  summary.bounds.y += 12;
  const render = () => new DocxCanvasRenderer().renderToBuffer(canvasDocument);
  const read = async (buffer: Buffer) => (await JSZip.loadAsync(buffer)).file("word/document.xml")!.async("string");
  const docx = await render();
  const word = await read(docx);
  const shapes = [...word.matchAll(/<v:rect\b[^>]*\bid="([^"]+)"[^>]*\balt="([^"]+)"/g)];
  expect(shapes).toHaveLength(count + (count > 2 ? 3 : 0) + 1);
  expect(new Set(shapes.map(m => m[1])).size).toBe(shapes.length);
  expect(shapes.filter(m => m[2].startsWith("flow_tbl_0_c_")).map(m => m[2])).toEqual(
    Array.from({ length: count }, (_, c) => "flow_tbl_0_c_0_" + c));
  expect(await read(await render())).toBe(word);
  const reopened = await pipe.convertDocxToHwpx(docx);
  const elements = reopened.canvasDocument.pages.flatMap(page => page.elements);
  expect(elements[0].tableData!.cells[0]).toHaveLength(count);
  expect(elements.at(-1)!.textRuns![0].text).toBe("Summary");
  expect(elements.at(-1)!.bounds.y).toBeCloseTo(summary.bounds.y);
});

function sparseGrid(rows: string[]) {
  const xml = '<w:document><w:body><w:tbl><w:tblPr><w:tblBorders>' +
    '<w:bottom w:val="double" w:sz="16" w:color="A81522"/></w:tblBorders></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="800"/><w:gridCol w:w="1400"/><w:gridCol w:w="2200"/></w:tblGrid>' +
    rows.join("") + "</w:tbl></w:body></w:document>";
  return new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
}

function sparseRow(before: number, span: number, merge = "") {
  const leading = before ? '<w:gridBefore w:val="' + before + '"/>' : "";
  const after = 3 - before - span;
  const trailing = after ? '<w:gridAfter w:val="' + after + '"/>' : "";
  const vertical = merge ? '<w:vMerge w:val="' + merge + '"/>' : "";
  return "<w:tr><w:trPr>" + leading + trailing + '</w:trPr><w:tc><w:tcPr><w:gridSpan w:val="' +
    span + '"/>' + vertical + "</w:tcPr><w:p><w:r><w:t>" + (merge === "continue" ? "" : "Item") +
    "</w:t></w:r></w:p></w:tc></w:tr>";
}

it.each([
  [sparseRow(1, 1)],
  [sparseRow(1, 1), sparseRow(1, 1)],
  [sparseRow(0, 3), sparseRow(1, 1)],
  [sparseRow(1, 2), sparseRow(0, 3)],
  [sparseRow(0, 1), sparseRow(0, 2)],
  [sparseRow(1, 2, "restart"), sparseRow(1, 2, "continue")],
])("keeps omitted Word columns distinct from merged and empty cells (case %#)", async (...rows) => {
  const { source, target, word, section } = await tableRoundtrip(await sparseGrid(rows));
  expect(source.colWidthsPt).toEqual([40, 70, 110]);
  expect(target.colWidthsPt).toEqual(source.colWidthsPt);
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
  const cells = (data: CanvasTableCell[][]) => data.map(row => row.map(c =>
    [c.col, c.rowSpan ?? 1, c.colSpan ?? 1, c.widthPt, c.borders?.bottom]));
  expect(cells(target.cells)).toEqual(cells(source.cells));
  expect(word.match(/<v:rect\b/g)).toHaveLength(source.cells.flat().length);
  expect(section).toContain('colCnt="3"');
  expect(section).toContain('width="22000"');
  expect(section.match(/>Item</g)).toHaveLength(source.cells.flat().length);
  expect(section).not.toContain("<hp:line ");
});

it("restores a moved Word table from the first visible column, including a title-free saved cell", async () => {
  const box = savedGrid(0, "_hdr0_grid_c4000_40000_51000_s11")
    .replace("_c_0_0", "_c_0_1").replace("margin-left:30pt", "margin-left:85pt");
  const result = await new CanvasPipeline().convertDocxToHwpx(await savedBoxes(box));
  const table = result.canvasDocument.pages[0].elements.find(e => e.tableData)!;
  expect(table.bounds).toMatchObject({ x: 45, width: 510 });
  expect(table.tableData?.colWidthsPt).toEqual([40, 360, 110]);
  expect(table.tableData?.cells[0].map(c => c.col)).toEqual([1]);

  // Without complete, matching evidence the isolated label must stay a drawing.
  for (const edited of [
    box.replace("_s11", ""), box.replace("_s11", "_s1111"), box.replace("_s11", "_s10"),
    box.replace("_s11", "_s12"), box.replace("_s11", "_s1"), box.replace("_s11", "_s01"),
    box.replace("_grid_", "_grid_r9000x9007199254740992_"), box.replace("_c_0_1", "_c_0_2"),
    box.replace("width:5in", "width:4in"), box.replace("flow_tbl_3_row_4_part_1", "report"),
  ]) {
    const parsed = await new CanvasPipeline().convertDocxToHwpx(await savedBoxes(edited));
    expect(parsed.canvasDocument.pages[0].elements.some(e => e.tableData)).toBe(false);
    expect(parsed.canvasDocument.pages[0].elements.flatMap(e => e.textRuns?.map(r => r.text))).toContain("Edited");
  }
});

it.each(["alternating", "vertical", "tail"])("retains omitted columns over long and hidden rows (%s)", async mode => {
  const rows = Array.from({ length: mode === "tail" ? 3 : 60 }, (_, r) => {
    const row = mode === "alternating" ? sparseRow(r % 2, 2) : sparseRow(1, 1, r ? "continue" : "restart");
    const fixed = row.replace("<w:trPr>", '<w:trPr><w:trHeight w:val="164" w:hRule="exact"/>');
    return mode === "tail" && r < 2 ? fixed.replace('<w:gridAfter w:val="1"/>', "")
      .replace("</w:tr>", "<w:tc><w:p/></w:tc></w:tr>") : fixed;
  });
  const { source, target, word, section } = await tableRoundtrip(await sparseGrid(rows));
  expect(source.rowCount).toBe(rows.length);
  expect(target.colWidthsPt).toEqual([40, 70, 110]);
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
  expect(target.cells.map(row => row.map(c => c.col))).toEqual(source.cells.map(row => row.map(c => c.col)));
  expect(section).toContain('rowCnt="' + rows.length + '" colCnt="3"');
  expect(word.match(/_grid_(\w+)"/)?.[1].length).toBeLessThanOrEqual(190);
});

it.each([
  [11, 6], [24, 19], [25, 3], [36, 5], [36, 0], [40, 0],
])("preserves %i unequal Word tracks with up to %i omitted columns within the shape id limit", async (n, limit) => {
  const widths = Array.from({ length: n }, (_, i) => n <= 24 ? 280 + 6 * i : 160 + 3 * i);
  const grid = widths.map(w => '<w:gridCol w:w="' + w + '"/>').join("");
  const rows = Array.from({ length: 58 }, (_, i) => {
    const before = limit ? 1 + i % limit : 0, after = limit ? 1 + i % 3 : 0;
    return '<w:tr><w:trPr><w:gridBefore w:val="' + before + '"/><w:gridAfter w:val="' + after +
      '"/><w:trHeight w:hRule="exact" w:val="200"/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="' +
      (n - before - after) + '"/></w:tcPr><w:p><w:r><w:t>R' + i + '</w:t></w:r></w:p></w:tc></w:tr>';
  });
  const xml = "<w:document><w:body><w:tbl><w:tblGrid>" + grid + "</w:tblGrid>" + rows.join("") +
    "</w:tbl></w:body></w:document>";
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const { source, target, word, section } = await tableRoundtrip(input);
  expect(source.rowCount).toBe(58);
  expect(target.colWidthsPt).toEqual(widths.map(w => w / 20));
  const spans = (data: CanvasTableCell[][]) => data.map(row => row.map(c => [c.col, c.colSpan, c.widthPt]));
  expect(spans(target.cells)).toEqual(spans(source.cells));
  expect(word.match(/_grid_(\w+)"/)?.[1].length).toBeLessThanOrEqual(190);
  expect(section).toContain('rowCnt="58" colCnt="' + n + '"');
  expect(section).toContain(">R57<");
});

it("validates compact Word table widths and omissions before promoting a single rectangle", async () => {
  const widths = [4000, 36000, 11000].map(n => n.toString(36).padStart(3, "0")).join("");
  const parse = async (tracks: string, gaps: string) => {
    const box = savedGrid(0, "_hdr0_grid_p" + tracks + "_" + gaps).replace("_c_0_0", "_c_0_1")
      .replace("margin-left:30pt", "margin-left:95pt");
    const result = await new CanvasPipeline().convertDocxToHwpx(await savedBoxes(box));
    return result.canvasDocument.pages[0].elements.find(e => e.tableData);
  };
  const table = await parse(widths, "11");
  expect(table?.bounds).toMatchObject({ x: 55, width: 510 });
  expect(table?.tableData?.colWidthsPt).toEqual([40, 360, 110]);
  for (const gaps of ["01", "10", "1", "1111", "1z", "11_"]) expect(await parse(widths, gaps)).toBeUndefined();
  for (const tracks of [widths.slice(1), "000" + widths.slice(3), widths.slice(0, 3) + "100" + widths.slice(6)]) {
    expect(await parse(tracks, "11")).toBeUndefined();
  }
});

it.each(["q", "t"])("checks packed %s widths, sparse edge counts and moved anchors before restoring a table", async format => {
  const widths = format === "t" ? [40, 60, 50] : [40.02, 360.03, 50.01];
  const scale = format === "t" ? 20 : 100;
  const digits = format === "t" ? 2 : 3;
  const tracks = widths.map(w => Math.round(w * scale).toString(36).padStart(digits, "0")).join("");
  const parse = async (value: string) => {
    const box = savedGrid(0, "_hdr0_grid_" + format + value).replace("_c_0_0", "_c_0_1")
      .replace("margin-left:30pt", "margin-left:95pt").replace("width:5in", "width:" + widths[1] + "pt");
    const doc = await new CanvasPipeline().convertDocxToHwpx(await savedBoxes(box));
    return doc.canvasDocument.pages[0].elements.find(e => e.tableData);
  };
  const table = await parse(tracks + "_7"); // one omitted on each side
  expect(table?.bounds.x).toBeCloseTo(95 - widths[0]);
  expect(table?.tableData?.colWidthsPt).toEqual(widths);
  for (const bad of [tracks, tracks + "_6", tracks + "_z", tracks + "_77", tracks.slice(1) + "_7",
    tracks.slice(0, digits) + "0".repeat(digits) + tracks.slice(2 * digits) + "_7"]) {
    expect(await parse(bad)).toBeUndefined();
  }
});

it.each([
  { columns: 1, count: 57 }, { columns: 12, count: 58 }, { columns: 36, count: 57, singleMerge: true },
  { columns: 1, count: 57, distinct: 10, width: () => 7200 },
  { columns: 8, count: 49, distinct: 49 },
  { columns: 36, count: 57, distinct: 12, sparse: true, width: (i: number) => 150 + 3 * (i % 9) },
  { columns: 12, count: 45, distinct: 7, width: (i: number) => 1200 + 11 * i },
])("recovers hidden mixed-height rows across $columns columns and $count rows (case %$)",
  async ({ columns, count, distinct, singleMerge, sparse, width }) => {
    const widths = Array.from({ length: columns }, (_, i) => width ? width(i) : 150 + 3 * i);
    const grid = widths.map(w => '<w:gridCol w:w="' + w + '"/>').join("");
    const heights = Array.from({ length: count }, (_, i) => !distinct
      ? [161, 199, 221, 273, 161, 221][i % 6] : 161 + i % distinct);
    const rows = heights.map((height, r) => {
      const first = singleMerge ? !r : r % 3 === 0;
      const before = sparse ? 6 + Math.floor(r / 3) % 2 : Number(columns > 1);
      const after = sparse ? 7 : Number(columns > 1);
      const span = columns - before - after;
      return '<w:tr><w:trPr><w:gridBefore w:val="' + before + '"/><w:gridAfter w:val="' + after +
        '"/><w:trHeight w:hRule="exact" w:val="' + height + '"/></w:trPr><w:tc><w:tcPr>' +
        '<w:gridSpan w:val="' + span + '"/><w:vMerge w:val="' + (first ? "restart" : "continue") +
        '"/></w:tcPr><w:p><w:r><w:t>' + (first ? "R" : "") + '</w:t></w:r></w:p></w:tc></w:tr>';
    });
    const xml = "<w:document><w:body><w:tbl><w:tblGrid>" + grid + "</w:tblGrid>" + rows.join("") +
      "</w:tbl></w:body></w:document>";
    const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
    const { source, target, word, section } = await tableRoundtrip(input);
    expect(source.rowHeightsPt).toEqual(heights.map(h => h / 20));
    expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
    expect(target.colWidthsPt).toEqual(source.colWidthsPt);
    const spans = (rows: CanvasTableCell[][]) => rows.map(row => row.map(c => [c.col, c.colSpan, c.rowSpan]));
    expect(spans(target.cells)).toEqual(spans(source.cells));
    expect(section).toContain('rowCnt="' + count + '" colCnt="' + columns + '"');
    expect(word.match(/_grid_(\w+)"/)?.[1].length).toBeLessThanOrEqual(190);
  });

it("rejects invalid height indices, nonzero padding and stale height totals on saved Word cells", async () => {
  const values = [2500, 3000, 3500].map(h => h.toString(36).padStart(3, "0")).join("");
  const read = async (hint: string) => {
    const { source } = await tableRoundtrip(await savedBoxes(savedGrid(0, "_hdr0_grid_" + hint)));
    return source.rowHeightsPt;
  };
  const heights = "h3_" + values + "_";
  expect(await read(heights + "1c")).toEqual([25, 30, 35]);
  for (const bad of ["h1025_" + values + "_1c", "h2_" + values + "_1c", heights + "1", heights + "1d",
    heights + "1z", heights + "10", "h3_000" + values.slice(3) + "_1c"]) {
    expect(await read(bad)).toEqual([90]);
  }
});

it("checks width periods, height references, gap padding and stale totals on long table hints", async () => {
  const read = async (hint: string) => {
    const { source } = await tableRoundtrip(await savedBoxes(savedGrid(0, "_hdr0_grid_" + hint)));
    return source.rowHeightsPt;
  };
  const width = (7200).toString(36);
  const height = (600).toString(36);
  const prefix = "y0" + width;
  const rows = prefix + "_" + height + "_";
  expect(await read(rows + "000")).toEqual([30, 30, 30]);
  expect(await read(prefix + "__" + height.repeat(3))).toEqual([30, 30, 30]);
  for (const bad of [rows + "00", rows + "010", rows + "000_00_01", rows + "000_0011_00",
    rows + "000_00_0", prefix + "_0_000", prefix + "__000000", prefix + width + "_" + height + "_000",
    "y0000_" + height + "_000", "v0001_" + height + "_000"]) {
    expect(await read(bad)).toEqual([90]);
  }
});

it("distinguishes a deleted last row from padding when all sparse rows are visible", () => {
  const x = Array.from({ length: 37 }, (_, i) => 10 * i);
  const y = Array.from({ length: 59 }, (_, i) => 10 * i);
  const rows = y.slice(1).map((_, row) => [{ row, col: 6, colSpan: 23, widthPt: 230, heightPt: 10, textRuns: [] }]);
  const cells = rows.map(([{ row, col }]) => ({ row, col, bounds: { x: 85, y: y[row], width: 230, height: 10 } }));
  const read = (count: number, keep: number) => {
    const hint = tableGridSuffix(rows.slice(0, count), y.slice(0, count + 1), x).slice("_grid_".length);
    expect(hint.length).toBeGreaterThan(0);
    expect(hint.length).toBeLessThanOrEqual(190);
    return restoreTableGrid(hint, cells.slice(0, keep), y.slice(0, keep + 1), [85, 315], 6);
  };
  for (const n of [57, 58]) {
    expect(read(n, n)).toEqual({ rows: y.slice(0, n + 1), cols: x.map(v => v + 25) });
  }
  expect(read(58, 57)).toBeUndefined();
  expect(read(57, 58)).toBeUndefined();
});

it.each(["auto", "atLeast", "exact"])("keeps fractional border heights in long %s merged rows", async rule => {
  const columns = 8, count = 40;
  const grid = '<w:gridCol w:w="840"/>'.repeat(columns);
  const border = '<w:tblBorders><w:insideH w:val="single" w:sz="5"/></w:tblBorders>';
  const rows = Array.from({ length: count }, (_, i) => {
    const margin = '<w:tcMar><w:top w:type="dxa" w:w="' + (i * 7 % 9) +
      '"/><w:bottom w:type="dxa" w:w="' + (i * 2 % 5) + '"/></w:tcMar>';
    const cell = '<w:tc><w:tcPr><w:gridSpan w:val="3"/><w:vMerge w:val="' + (i % 2 ? "continue" : "restart") +
      '"/>' + margin + '</w:tcPr><w:p><w:r><w:t>' + (i % 2 ? "" : "R" + i) + '</w:t></w:r></w:p></w:tc>';
    return '<w:tr><w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/><w:trHeight w:hRule="' +
      rule + '" w:val="' + (204 + i * 7 % 11) + '"/></w:trPr>' + cell.repeat(2) + "</w:tr>";
  });
  const xml = "<w:document><w:body><w:tbl><w:tblPr>" + border + "</w:tblPr><w:tblGrid>" + grid +
    "</w:tblGrid>" + rows.join("") + "</w:tbl></w:body></w:document>";
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const { source, target, section, word } = await tableRoundtrip(input);
  expect(source.rowHeightsPt).toHaveLength(count);
  expect(source.rowHeightsPt?.some(h => Math.round(h * 100) % 5 !== 0)).toBe(true);
  expect(target.rowHeightsPt).toEqual(source.rowHeightsPt);
  expect(target.colWidthsPt).toEqual(source.colWidthsPt);
  const spans = (rows: CanvasTableCell[][]) => rows.map(row => row.map(c => [c.col, c.colSpan, c.rowSpan]));
  expect(spans(target.cells)).toEqual(spans(source.cells));
  expect(section).toContain('rowCnt="40" colCnt="8"');
  expect(word.match(/_grid_(\w+)"/)?.[1].length).toBeLessThanOrEqual(190);
});

it("checks fractional heights, indices and row count before trusting saved table boundaries", () => {
  const cells = [{ row: 0, col: 0, bounds: { x: 10, y: 20, width: 40, height: 36.02 } }];
  const read = (hint: string) => restoreTableGrid(hint, cells, [20, 56.02], [10, 50], 0)?.rows;
  const prefix = "dz0" + (800).toString(36) + "_";
  const one = (1201).toString(36).padStart(3, "0"), two = (1200).toString(36).padStart(3, "0");
  const indexed = prefix + one + two + "_010";
  expect(read(indexed)).toEqual([20, 32.01, 44.01, 56.02]);
  expect(read(prefix + "_" + one + two + one)).toEqual(read(indexed));
  for (const bad of [indexed.slice(0, -1), indexed + "0", prefix + one + "_010", prefix + one.slice(1) + "_000",
    prefix + one + two + "000_010", prefix + "_000", prefix + "1__00_0", "d" + indexed]) {
    expect(read(bad)).toBeUndefined();
  }
});

it("retains scaled tracks and repeated edge omissions across 66 irregular merged rows", () => {
  const n = 32, count = 66;
  const x = [0], y = [0];
  const sizes = Array.from({ length: n }, (_, i) => (i === 0 ? 2853 : 1085 + (i - 1) * 29 + i % 2));
  for (const w of sizes) x.push(Math.round(x.at(-1)! * 100 + w) / 100);
  for (let i = 0; i < count; i++) y.push(Math.round(y.at(-1)! * 100 + 820 + (i * 37) % 161) / 100);
  const rows = y.slice(1).map((_, row) => {
    if (row % 2) return [];
    const col = 1 + (row / 2) % 2, end = n - 1 - Math.floor(row / 4) % 2;
    return [{ row, col, colSpan: end - col, rowSpan: 2, widthPt: x[end] - x[col],
      heightPt: y[row + 2] - y[row], textRuns: [] }];
  });
  const cells = rows.flat().map(({ row, col, widthPt, heightPt }) =>
    ({ row, col, bounds: { x: x[col], y: y[row], width: widthPt, height: heightPt } }));
  const read = (hint: string) => restoreTableGrid(hint, cells, y.filter((_, i) => i % 2 === 0),
    [x[1], x[2], x[n - 1]], 1);
  const hint = tableGridSuffix(rows, y, x).slice("_grid_".length);
  expect(hint.length).toBeGreaterThan(0);
  expect(hint.length).toBeLessThanOrEqual(190);
  expect(read(hint)).toEqual({ rows: y, cols: x });
  for (const bad of [hint.slice(0, -1), hint + "0", hint.slice(0, 5) + hint.slice(6), hint.replace(/_[^_]+$/, "_01z")]) {
    expect(read(bad)).toBeUndefined();
  }
});
