import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const paragraph = (text: string, height = 20) =>
  `<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="${height * 20}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const labels = (n: number, prefix = "A") => Array.from({ length: n }, (_, i) => prefix + (i + 1));
const lines = (n: number, prefix?: string) => labels(n, prefix).map(s => paragraph(s)).join("");
const row = (a: string, b: string, props = "") =>
  `<w:tr><w:trPr>${props}</w:trPr><w:tc>${a}</w:tc><w:tc>${b}</w:tc></w:tr>`;

// The printable area is 430pt high, enough for 21 complete 20pt paragraphs.
async function convert(rows: string, props = "", before = "") {
  const pkg = new JSZip().file("word/document.xml",
    `<w:document><w:body>${before}<w:tbl><w:tblPr>${props}</w:tblPr>` +
    '<w:tblGrid><w:gridCol w:w="3600"/><w:gridCol w:w="3600"/></w:tblGrid>' + rows +
    '</w:tbl>' + paragraph("End") + '<w:sectPr><w:pgSz w:w="8400" w:h="9800"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>');
  return new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
}

async function bothPaths(rows: string, props = "") {
  const direct = await convert(rows, props);
  expect(direct.canvasDocument.diagnostics.warnings.filter(s => s.includes("indivisible"))).toEqual([]);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  return [direct, await new CanvasPipeline().convertDocxToHwpx(docx)];
}

function textBox(kind: string, label: string) {
  const content = '<w:txbxContent>' + paragraph(label, 12) + '</w:txbxContent>';
  if (kind === "vml") {
    return '<w:pict><v:rect id="box" style="position:absolute;margin-left:48pt;margin-top:90pt;' +
      'width:96pt;height:24pt;mso-position-horizontal-relative:page;mso-position-vertical-relative:page">' +
      '<v:textbox inset="0,0,0,0">' + content + '</v:textbox></v:rect></w:pict>';
  }
  return '<w:drawing><wp:anchor relativeHeight="15"><wp:positionH relativeFrom="page"><wp:posOffset>609600</wp:posOffset>' +
    '</wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1143000</wp:posOffset></wp:positionV>' +
    '<wp:extent cx="1219200" cy="304800"/><a:graphic><a:graphicData><wps:wsp><wps:spPr>' +
    '<a:prstGeom prst="rect"/></wps:spPr><wps:txbx>' + content +
    '</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
}

it.each(["vml", "drawing"])("keeps a floating %s label independent of its table cell", async kind => {
  const anchor = textBox(kind, "Label");
  const xml = paragraph("Before</w:t>" + anchor + "<w:t>After");
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(xml, paragraph("Other")))) {
    const elements = canvasDocument.pages[0].elements;
    const grid = elements.find(e => e.tableData)!;
    expect(grid.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toBe("BeforeAfter");
    expect(grid.tableData!.rowHeightsPt).toEqual([20]);
    const labels = elements.filter(e => e.textRuns?.[0].text === "Label");
    expect(labels.map(e => e.bounds)).toEqual([{ x: 48, y: 90, width: 96, height: 24 }]);
    expect(labels[0].zIndex).toBeGreaterThan(grid.zIndex);
    expect(elements.find(e => e.textRuns?.[0].text === "End")!.bounds.y).toBe(50);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    const section = await out.file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:t>Label<\/hp:t>/g)).toHaveLength(1);
    expect(section.match(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/)![0]).not.toContain("Label");
  }
});

it.each(["vml", "drawing"])("places a %s box only on the page with its anchor line", async kind => {
  const values = labels(29);
  values[22] += "</w:t>" + textBox(kind, "Later") + "<w:t>";
  const cell = paragraph(values.join("</w:t><w:br/><w:t>"));
  for (const { canvasDocument } of await bothPaths(row(cell, paragraph("B")))) {
    const items = canvasDocument.pages.map(page => page.elements.filter(e => e.textRuns?.[0].text === "Later"));
    expect(items.map(list => list.length)).toEqual([0, 1]);
    const table = canvasDocument.pages[1].elements.find(e => e.tableData)!;
    expect(table.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toContain("A23");
  }
});

it("repeats anchored header boxes but never replays a consumed body cell", async () => {
  const first = paragraph("Title</w:t>" + textBox("vml", "Repeated") + "<w:t>");
  const later = paragraph("Last</w:t>" + textBox("drawing", "Once") + "<w:t>");
  const rows = row(first, paragraph("H"), "<w:tblHeader/>") + row(lines(24) + later, paragraph("B"));
  for (const { canvasDocument } of await bothPaths(rows)) {
    const boxes = canvasDocument.pages.map(page => page.elements.filter(e =>
      ["Repeated", "Once"].includes(e.textRuns?.[0].text ?? "")));
    expect(boxes.map(list => list.map(e => e.textRuns![0].text))).toEqual([["Repeated"], ["Repeated", "Once"]]);
    expect(new Set(boxes.flat().map(e => e.id)).size).toBe(3);
  }
});

it("uses the table layer between back and front text boxes without leaking hidden text", async () => {
  const back = textBox("drawing", "Behind").replace("<wp:anchor ", '<wp:anchor behindDoc="1" ');
  const hidden = textBox("vml", "Private").replace("position:absolute", "position:absolute;visibility:hidden");
  const omitted = textBox("drawing", "Hidden").replace("<a:graphic>", '<wp:docPr id="2" name="X" hidden="1"/><a:graphic>');
  const first = textBox("vml", "Front").replace('id="box"', 'id="s_0_2" alt="title_c_0_0" o:spid="1"');
  const other = textBox("drawing", "Top").replaceAll('relativeFrom="page"', "relativeFrom = 'page'");
  const shapes = [other, back, hidden, omitted, first].join("");
  const cell = paragraph("A</w:t>" + shapes + "<w:t>B");
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(cell, paragraph("C")))) {
    const items = canvasDocument.pages[0].elements;
    const grid = items.find(e => e.tableData)!;
    expect(grid.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toBe("AB");
    expect(items.map(e => e.tableData ? "Table" : e.textRuns?.[0].text)).toEqual(["Behind", "Table", "Front", "Top", "End"]);
    expect(new Set(items.map(e => e.id)).size).toBe(items.length);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    expect(await out.file("Contents/section0.xml")!.async("string")).not.toMatch(/Private|Hidden/);
  }
});

function inlineBox(label: string) {
  return textBox("drawing", label).replace(/<wp:anchor[\s\S]*?<wp:extent/, "<wp:inline><wp:extent")
    .replace("</wp:anchor>", "</wp:inline>");
}

it("reserves space inside cells and keeps inline box contents separately editable", async () => {
  const centered = paragraph("</w:t>" + inlineBox("First") + "<w:t>", 40)
    .replace("<w:pPr>", '<w:pPr><w:jc w:val="center"/>');
  const second = paragraph("A</w:t>" + inlineBox("Second") + "<w:t>B", 40);
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(centered, second))) {
    const elements = canvasDocument.pages[0].elements;
    const grid = elements.find(e => e.tableData)!;
    const [a, b] = grid.tableData!.cells[0];
    const pictures = [a, b].flatMap(cell => cell.textRuns.flatMap(r => r.inlinePicture ?? []));
    expect(pictures).toHaveLength(2);
    expect(new Set(pictures.map(p => p.imageRef)).size).toBe(1);
    expect(b.textRuns.map(r => r.text).join("")).toBe("AB");
    const first = elements.find(e => e.textRuns?.[0].text === "First")!;
    expect(first.bounds).toEqual({ x: 72, y: 38, width: 96, height: 24 });
    expect(first.zIndex).toBeGreaterThan(grid.zIndex);
    expect(elements.find(e => e.textRuns?.[0].text === "Second")!.bounds.x).toBeGreaterThan(210);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    const section = await out.file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:t>(First|Second)<\/hp:t>/g)).toHaveLength(2);
    expect(section.match(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/)![0]).not.toMatch(/First|Second/);
  }
});

it("keeps a cell's inline box with its own line through a row cut", async () => {
  const values = labels(29);
  values[22] = "</w:t>" + inlineBox("Later") + "<w:t>";
  const cell = paragraph(values.join("</w:t><w:br/><w:t>"));
  for (const { canvasDocument } of await bothPaths(row(cell, paragraph("B")))) {
    const labels = canvasDocument.pages.map(p => p.elements.filter(e => e.textRuns?.[0].text === "Later"));
    expect(labels.map(list => list.length)).toEqual([0, 1]);
    // Left page margin plus Word's default cell inset of 5.4 pt.
    expect(labels[1][0].bounds).toMatchObject({ x: 35.4, y: 50 });
  }
});

it("resolves page fields inside each repeated inline text box on its own sheet", async () => {
  const field = '<w:fldSimple w:instr="PAGE"><w:r><w:t>0</w:t></w:r></w:fldSimple>';
  const number = inlineBox("Page").replace("<w:r><w:t>Page</w:t></w:r>", field);
  const first = paragraph("</w:t>" + number + "<w:t>", 30);
  const rows = row(first, paragraph("Header"), "<w:tblHeader/>") + row(lines(24), paragraph("B"));
  for (const { canvasDocument } of await bothPaths(rows)) {
    const values = canvasDocument.pages.map(page => page.elements
      .filter(e => !e.tableData && e.textRuns?.[0]?.text !== "End")
      .map(e => e.textRuns?.map(r => r.text).join("")));
    expect(values).toEqual([["1"], ["2"]]);
  }
});

it("keeps in-front anchors above the inline layer even when relativeHeight is zero", async () => {
  const front = textBox("drawing", "Front").replace('relativeHeight="15"', 'relativeHeight="0" behindDoc="0"');
  const cell = paragraph("</w:t>" + front + inlineBox("Inline") + "<w:t>", 30);
  for (const { canvasDocument } of await bothPaths(row(cell, paragraph("B")))) {
    const elements = canvasDocument.pages[0].elements;
    expect(elements.map(e => e.tableData ? "Table" : e.textRuns?.[0].text)).toEqual(["Table", "Inline", "Front", "End"]);
  }
});

it.each([true, false])("keeps inner drawings from closing the outer cell box early (hidden %s)", async hidden => {
  const icon = '<w:drawing><wp:inline><wp:extent cx="12700" cy="12700"/>' +
    '<a:graphic><a:graphicData><pic:pic/></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const nested = inlineBox("Inner").replace("<w:t>Inner", icon + "</w:r><w:r><w:t>Inner")
    .replace("<a:graphic>", '<wp:docPr hidden="' + (hidden ? 1 : 0) + '"/><a:graphic>');
  const cell = paragraph("L</w:t>" + nested + "<w:t>R", 30);
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(cell, paragraph("B")))) {
    const { elements } = canvasDocument.pages[0];
    const runs = elements.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.map(r => r.text).join("")).toBe("LR");
    expect(runs.some(r => r.inlinePicture)).toBe(!hidden);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await out.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/Inner/g) ?? []).toHaveLength(hidden ? 0 : 1);
  }
});

it("ignores hidden inline shapes and leaves no empty space for them", async () => {
  const hidden = inlineBox("Private").replace("<a:graphic>", '<wp:docPr hidden="1"/><a:graphic>');
  const { canvasDocument } = await convert(row(paragraph("L</w:t>" + hidden + "<w:t>R"), paragraph("B")));
  const { elements } = canvasDocument.pages[0];
  const runs = elements.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
  expect(runs.some(r => r.inlinePicture)).toBe(false);
  expect(runs.map(r => r.text).join("")).toBe("LR");
  expect(elements.some(e => e.textRuns?.[0].text === "Private")).toBe(false);
});

function inlineVml(label: string) {
  return textBox("vml", label).replace(/style="[^"]+"/, 'style="width:48pt;height:24pt"');
}

it("places multiple inline VML labels in run order without exposing a hidden shape", async () => {
  const hidden = inlineVml("Private").replace("width:48pt", "display:none;width:48pt");
  const pict = [inlineVml("First"), hidden, inlineVml("Last")].join("").replaceAll("</w:pict><w:pict>", "");
  const cell = paragraph("</w:t>" + pict + "<w:t>Tail", 40);
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(cell, paragraph("Other")))) {
    const elements = canvasDocument.pages[0].elements;
    const runs = elements.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.map(r => r.text).join("")).toBe("Tail");
    expect(runs.filter(r => r.inlinePicture)).toHaveLength(2);
    const boxes = elements.filter(e => !e.tableData && e.textRuns?.[0].text !== "End");
    expect(boxes.map(e => [e.textRuns?.[0].text, e.bounds.x, e.bounds.y])).toEqual([
      ["First", 35.4, 38], ["Last", 83.4, 38],
    ]);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    expect(await out.file("Contents/section0.xml")!.async("string")).not.toContain("Private");
  }
});

it("splits a VML picture containing a page anchor and an inline box", async () => {
  const pict = (inlineVml("Inline") + textBox("vml", "Fixed")).replace("</w:pict><w:pict>", "");
  for (const { canvasDocument } of await bothPaths(row(paragraph("</w:t>" + pict + "<w:t>", 40), paragraph("B")))) {
    const { elements } = canvasDocument.pages[0];
    const runs = elements.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.filter(r => r.inlinePicture)).toHaveLength(1);
    expect(elements.find(e => e.textRuns?.[0].text === "Fixed")?.bounds).toMatchObject({ x: 48, y: 90 });
    expect(elements.find(e => e.textRuns?.[0].text === "Inline")?.bounds).toMatchObject({ x: 35.4, y: 38 });
  }
});

it.each(["vml", "drawing"])("keeps %s margin anchors with their own axes across repeated rows", async kind => {
  const x = textBox(kind, "X")
    .replace("horizontal-relative:page", "horizontal-relative:margin")
    .replace('positionH relativeFrom="page"', "positionH relativeFrom = 'margin'")
    .replace("margin-left:48pt", "left:3pt;margin-left:-8pt")
    .replace(">609600<", ">-63500<");
  const y = textBox(kind, "Y")
    .replace("vertical-relative:page", "vertical-relative:margin")
    .replace('positionV relativeFrom="page"', 'positionV relativeFrom="margin"');
  const title = paragraph("Left</w:t>" + x + y + "<w:t>Right");
  const rows = row(title, paragraph("B"), "<w:tblHeader/>") + row(lines(25), paragraph("C"));
  for (const { canvasDocument } of await bothPaths(rows)) {
    expect(canvasDocument.pages).toHaveLength(2);
    for (const page of canvasDocument.pages) {
      const cell = page.elements.find(e => e.tableData)!.tableData!.cells[0][0];
      expect(cell.textRuns.map(r => r.text).join("")).toBe("LeftRight");
      expect(page.elements.filter(e => e.textRuns?.[0].text === "X").map(e => e.bounds))
        .toEqual([{ x: 25, y: 90, width: 96, height: 24 }]);
      expect(page.elements.filter(e => e.textRuns?.[0].text === "Y").map(e => e.bounds))
        .toEqual([{ x: 48, y: 120, width: 96, height: 24 }]);
    }
  }
});

it.each(["vml", "drawing"])("aligns %s cell boxes within the margin rectangle", async kind => {
  const centered = textBox(kind, "Centered")
    .replaceAll('relativeFrom="page"', 'relativeFrom="margin"')
    .replace("<wp:posOffset>609600</wp:posOffset>", "<wp:align>center</wp:align>")
    .replace("<wp:posOffset>1143000</wp:posOffset>", "<wp:align>bottom</wp:align>")
    .replaceAll("-relative:page", "-relative:margin")
    .replace("position:absolute", "position:absolute;mso-position-horizontal:center;mso-position-vertical:bottom");
  for (const { canvasDocument } of await bothPaths(row(paragraph("</w:t>" + centered + "<w:t>"), paragraph("B")))) {
    const box = canvasDocument.pages[0].elements.find(e => e.textRuns?.[0].text === "Centered");
    expect(box?.bounds).toEqual({ x: 162, y: 436, width: 96, height: 24 });
  }
});

it("does not expose a hidden margin anchor in cell text or as a new layer", async () => {
  const box = textBox("drawing", "Private").replace("<wp:anchor ", '<wp:anchor hidden="1" ')
    .replaceAll('relativeFrom="page"', 'relativeFrom="margin"');
  const cell = paragraph("L</w:t>" + box + "<w:t>R");
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(row(cell, paragraph("B")))) {
    const { elements } = canvasDocument.pages[0];
    expect(elements.find(e => e.tableData)!.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toBe("LR");
    expect(elements.some(e => e.textRuns?.[0].text === "Private")).toBe(false);
    const out = await JSZip.loadAsync(hwpxBuffer!);
    expect(await out.file("Contents/section0.xml")!.async("string")).not.toContain("Private");
  }
});

it("continues the columns of an oversized row independently and places subsequent rows after the final part", async () => {
  const rows = row(lines(46), lines(24, "B")) + row(paragraph("Last"), paragraph("Cell"));
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(rows)) {
    const tables = canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData));
    expect(tables.map(t => t.tableData!.rowHeightsPt)).toEqual([[420], [420], [80, 20]]);
    expect(new Set(tables.map(t => t.id)).size).toBe(3);
    const cells = tables.map(t => t.tableData!.cells[0]);
    for (const [col, names] of [labels(46), labels(24, "B")].entries()) {
      expect(cells.flatMap(r => r[col].textRuns.map(s => s.text.trim()))).toEqual(names);
    }
    expect(canvasDocument.pages.at(-1)!.elements.find(e => e.type === "text")!.bounds.y).toBe(130);
    const xml = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:tbl\b/g)).toHaveLength(3);
    expect(xml.match(/A\d+(?=<\/hp:t>)/g)).toEqual(labels(46));
    expect(xml.match(/B\d+(?=<\/hp:t>)/g)).toEqual(labels(24, "B"));
  }
});

it("budgets for the shared cell padding and repeated heading on every page", async () => {
  const props = '<w:tblCellMar><w:top w:w="120" w:type="dxa"/><w:bottom w:w="120" w:type="dxa"/></w:tblCellMar>';
  const rows = row(paragraph("Name"), paragraph("Value"), "<w:tblHeader/>") +
    row(lines(22), paragraph("Once"), '<w:trHeight w:val="1000" w:hRule="atLeast"/>');
  for (const { canvasDocument } of await bothPaths(rows, props)) {
    const tables = canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowHeightsPt)).toEqual([[32, 392], [32, 72]]);
    expect(tables.map(t => t.cells[0][0].textRuns[0].text)).toEqual(["Name", "Name"]);
    expect(tables.map(t => t.cells[1][1].textRuns.map(r => r.text).join(""))).toEqual(["Once", ""]);
  }
});

it("moves a row that fits an empty page intact", async () => {
  const { canvasDocument } = await convert(row(lines(20), paragraph("Once")), "", paragraph("Before", 60));
  expect(canvasDocument.pages.map(p => p.elements.map(e => e.type))).toEqual([["text"], ["table", "text"]]);
  expect(canvasDocument.pages[1].elements[0].bounds.height).toBe(400);
});

it.each(["<w:cantSplit/>", '<w:trHeight w:val="10400" w:hRule="exact"/>', '<w:trHeight w:val="12000" w:hRule="atLeast"/>'])(
  "preserves an indivisible row with %s", async props => {
    const { canvasDocument } = await convert(row(lines(26), paragraph("Once"), props));
    expect(canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData))).toHaveLength(1);
    expect(canvasDocument.diagnostics.warnings.some(s => s.includes("indivisible"))).toBe(true);
  }
);

it("keeps a row that fits without the repeated header intact", async () => {
  const rows = row(paragraph("Name"), paragraph("Value"), "<w:tblHeader/>") + row(lines(21), paragraph("Once"));
  const { canvasDocument } = await convert(rows);
  expect(canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData).map(e => e.bounds.height))).toEqual([20, 420]);
});

it("reserves the outer horizontal rules and keeps an empty paragraph at the cut", async () => {
  const borders = '<w:tblBorders><w:top w:val="double" w:sz="16"/><w:bottom w:val="double" w:sz="16"/></w:tblBorders>';
  const rows = row(lines(20) + paragraph("") + paragraph("Final"), paragraph("Once"));
  for (const { canvasDocument } of await bothPaths(rows, borders)) {
    const tables = canvasDocument.pages.map(p => p.elements[0]);
    expect(tables.map(t => [t.bounds.y, t.bounds.height])).toEqual([[33, 406], [33, 46]]);
    expect(tables[1].tableData!.cells[0][0].paragraphs?.map(p => p.map(run => run.text).join(""))).toEqual(["", "Final"]);
  }
});

it("does not split around a paragraph that cannot fit even on its own", async () => {
  const { canvasDocument } = await convert(row(paragraph("First") + paragraph("Too tall", 450), paragraph("Once")));
  expect(canvasDocument.pages[0].elements[0].bounds.height).toBe(470);
  expect(canvasDocument.diagnostics.warnings.some(s => s.includes("indivisible"))).toBe(true);
});

function aligned(content: string, align: "top" | "center" | "bottom") {
  return '<w:tcPr><w:vAlign w:val="' + align + '"/></w:tcPr>' + content;
}

it.each(["center", "bottom"] as const)("keeps a short %s label on the first fragment of a tall row", async align => {
  const rows = row(lines(46), aligned(paragraph("Label"), align)) + row(paragraph("Last"), paragraph("Cell"));
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(rows)) {
    const tables = canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowHeightsPt)).toEqual([[420], [420], [80, 20]]);
    const labels = tables.map(t => t.cells[0][1]);
    expect(labels[0].verticalAlign).toBe(align);
    expect(labels.map(c => c.textRuns.map(r => r.text).join(""))).toEqual(["Label", "", ""]);
    const xml = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const labelCell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!.find(c => c.includes("Label"));
    expect(labelCell).toContain('vertAlign="' + align.toUpperCase() + '"');
    expect(xml.match(/Label/g)).toHaveLength(1);
  }
});

it.each(["center", "bottom"] as const)("starts a %s cell at the top when its own text continues", async align => {
  const tokens = labels(26, "B");
  const content = paragraph(tokens.join("</w:t><w:br/><w:t>"));
  const rows = row(aligned(lines(38), align), aligned(content, align));
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(rows)) {
    const tables = canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.rowHeightsPt)).toEqual([[420], [340]]);
    expect(tables.map(t => t.cells[0].map(c => c.verticalAlign))).toEqual([[align, align], ["top", "top"]]);
    expect(tables.map(t => t.cells[0][1].textRuns.map(r => r.text).join(""))).toEqual(
      [tokens.slice(0, 21).join("\n"), tokens.slice(21).join("\n")]);
    const xml = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/B\d+(?=<\/hp:t>)/g)).toEqual(tokens);
  }
});

it("keeps an explicit no-split row intact even beside a centered label", async () => {
  const { canvasDocument } = await convert(row(lines(26), aligned(paragraph("Label"), "center"), "<w:cantSplit/>"));
  expect(canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData).map(e => e.bounds.height))).toEqual([520]);
  expect(canvasDocument.diagnostics.warnings.some(s => s.includes("indivisible"))).toBe(true);
});

it.each(["top", "center", "bottom"])("keeps a completed column editable on the next sheet (%s)", async align => {
  const rows = row(lines(26), '<w:tcPr><w:vAlign w:val="' + align + '"/></w:tcPr>' + paragraph("Once"));
  const props = '<w:tblCellMar><w:top w:w="120" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/></w:tblCellMar>';
  const direct = await convert(rows, props);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  const last = (output: typeof direct) => output.canvasDocument.pages[1].elements[0].tableData!.cells[0][1];
  const blank = last(direct);
  expect(blank.textRuns).toEqual([]);
  expect(last(via).innerPaddingPt).toEqual(blank.innerPaddingPt);
  expect(last(via).verticalAlign).toBe(blank.verticalAlign);
  expect(last(via).textRuns).toEqual([]);
  const boxes = xml.match(/<v:rect\b[\s\S]*?<\/v:rect>/g)!.filter(box => box.includes('alt="flow_tbl_'));
  expect(boxes).toHaveLength(4);
  expect(boxes[3]).toContain("mso-fit-shape-to-text:f");
  expect(boxes[3]).toContain("<w:txbxContent>");
  expect(boxes[3]).not.toMatch(/<w:t\b|<w:br\b/);
  expect(xml.match(/Once/g)).toHaveLength(1);
  for (const output of [direct, via]) {
    const section = await (await JSZip.loadAsync(output.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const tail = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)!.at(-1)!;
    expect(tail).toContain('vertAlign="' + blank.verticalAlign!.toUpperCase() + '"');
    expect(tail).toMatch(/<hp:cellMargin [^>]*top="600" bottom="400"/);
  }
});

it.each([420, 430])("keeps a heading above the first slice when a later %ipt paragraph needs its own sheet", async height => {
  const rows = row(paragraph("Name"), paragraph("Value"), "<w:tblHeader/>") +
    row(lines(46), paragraph("First") + paragraph("Second", height));
  for (const { canvasDocument, hwpxBuffer } of await bothPaths(rows)) {
    const frames = canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData));
    expect(frames.map(e => e.bounds.height)).toEqual([420, height, 120]);
    const tables = frames.map(e => e.tableData!);
    expect(tables.map(t => t.headerRowCount)).toEqual([1, 0, 1]);
    expect(tables.map(t => t.cells.at(-1)![1].textRuns.map(r => r.text).join(""))).toEqual(["First", "Second", ""]);
    const xml = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/A\d+(?=<\/hp:t>)/g)).toEqual(labels(46));
    expect(xml.match(/(?:Name|First|Second)(?=<\/hp:t>)/g)).toEqual(["Name", "First", "Second", "Name"]);
  }
});

it("keeps an oversized paragraph that cannot fit even without the heading indivisible", async () => {
  const rows = row(paragraph("Name"), paragraph("Value"), "<w:tblHeader/>") +
    row(lines(46), paragraph("First") + paragraph("Too tall", 430.05));
  const { canvasDocument } = await convert(rows);
  const frames = canvasDocument.pages.flatMap(p => p.elements.filter(e => e.tableData));
  expect(frames.map(e => e.bounds.height)).toEqual([20, 920]);
  expect(canvasDocument.diagnostics.warnings.some(s => s.includes("indivisible"))).toBe(true);
});

// A missing grid track must be resolved before cells wrap and rows paginate.
async function measuredGrid(widths: number[], body: string, props = "", layout = "fixed") {
  const columns = widths.map(w => w ? '<w:gridCol w:w="' + w + '"/>' : '<w:gridCol/>').join("");
  const grid = columns ? "<w:tblGrid>" + columns + "</w:tblGrid>" : "";
  const xml = '<w:document><w:body><w:tbl><w:tblPr>' + props + '<w:tblLayout w:type="' + layout +
    '"/></w:tblPr>' + grid + body + '</w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="3840"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>';
  const input = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  return new CanvasPipeline().convertDocxToHwpx(input);
}

function sizedCell(twips: number, text = "A", span = 1) {
  const width = twips ? '<w:tcW w:type="dxa" w:w="' + twips + '"/>' : "";
  const merge = span > 1 ? '<w:gridSpan w:val="' + span + '"/>' : "";
  return '<w:tc><w:tcPr>' + width + merge + '</w:tcPr><w:p><w:pPr><w:widowControl w:val="0"/>' +
    '<w:spacing w:before="0" w:after="0" w:lineRule="exact" w:line="240"/></w:pPr>' +
    '<w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>' + text + "</w:t></w:r></w:p></w:tc>";
}

it.each([[], [1000], [1000, 0, 3000]].map(widths => ({ widths })))(
  "uses fixed Word cell widths before wrapping Korean text and repeating headers (case %#)", async ({ widths }) => {
    const makeRow = (i: number) => "<w:tr><w:trPr><w:cantSplit/>" + (i ? "" : "<w:tblHeader/>") + "</w:trPr>" +
      sizedCell(1000, "R" + i) + sizedCell(1400, i ? "가나다라마바사 아자차카타파하 가나다라 라인 테스트 텍스트" : "H") +
      sizedCell(3000, "C" + i) + "</w:tr>";
    const result = await measuredGrid(widths, Array.from({ length: 9 }, (_, i) => makeRow(i)).join(""));
    const docx = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    for (const route of [result, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
      expect(route.canvasDocument.pages).toHaveLength(4);
      for (const [i, page] of route.canvasDocument.pages.entries()) {
        const table = page.elements.find(e => e.tableData)!.tableData!;
        expect(table.colWidthsPt).toEqual([50, 70, 150]);
        expect(table.rowHeightsPt).toEqual([12, 48, 48]);
        expect(table.cells.map(row => row[0].textRuns[0].text)).toEqual(["R0", "R" + (2 * i + 1), "R" + (2 * i + 2)]);
      }
      const hwpx = await JSZip.loadAsync(route.hwpxBuffer!);
      const xml = await hwpx.file("Contents/section0.xml")!.async("string");
      expect(xml.match(/<hp:cellSz width="7000" height="4800"/g)).toHaveLength(8);
    }
  });

it("solves connected fixed widths across overlapping spans in either row order", async () => {
  const left = "<w:tr>" + sizedCell(2400, "AB", 2) + sizedCell(0) + "</w:tr>";
  const right = "<w:tr>" + sizedCell(0) + sizedCell(4400, "BC", 2) + "</w:tr>";
  for (const rows of [left + right, right + left]) {
    const doc = await measuredGrid([1000], rows);
    expect(doc.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([50, 70, 150]);
  }
});

it("resolves fixed widths across omitted columns and the table total", async () => {
  const body = "<w:tr>" + sizedCell(0).repeat(3) + "</w:tr>";
  const props = '<w:gridBefore w:val="1"/><w:gridAfter w:val="1"/>' +
    '<w:wBefore w:type="dxa" w:w="1000"/><w:wAfter w:type="dxa" w:w="3000"/>';
  const omitted = "<w:tr><w:trPr>" + props + "</w:trPr>" + sizedCell(0) + "</w:tr>";
  const total = '<w:tblW w:type="dxa" w:w="5400"/>';
  for (const doc of [await measuredGrid([0, 1400, 0], body + omitted), await measuredGrid([1000, 0, 3000], body, total)]) {
    expect(doc.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([50, 70, 150]);
  }
});

it("leaves conflicting, non-absolute, historical and auto-layout widths out of fixed grid recovery", async () => {
  const body = "<w:tr>" + sizedCell(0) + sizedCell(1400) + sizedCell(0) + "</w:tr>";
  const grid = [1000, 0, 3000];
  for (const doc of [
    await measuredGrid(grid, body + body.replace("1400", "1410")),
    await measuredGrid(grid, body, '<w:tblW w:type="dxa" w:w="5500"/>'),
    await measuredGrid(grid, body.replace("dxa", "pct")),
    await measuredGrid(grid, body.replace("1400", "1e3")),
    await measuredGrid(grid, body.replace(/<w:tcW[^>]*>/, "<w:tcPrChange><w:tcPr>$&</w:tcPr></w:tcPrChange>")),
    await measuredGrid(grid, body, "", "autofit"),
  ]) {
    expect(doc.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([50, 100, 150]);
  }
});

function horizontalCell(width: number, merge: string, text = "", props = "") {
  const marker = merge ? '<w:hMerge w:val="' + merge + '"/>' : "<w:hMerge/>";
  return sizedCell(width, text).replace("</w:tcPr>", marker + props + "</w:tcPr>");
}

it.each([true, false])("wraps a legacy horizontal merge as one cell before paginating (grid %s)", async explicit => {
  const widths = [900, 1120, 2070, 1320];
  const body = Array.from({ length: 9 }, (_, i) => {
    const text = i ? "한글 표 가로로 묶인 셀의 줄바꿈 검사와 폭 기준 값" : "H";
    return "<w:tr><w:trPr><w:cantSplit/>" + (i ? "" : "<w:tblHeader/>") + "</w:trPr>" +
      sizedCell(900, "R" + i) + horizontalCell(1120, "restart", text) + horizontalCell(2070, i % 2 ? "" : "continue") +
      sizedCell(1320, "C" + i) + "</w:tr>";
  }).join("");
  const result = await measuredGrid(explicit ? widths : [], body);
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  for (const route of [result, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
    expect(route.canvasDocument.pages).toHaveLength(2);
    const second = route.canvasDocument.pages[1].elements.find(e => e.tableData)!.tableData!;
    expect(second.cells.map(row => row[0].textRuns[0].text)).toEqual(["R0", "R6", "R7", "R8"]);
    expect(second.rowHeightsPt).toEqual([12, 24, 24, 24]);
    expect(second.cells[1].map(c => [c.col, c.colSpan ?? 1, c.widthPt])).toEqual([[0, 1, 45], [1, 2, 159.5], [3, 1, 66]]);
    const hwpx = await JSZip.loadAsync(route.hwpxBuffer!);
    const xml = await hwpx.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:cellSpan colSpan="2" rowSpan="1"/g)).toHaveLength(10);
  }
});

it("joins horizontal and vertical continuations while keeping the outside rules and omitted column", async () => {
  const start = '<w:tcBorders><w:left w:val="dashed" w:color="965214" w:sz="8"/></w:tcBorders>';
  const end = '<w:tcBorders><w:right w:val="dotted" w:color="2389AD" w:sz="10"/></w:tcBorders>';
  const rows = [0, 1].map(i => {
    const v = i ? "<w:vMerge/>" : '<w:vMerge w:val="restart"/>';
    return '<w:tr><w:trPr><w:gridBefore w:val="1"/><w:trHeight w:hRule="exact" w:val="600"/></w:trPr>' +
      horizontalCell(1000, "restart", i ? "" : "Group", v + start) + horizontalCell(1500, "", "", v) +
      horizontalCell(2000, "continue", "", v + end) + "</w:tr>";
  });
  const direct = await measuredGrid([750, 1000, 1500, 2000], rows.join(""));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  for (const result of [direct, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
    const table = result.canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.cells.flat()).toHaveLength(1);
    const cell = table.cells[0][0];
    expect(cell).toMatchObject({ col: 1, colSpan: 3, rowSpan: 2, widthPt: 225 });
    expect(cell.borders?.left).toMatchObject({ style: "DASH", color: "#965214" });
    expect(cell.borders?.right).toMatchObject({ style: "DOT", color: "#2389AD" });
  }
});

it("keeps an entire legacy merge chain separate if a continuation is unsafe to discard", async () => {
  const first = horizontalCell(1000, "restart", "Anchor");
  const blank = horizontalCell(1200, "");
  for (const last of [
    horizontalCell(1400, "continue", "Keep"),
    horizontalCell(1400, "continue", " "),
    blank.replace("<w:t></w:t>", "<w:tab/>"),
    blank.replace("<w:t></w:t>", "<w:drawing/>"),
    blank.replace("<w:t></w:t>", '<w:fldChar w:fldCharType="begin"/><w:instrText> PAGE </w:instrText>' +
      '<w:fldChar w:fldCharType="separate"/><w:fldChar w:fldCharType="end"/>'),
    blank.replace("<w:hMerge/>", '<w:hMerge/><w:vMerge w:val="restart"/>'),
  ]) {
    const result = await measuredGrid([1000, 1200, 1400], "<w:tr>" + first + blank + last + "</w:tr>");
    const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells[0];
    expect(cells.map(c => c.col), last).toEqual([0, 1, 2]);
    if (last.includes("Keep")) expect(cells[2].textRuns[0].text).toBe("Keep");
  }
});

it("preserves the outer margins and maximum vertical insets of a legacy horizontal merge", async () => {
  const start = '<w:tcMar><w:left w:w="80"/><w:right w:w="720"/></w:tcMar>';
  const center = '<w:tcMar><w:top w:w="120"/><w:right w:w="480"/></w:tcMar>';
  const end = '<w:tcMar><w:bottom w:w="60"/><w:right w:w="160"/></w:tcMar>';
  const legacy = horizontalCell(1000, "restart", "Label", start) +
    horizontalCell(1200, "continue", "", center) + horizontalCell(1400, "", "", end);
  const merged = sizedCell(3600, "Label", 3).replace("</w:tcPr>", '<w:tcMar><w:left w:w="80"/>' +
    '<w:top w:w="120"/><w:bottom w:w="60"/><w:right w:w="160"/></w:tcMar></w:tcPr>');
  for (const cell of [merged, legacy]) {
    const result = await measuredGrid([1000, 1200, 1400], "<w:tr>" + cell + "</w:tr>");
    const table = result.canvasDocument.pages[0].elements[0].tableData!;
    expect(table.rowHeightsPt).toEqual([21]);
    expect(table.cells[0][0].innerPaddingPt).toMatchObject({ left: 4, top: 6, bottom: 3, right: 8 });
  }
});

it.each([false, true])("resolves known widths before wrapping when only a merged interior is unknown (short grid %s)", async short => {
  const rows = Array.from({ length: 9 }, (_, r) =>
    "<w:tr><w:trPr><w:cantSplit/>" + (r ? "" : "<w:tblHeader/>") + "</w:trPr>" + sizedCell(960, "R" + r) +
    sizedCell(1200, r ? "가나다라마바사 아자차카타파하 가나다라 라인 테스트 텍스트" : "H") +
    sizedCell(0, "C" + r, 2) + "</w:tr>").join("");
  const direct = await measuredGrid(short ? [960] : [], rows, '<w:tblW w:type="dxa" w:w="6480"/>');
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  for (const route of [direct, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
    expect(route.canvasDocument.pages).toHaveLength(8);
    for (const [i, page] of route.canvasDocument.pages.entries()) {
      const table = page.elements.find(e => e.tableData)!.tableData!;
      expect(table.cells[1].map(c => c.widthPt)).toEqual([48, 60, 216]);
      expect(table.rowHeightsPt).toEqual([12, 72]);
      expect(table.cells.map(row => row[0].textRuns[0].text)).toEqual(["R0", "R" + (i + 1)]);
    }
    const xml = await (await JSZip.loadAsync(route.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:cellSz width="21600" height="7200"/g)).toHaveLength(8);
  }
});

it("distributes only unmeasured intervals and rounds shared edges once", async () => {
  const total = '<w:tblW w:type="dxa" w:w="6481"/>';
  const row = "<w:tr>" + sizedCell(1200) + sizedCell(2421, "BC", 2) + sizedCell(0, "DEF", 3) + sizedCell(960) + "</w:tr>";
  const result = await measuredGrid([], row, total);
  const table = result.canvasDocument.pages[0].elements[0].tableData!;
  expect(table.cells[0].map(c => c.widthPt)).toEqual([60, 121.05, 95, 48]);
  expect(table.colWidthsPt).toEqual([60, 60.53, 60.52, 31.67, 31.66, 31.67, 48]);
  const full = await measuredGrid([], "<w:tr>" + sizedCell(0, "Wide", 7) + "</w:tr>", total);
  expect(full.canvasDocument.pages[0].elements[0].bounds.width).toBe(324.05);
});

it("does not distribute across isolated width constraints or nonpositive residuals", async () => {
  const cells = "<w:tr>" + sizedCell(0) + sizedCell(1600) + sizedCell(0).repeat(2) + "</w:tr>";
  const total = '<w:tblW w:type="dxa" w:w="6480"/>';
  const isolated = await measuredGrid([], cells, total);
  expect(isolated.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([90, 90, 90, 90]);
  const body = "<w:tr>" + sizedCell(0).repeat(4) + "</w:tr>";
  for (const props of ["", total.replace("6480", "2160"), total.replace("6480", "2159"), total.replace("dxa", "pct")]) {
    const result = await measuredGrid([1200, 0, 0, 960], body, props);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([60, 54, 54, 48]);
  }
});

it.each(["", '<w:tblW w:type="auto" w:w="0"/>'])(
  "derives a fixed table extent from visible spans when the total is unspecified (case %#)", async props => {
    const label = "가나다라마바사 아자차카타파하 가나다라 라인 테스트 텍스트";
    const body = "<w:tr>" + sizedCell(1200, label) + sizedCell(4000, "Middle", 2) + sizedCell(960, "End") + "</w:tr>";
    const direct = await measuredGrid([], body, props);
    const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
    for (const route of [direct, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
      const table = route.canvasDocument.pages[0].elements[0];
      expect(table.bounds.width).toBe(308);
      expect(table.tableData!.cells[0].map(c => c.widthPt)).toEqual([60, 200, 48]);
      expect(table.tableData!.rowHeightsPt).toEqual([72]);
      const xml = await (await JSZip.loadAsync(route.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
      expect(xml).toContain('<hp:cellSz width="20000" height="7200"');
    }
  });

it("holds an inferred table extent to every visible cell edge in any row order", async () => {
  const row = (a: number, b: number, c: number) =>
    "<w:tr>" + sizedCell(a) + sizedCell(b, "Middle", 2) + sizedCell(c) + "</w:tr>";
  const outside = row(1200, 0, 960);
  const middle = row(0, 4000, 0);
  const exposed = "<w:tr>" + sizedCell(0).repeat(4) + "</w:tr>";
  for (const rows of [outside + middle, middle + outside]) {
    const result = await measuredGrid([], rows);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([60, 100, 100, 48]);
  }
  const percent = await measuredGrid([], outside + middle, '<w:tblW w:type="pct" w:w="2500"/>');
  expect(percent.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([90, 90, 90, 90]);
  for (const rows of [outside, middle, row(1200, 4000, 0), row(0, 4000, 960),
    exposed + outside + middle, middle + outside + exposed, outside + middle + row(0, 4010, 0)]) {
    const result = await measuredGrid([], rows);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([90, 90, 90, 90]);
  }
});

const absoluteTotal = '<w:tblW w:type="dxa" w:w="5400"/>';
const percentCell = (width: number, label = "A", span = 1) =>
  sizedCell(width, label, span).replace('w:type="dxa"', 'w:type="pct"');

it.each([{ widths: [] }, { widths: [1080] }, { widths: [0, 0, 0] }])("uses percentage cells in a fixed absolute table before paging (grid %#)", async ({ widths }) => {
  const body = Array.from({ length: 9 }, (_, i) => "<w:tr><w:trPr><w:cantSplit/>" +
    (i ? "" : "<w:tblHeader/>") + "</w:trPr>" + percentCell(1000, "R" + i) +
    percentCell(1250, i ? "가나다라마바사 아자차카타파하 가나다라 라인 테스트 텍스트" : "H") +
    percentCell(2750, "C" + i) + "</w:tr>").join("");
  const result = await measuredGrid(widths, body, absoluteTotal);
  const expected = await measuredGrid([1080, 1350, 2970], body, absoluteTotal);
  const geometry = (doc: typeof result) => doc.canvasDocument.pages.map(page =>
    page.elements.map(e => [e.bounds.y, e.tableData!.colWidthsPt, e.tableData!.rowHeightsPt,
      e.tableData!.cells.map(row => row[0].textRuns[0].text)]));
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  for (const route of [result, await new CanvasPipeline().convertDocxToHwpx(docx)]) {
    expect(geometry(route)).toEqual(geometry(expected));
    expect(route.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([54, 67.5, 148.5]);
  }
});

it("combines percentage spans, omitted tracks and absolute widths in either row order", async () => {
  const full = "<w:tr>" + sizedCell(0).repeat(3) + "</w:tr>";
  const left = "<w:tr>" + percentCell(2250, "AB", 2) + sizedCell(0) + "</w:tr>";
  const right = "<w:tr>" + sizedCell(0) + percentCell(4000, "BC", 2) + "</w:tr>";
  const ends = '<w:tr><w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/>' +
    '<w:wBefore w:type="pct" w:w="1000"/><w:wAfter w:type="pct" w:w="2750"/></w:trPr>' +
    sizedCell(0) + "</w:tr>";
  for (const rows of [left + right, right + left, full + ends, left + "<w:tr>" + sizedCell(1080) + sizedCell(0).repeat(2) + "</w:tr>"]) {
    const result = await measuredGrid([], rows, absoluteTotal);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([54, 67.5, 148.5]);
  }
});

it("preserves absolute fallback widths when percentages contradict each other or a known track", async () => {
  const row = (n: number) => "<w:tr>" + percentCell(n) + percentCell(1250) + percentCell(2750) + "</w:tr>";
  for (const rows of [row(1000) + row(1200), row(1200) + row(1000), row(1200)]) {
    const result = await measuredGrid([], rows, absoluteTotal);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([90, 90, 90]);
  }
  const partial = await measuredGrid([1000], row(1000), absoluteTotal);
  expect(partial.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([50, 110, 110]);
  const auto = await measuredGrid([], row(1000));
  expect(auto.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([120, 120, 120]);
});

it("resolves a fixed percentage table against the available width when each row partitions the whole", async () => {
  const total = '<w:tblW w:type="pct" w:w="3750"/>';
  const left = "<w:tr>" + percentCell(2250, "AB", 2) + percentCell(2750) + "</w:tr>";
  const right = "<w:tr>" + percentCell(1000) + percentCell(4000, "BC", 2) + "</w:tr>";
  for (const body of [left + right, right + left]) {
    const result = await measuredGrid([], body, total);
    const table = result.canvasDocument.pages[0].elements[0];
    expect(table.bounds.width).toBe(270);
    expect(table.tableData!.colWidthsPt).toEqual([54, 67.5, 148.5]);
  }
});

it("keeps prior estimates for ambiguous percentage totals and inexact cell hints", async () => {
  const total = '<w:tblW w:type="pct" w:w="3750"/>';
  const row = "<w:tr>" + percentCell(1000) + percentCell(1250) + percentCell(2750) + "</w:tr>";
  for (const props of [total + '<w:tblInd w:type="dxa" w:w="240"/>', total + '<w:tblpPr w:tblpX="200"/>',
    total + '<w:tblCellSpacing w:type="dxa" w:w="60"/>', total.replace("3750", "3751"), total.replace("3750", "5500")]) {
    const result = await measuredGrid([], row, props);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([120, 120, 120]);
  }
  const incomplete = await measuredGrid([], row.replace(/<w:tcW[^>]*>/, ""), total);
  expect(incomplete.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([120, 120, 120]);
  const fractional = await measuredGrid([], row.replace("1000", "1001").replace("2750", "2749"), absoluteTotal);
  expect(fractional.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([90, 90, 90]);
});

it.each(['<w:tblW w:type="pct" w:w="80%"/>', '<w:tblW w:type="dxa" w:w="5760"/>'])(
  "reads literal percentages and fiftieths of a percent on the same row (case %#)", async total => {
    const row = "<w:tr>" + percentCell(1250) + percentCell(3125).replace("3125", "62.5%") +
      percentCell(625).replace("625", "12.50%") + "</w:tr>";
    const doc = await measuredGrid([1440], row, total);
    expect(doc.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([72, 180, 36]);
  });

it("recovers exact twips after subtracting fractional A4 margins for a percentage table", async () => {
  // 11906 - 2 * 1701 = 8504 twips, which can be a fraction below an integer after converting to points.
  const input = "<w:document><w:body><w:tbl><w:tblPr>" +
    '<w:tblW w:type="pct" w:w="5000"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tr>' +
    percentCell(1250) + percentCell(2500) + percentCell(1250) + "</w:tr></w:tbl>" +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1701" w:right="1701"/></w:sectPr></w:body></w:document>';
  const bytes = await new JSZip().file("word/document.xml", input).generateAsync({ type: "nodebuffer" });
  const doc = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(doc.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([106.3, 212.6, 106.3]);
});

it.each(["before", "after", "both"])("counts explicit %s omissions in a full percentage partition", async side => {
  const total = '<w:tblW w:type="pct" w:w="75%"/>';
  const before = '<w:gridBefore w:val="1"/><w:wBefore w:type="pct" w:w="20%"/>';
  const after = '<w:gridAfter w:val="1"/><w:wAfter w:type="pct" w:w="2750"/>';
  const row = "<w:tr><w:trPr>" + (side === "after" ? "" : before) + (side === "before" ? "" : after) +
    "</w:trPr>" + (side === "after" ? percentCell(1000) : "") + percentCell(1250, "안쪽") +
    (side === "before" ? percentCell(2750) : "") + "</w:tr>";
  const result = await measuredGrid([], row, total);
  const table = result.canvasDocument.pages[0].elements[0].tableData!;
  expect(table.colWidthsPt).toEqual([54, 67.5, 148.5]);
  expect(table.cells[0].find(c => c.textRuns[0].text === "안쪽")?.col).toBe(1);
});

it("keeps estimates for an omitted edge with a missing, contradictory or non-percentage width", async () => {
  const total = '<w:tblW w:type="pct" w:w="75%"/>';
  for (const hint of ["", '<w:wAfter w:type="pct" w:w="50%"/>', '<w:wAfter w:type="dxa" w:w="2970"/>']) {
    const row = '<w:tr><w:trPr><w:gridAfter w:val="1"/>' + hint + "</w:trPr>" +
      percentCell(1000) + percentCell(1250) + "</w:tr>";
    const result = await measuredGrid([], row, total);
    expect(result.canvasDocument.pages[0].elements[0].tableData!.colWidthsPt).toEqual([120, 120, 120]);
  }
});
