import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import type { CanvasPage } from "../src/canvas/types.js";

function paragraph(text: string, height = 20) {
  return '<w:p><w:pPr><w:widowControl w:val="0"/><w:spacing w:lineRule="exact" w:line="' +
    height * 20 + '" w:before="0" w:after="0"/></w:pPr><w:r><w:t>' + text + '</w:t></w:r></w:p>';
}

function reference(id: string, variant = "default") {
  const kind = id.startsWith("header") ? "header" : "footer";
  return '<w:' + kind + 'Reference w:type="' + variant + '" r:id="' + id + '"/>';
}

// All sheets are 200 pt high, and the running stories start 10 pt from the edges.
function section(properties: string, top = 20, bottom = 20) {
  return '<w:sectPr>' + properties + '<w:pgSz w:w="6400" w:h="4000"/><w:pgMar w:top="' +
    top * 20 + '" w:bottom="' + bottom * 20 + '" w:left="400" w:right="400" w:header="200" w:footer="200"/></w:sectPr>';
}

async function convert(body: string, stories: Record<string, string>, evenOdd = false) {
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + body + "</w:body></w:document>");
  if (evenOdd) zip.file("word/settings.xml", "<w:settings><w:evenAndOddHeaders/></w:settings>");
  const links = Object.entries(stories).map(([id, xml]) => {
    const header = id.startsWith("header");
    const tag = header ? "hdr" : "ftr";
    zip.file("word/" + id + ".xml", "<w:" + tag + ">" + xml + "</w:" + tag + ">");
    return '<Relationship Id="' + id + '" Target="' + id + '.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
      (header ? "header" : "footer") + '"/>';
  });
  zip.file("word/_rels/document.xml.rels", "<Relationships>" + links.join("") + "</Relationships>");
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const out = await JSZip.loadAsync(result.hwpxBuffer!);
  return { doc: result.canvasDocument, pages: result.canvasDocument.pages, xml: await out.file("Contents/section0.xml")!.async("string") };
}

function bodyOf(page: CanvasPage) {
  return page.elements.filter(e => !/^(header|footer)_/.test(e.id));
}

const total = 'Total </w:t></w:r><w:fldSimple w:instr="NUMPAGES"/><w:r><w:t>';
const both = reference("header") + reference("footer");
const stories = { header: paragraph("Title") + paragraph("Subtitle"), footer: paragraph("Address", 40) };

it.each([
  [20, 20, 50, [5, 4]], [70, 70, 70, [3, 3, 3]],
  [-20, 20, 20, [6, 3]], [20, -20, 50, [6, 3]], [-20, -20, 20, [8, 1]],
] as const)("reserves each running story independently for Word margins %i and %i", async (top, bottom, y, counts) => {
  const { pages } = await convert(paragraph("Body").repeat(9) + section(both, top, bottom), stories);
  expect(pages.map(p => bodyOf(p)[0].bounds.y)).toEqual(counts.map(() => y));
  expect(pages.map(p => bodyOf(p).length)).toEqual(counts);
  for (const page of pages) {
    expect(page.elements.slice(-3).map(e => e.bounds.y)).toEqual([10, 30, 150]);
  }
});

it.each(["header", "footer"] as const)("reserves only the %s when the opposite story is absent", async kind => {
  const { pages } = await convert(paragraph("Body").repeat(8) + section(reference(kind)), { [kind]: stories[kind] });
  expect(pages.map(p => bodyOf(p).length)).toEqual([6, 2]);
  expect(pages.map(p => bodyOf(p)[0].bounds.y)).toEqual(kind === "header" ? [50, 50] : [20, 20]);
});

const seal = '<wp:docPr id="1" name="Seal"/><a:graphic><a:graphicData><wps:wsp><wps:spPr><a:prstGeom prst="rect"/>' +
  '</wps:spPr></wps:wsp></a:graphicData></a:graphic>';

it.each(["paragraph", "table", "inline"])("repaginates a long %s across first, even and default sheets", async kind => {
  const labels = Array.from({ length: 20 }, (_, i) => "Row " + (i + 1));
  const inline = '<w:drawing><wp:inline><wp:extent cx="127000" cy="127000"/>' + seal + '</wp:inline></w:drawing>';
  const lines = paragraph(labels.join("</w:t><w:br/><w:t>"));
  const body = kind === "table" ?
    '<w:tbl><w:tblGrid><w:gridCol w:w="5600"/></w:tblGrid>' + labels.map(text =>
      '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr><w:tc>' + paragraph(text, 14) + '</w:tc></w:tr>'
    ).join("") + "</w:tbl>" : kind === "inline" ? lines.replace("<w:t>", inline + "<w:t>") : lines;
  const refs = both + reference("headerFirst", "first") + reference("headerEven", "even") +
    reference("footerFirst", "first") + reference("footerEven", "even");
  const { pages, xml } = await convert(body + section(refs + "<w:titlePg/>"), {
    header: paragraph("Default", 40), headerFirst: paragraph("Cover"), headerEven: paragraph("Even", 60),
    footer: paragraph(total), footerFirst: paragraph(total), footerEven: paragraph(total, 40),
  }, true);
  // The occupied bands leave room for 7, 4, 6 and finally 3 rows.
  const rows = [[30, 7], [70, 4], [50, 6], [70, 3]];
  if (kind === "inline") {
    expect(bodyOf(pages[0])[0]).toMatchObject({ type: "card", bounds: { y: 30, height: 10 } });
    expect(pages.map(p => bodyOf(p).filter(e => e.type === "text").map(e => e.bounds.y))).toEqual(
      rows.map(([top, count]) => Array.from({ length: count }, (_, i) => top + i * 20)));
  } else {
    expect(pages.map(p => bodyOf(p).map(e => [e.bounds.y, e.bounds.height]))).toEqual(
      rows.map(([top, count]) => [[top, count * 20]]));
  }
  expect(pages.map(p => p.elements.at(-1)!.textRuns!.map(r => r.text).join(""))).toEqual(Array(4).fill("Total 4"));
  expect(xml.match(/Row \d+/g)).toEqual(labels);
  expect(xml.match(/pageBreak="1"/g)).toHaveLength(3);
});

it("repaginates when a two-digit NUMPAGES makes the header wrap", async () => {
  // The right indent leaves 42 pt for the field and label. One line gives seven
  // body rows per page. At ten pages the second line reduces that to six.
  const header = paragraph(total).replace("<w:pPr>", '<w:pPr><w:ind w:right="4760"/>');
  const source = (rows: number) => convert(paragraph("Body").repeat(rows) + section(reference("header")), { header });
  const single = await source(7);
  expect(single.pages).toHaveLength(1);
  expect(bodyOf(single.pages[0])[0].bounds.y).toBe(30);
  const { pages } = await source(70);
  expect(pages.map(p => bodyOf(p).length)).toEqual([...Array(11).fill(6), 4]);
  for (const page of pages) {
    expect(bodyOf(page)[0].bounds.y).toBe(50);
    const title = page.elements.at(-1)!;
    expect(title.bounds.height).toBe(40);
    expect(title.textRuns!.map(r => r.text).join("")).toBe("Total 12");
  }
});

it("uses the opening section's running area until a continuous section reaches a fresh sheet", async () => {
  const first = '<w:p><w:pPr>' + section(both) + '</w:pPr></w:p>';
  const next = section(reference("headerNext") + '<w:type w:val="continuous"/>');
  const { pages } = await convert(paragraph("A").repeat(2) + first + paragraph("B").repeat(5) + next,
    { ...stories, headerNext: paragraph("Next", 60) });
  expect(pages.map(p => bodyOf(p).map(e => e.bounds.y))).toEqual([[50, 70, 90, 110, 130], [70, 90]]);
  expect(pages.map(p => p.elements.find(e => e.id.startsWith("header_"))!.textRuns![0].text)).toEqual(["Title", "Next"]);
});

it.each(["header", "footer"])("keeps page-positioned VML text boxes in a repeated %s", async kind => {
  const shape = (tag: string, label: string, left: number) =>
    '<v:' + tag + ' id="' + label + '" style="position:absolute;left:0;margin-left:' + left +
    'pt;margin-top:43pt;width:64pt;height:27pt;mso-position-horizontal-relative:page;' +
    'mso-position-vertical-relative:page"><v:textbox inset="0,0,0,0"><w:txbxContent>' +
    paragraph(label, 14) + '</w:txbxContent></v:textbox></v:' + tag + '>';
  const boxes = '<w:r><w:pict>' + shape("rect", "One", 40) + shape("shape", "Two", 130) + '</w:pict></w:r>';
  const story = '<w:p>' + boxes + '</w:p>';
  const { pages, doc, xml } = await convert(paragraph("Body").repeat(9) + section(reference(kind)), { [kind]: story });
  expect(pages.map(p => bodyOf(p).length)).toEqual([8, 1]);
  const check = (page: CanvasPage) => {
    const items = page.elements.filter(e => e.wordStory?.kind === kind);
    expect(items.map(e => [e.textRuns?.[0].text, e.bounds.x, e.bounds.y])).toEqual([["One", 40, 43], ["Two", 130, 43]]);
  };
  pages.forEach(check);
  const expected = ["One", "Two", "One", "Two"];
  expect(labels(xml).filter(t => t !== "Body")).toEqual(expected);
  const word = await new DocxCanvasRenderer().renderToBuffer(doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(word);
  expect(via.canvasDocument.pages).toHaveLength(2);
  via.canvasDocument.pages.forEach(check);
  const output = await JSZip.loadAsync(via.hwpxBuffer!);
  expect(labels(await output.file("Contents/section0.xml")!.async("string")).filter(t => t !== "Body")).toEqual(expected);
});

it("keeps a positioned VML label independent of its surrounding header text", async () => {
  const shape = '<w:r><w:pict><v:rect id="label" style="position:absolute;margin-left:70pt;margin-top:75pt;' +
    'width:80pt;height:25pt"><v:textbox><w:txbxContent>' + paragraph("Label") +
    '</w:txbxContent></v:textbox></v:rect></w:pict></w:r>';
  const header = paragraph("Top").replace("</w:p>", shape + "</w:p>");
  const { pages, xml } = await convert(paragraph("Body") + section(reference("header")), { header });
  expect(bodyOf(pages[0])[0].bounds.y).toBe(30);
  expect(labels(xml)).toEqual(["Top", "Label", "Body"]);
  expect(pages[0].elements.find(e => e.textRuns?.[0].text === "Label")!.bounds.y).toBe(75);
});

it.each(["body", "header", "footer"])("does not expose hidden VML boxes or hidden runs in the %s", async kind => {
  const shape = (label: string, style: string, props = "") =>
    '<w:r>' + props + '<w:pict><v:rect style="position:absolute;width:80pt;height:20pt;' + style +
    '"><v:textbox><w:txbxContent>' + paragraph(label) + '</w:txbxContent></v:textbox></v:rect></w:pict></w:r>';
  const boxes = '<w:p>' + shape("Hidden", "visibility:hidden") + shape("Omitted", "display:none") +
    shape("Private", "", "<w:rPr><w:vanish/></w:rPr>") + shape("Visible", "visibility:visible") + "</w:p>";
  const { xml } = kind === "body"
    ? await convert(boxes + section(""), {})
    : await convert(paragraph("Body") + section(reference(kind)), { [kind]: boxes });
  expect(labels(xml).filter(t => t !== "Body")).toEqual(["Visible"]);
});

it.each(["header", "footer"])("does not move a page-relative text box with its %s table", async kind => {
  const box = '<w:pict><v:rect style="position:absolute;margin-left:32pt;margin-top:64pt;width:60pt;height:24pt">' +
    '<v:textbox><w:txbxContent>' + paragraph("Badge", 12) + '</w:txbxContent></v:textbox></v:rect></w:pict>';
  const table = (shape: string) => '<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
    paragraph("Cell</w:t>" + shape + "<w:t>Text") + '</w:tc></w:tr></w:tbl>';
  const input = paragraph("Body").repeat(10) + section(reference(kind));
  const control = await convert(input, { [kind]: table("") });
  const result = await convert(input, { [kind]: table(box) });
  const placement = (pages: CanvasPage[]) => pages.map(p =>
    p.elements.filter(e => e.textRuns?.[0].text !== "Badge").map(e => e.bounds));
  expect(placement(result.pages)).toEqual(placement(control.pages));
  const writer = new DocxCanvasRenderer();
  const via = await new CanvasPipeline().convertDocxToHwpx(await writer.renderToBuffer(result.doc));
  for (const pages of [result.pages, via.canvasDocument.pages]) {
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const badges = page.elements.filter(e => e.textRuns?.[0].text === "Badge");
      expect(badges).toHaveLength(1);
      expect(badges[0]).toMatchObject({ bounds: { x: 32, y: 64 }, wordStory: { kind } });
    }
  }
});

it.each(["header", "footer"])("moves inline boxes with the repeated %s table", async kind => {
  const box = '<w:drawing><wp:inline><wp:extent cx="762000" cy="254000"/><a:graphic><a:graphicData>' +
    '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr><wps:txbx><w:txbxContent>' +
    paragraph("Badge", 12) + '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
    paragraph("</w:t>" + box + "<w:t>", 30) + '</w:tc></w:tr></w:tbl>';
  const input = paragraph("Body").repeat(10) + section(reference(kind));
  const result = await convert(input, { [kind]: table });
  const writer = new DocxCanvasRenderer();
  const via = await new CanvasPipeline().convertDocxToHwpx(await writer.renderToBuffer(result.doc));
  for (const pages of [result.pages, via.canvasDocument.pages]) {
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const badges = page.elements.filter(e => e.textRuns?.[0].text === "Badge");
      expect(badges).toHaveLength(1);
      expect(badges[0]).toMatchObject({
        bounds: { x: 25.4, y: kind === "header" ? 14 : 164, width: 60, height: 20 },
        wordStory: { kind },
      });
    }
  }
});

it.each(["header", "footer"])("reserves the height of inline VML text in each %s", async kind => {
  const label = '<w:p><w:r><w:pict><v:rect style="width:72pt;height:40pt">' +
    '<v:textbox inset="0,0,0,0"><w:txbxContent>' + paragraph("Label", 12) +
    '</w:txbxContent></v:textbox></v:rect></w:pict></w:r></w:p>';
  const result = await convert(paragraph("Body").repeat(7) + section(reference(kind)), { [kind]: label });
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const pages of [result.pages, via.canvasDocument.pages]) {
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const boxes = page.elements.filter(e => e.textRuns?.[0].text === "Label");
      expect(boxes).toHaveLength(1);
      expect(boxes[0]).toMatchObject({ bounds: { x: 20, y: kind === "header" ? 10 : 150 }, wordStory: { kind } });
    }
  }
});

it("uses the same advances for inline VML and DrawingML text boxes in ordinary text", async () => {
  const vml = '<w:pict><v:rect style="width:72pt;height:20pt" stroked="f" filled="f">' +
    '<v:textbox inset="0,0,0,0"><w:txbxContent>' + paragraph("Label", 12) +
    '</w:txbxContent></v:textbox></v:rect></w:pict>';
  const drawing = '<w:drawing><wp:inline><wp:extent cx="914400" cy="254000"/><a:graphic><a:graphicData>' +
    '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr><wps:txbx><w:txbxContent>' +
    paragraph("Label", 12) + '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const positions = async (shape: string) => {
    const input = paragraph("AB</w:t>" + shape + "<w:t>Tail", 26) + paragraph("Next") + section("");
    const { pages } = await convert(input, {});
    return pages[0].elements.map(e => [e.textRuns?.[0].text, e.bounds]);
  };
  expect(await positions(vml)).toEqual(await positions(drawing));
});

it.each(["header", "footer"])("keeps %s margin anchors independent of story height and offset", async kind => {
  const vml = '<w:pict><v:rect style="position:absolute;margin-left:7pt;margin-top:1pt;width:60pt;height:24pt;' +
    'mso-position-horizontal-relative:margin;mso-position-vertical-relative:margin;' +
    'mso-position-horizontal:right;mso-position-vertical:center">' +
    '<v:textbox><w:txbxContent>' + paragraph("Badge", 12) + '</w:txbxContent></v:textbox></v:rect></w:pict>';
  const drawing = '<w:drawing><wp:anchor><wp:positionH relativeFrom="margin"><wp:posOffset>-63500</wp:posOffset></wp:positionH>' +
    "<wp:positionV relativeFrom = 'margin'><wp:posOffset>127000</wp:posOffset></wp:positionV>" +
    '<wp:extent cx="762000" cy="254000"/><a:graphic><a:graphicData><wps:wsp><wps:spPr><a:prstGeom prst="rect"/>' +
    '</wps:spPr><wps:txbx><w:txbxContent>' + paragraph("Note", 12) +
    '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
  const input = paragraph("Body").repeat(9) + section(reference(kind), -30, 22);
  const result = await convert(input, { [kind]: paragraph("Title", 15) + "<w:p><w:r>" + vml + drawing + "</w:r></w:p>" });
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const pages of [result.pages, via.canvasDocument.pages]) {
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const named = (label: string) => page.elements.find(e => e.textRuns?.[0].text === label)?.bounds;
      expect(named("Note")).toMatchObject({ x: 15, y: 40 });
      expect(named("Badge")).toMatchObject({ x: 240, y: 92 });
    }
  }
});

it.each(["body", "header", "footer"])("keeps a %s anchored text box separate from its nested inline drawing", async kind => {
  const icon = '<w:drawing><wp:inline><wp:extent cx="127000" cy="127000"/>' +
    '<wp:docPr name="Icon" id="3"/><a:graphic><a:graphicData><pic:pic/></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const shape = '<w:drawing><wp:anchor><wp:positionH relativeFrom="margin"><wp:posOffset>127000</wp:posOffset>' +
    '</wp:positionH><wp:positionV relativeFrom="margin"><wp:posOffset>254000</wp:posOffset></wp:positionV>' +
    '<wp:extent cx="1016000" cy="381000"/><a:graphic><a:graphicData><wps:wsp><wps:spPr><a:prstGeom prst="rect"/>' +
    '</wps:spPr><wps:txbx><w:txbxContent>' + paragraph("Pre</w:t>" + icon + "</w:r><w:r><w:t>Post", 12) +
    '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
  const xml = paragraph("Left</w:t>" + shape + "<w:t>Right");
  const result = kind === "body" ? await convert(xml + section(""), {})
    : await convert(paragraph("Body") + section(reference(kind)), { [kind]: xml });
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const page of [result.pages[0], via.canvasDocument.pages[0]]) {
    const items = page.elements.filter(e => (e.wordStory?.kind ?? "body") === kind);
    const text = items.map(e => e.textRuns?.map(r => r.text).join(""));
    expect(text.slice().sort()).toEqual(["LeftRight", "PrePost"]);
    expect(items[text.indexOf("PrePost")].bounds).toEqual({ x: 30, y: 40, width: 80, height: 30 });
  }
});

it("does not reserve body space for an anchored header drawing", async () => {
  const fixed = '<w:p><w:r><w:drawing><wp:anchor><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
    '<wp:positionV relativeFrom="page"><wp:posOffset>381000</wp:posOffset></wp:positionV><wp:extent cx="381000" cy="762000"/>' +
    seal + '</wp:anchor></w:drawing></w:r></w:p>';
  const { pages } = await convert(paragraph("Body").repeat(8) + section(reference("header")), { header: fixed });
  expect(pages).toHaveLength(1);
  expect(pages[0].elements.at(-1)).toMatchObject({ id: "header_1_0", bounds: { y: 30, height: 60 } });
  expect(bodyOf(pages[0])[0].bounds.y).toBe(20);
});

it.each([
  { heading: 20, heights: [...Array(6).fill(20), 80, 20], expected: [[20, 120], [80], [20, 20]] },
  { heading: 70, heights: Array(10).fill(20), expected: [[70, 60], [80], [70, 40], [20]] },
])("omits the $heading pt repeat only on sheets too short for the next cell paragraph", async ({ heading, heights, expected }) => {
  const labels = heights.map((_, i) => "Item " + (i + 1));
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="5600"/></w:tblGrid>' +
    '<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>' + paragraph("Title", heading) + '</w:tc></w:tr>' +
    '<w:tr><w:tc>' + labels.map((text, i) => paragraph(text, heights[i])).join("") + '</w:tc></w:tr></w:tbl>';
  const refs = reference("header") + reference("headerEven", "even") + reference("headerFirst", "first") + '<w:titlePg/>';
  const { pages, xml } = await convert(table + section(refs, 20, 30), {
    header: paragraph("Default", 40), headerFirst: paragraph("Cover"), headerEven: paragraph("Even", 80),
  }, true);
  expect(pages.map(p => bodyOf(p)[0].tableData!.rowHeightsPt)).toEqual(expected);
  expect(xml.match(/Item \d+/g)).toEqual(labels);
});

it.each([false, true])("reconsiders a merged group on the destination sheet, including horizontal rules (%s)", async framed => {
  // The label and its three neighbors fit a plain 60pt sheet. A 1pt rule
  // around each row, or a 40pt even page, requires an earlier cut.
  const rules = framed ? "<w:tblPr><w:tblBorders>" + ["top", "insideH", "bottom"].map(side =>
    '<w:' + side + ' w:val="single" w:sz="8"/>').join("") + "</w:tblBorders></w:tblPr>" : "";
  const labels = ["Line1", "Line2", "Line3"];
  const rows = labels.map((_, index) =>
    '<w:tr><w:tc><w:tcPr>' + (index ? '<w:vMerge/>' : '<w:vMerge w:val="restart"/>') + '</w:tcPr>' +
    (index ? '<w:p/>' : paragraph(labels.join("</w:t><w:br/><w:t>"))) + '</w:tc><w:tc>' +
    paragraph("Side" + (index + 1)) + '</w:tc></w:tr>').join("");
  const table = '<w:tbl>' + rules + '<w:tblGrid><w:gridCol w:w="2800"/><w:gridCol w:w="2800"/></w:tblGrid>' + rows + '</w:tbl>';
  const content = framed ? table + section("", 70, 70) :
    paragraph("Intro", 60) + table + section(reference("headerFirst", "first") + reference("headerEven", "even") +
      reference("header") + "<w:titlePg/>", 20, 30);
  const { pages, xml } = await convert(content, framed ? {} : {
    header: paragraph("Default", 20), headerFirst: paragraph("Cover", 80), headerEven: paragraph("Even", 120),
  }, true);
  const tables = pages.flatMap(p => bodyOf(p).filter(e => e.tableData));
  expect(tables.map(t => t.tableData!.rowCount)).toEqual([2, 1]);
  expect(tables.map(t => t.bounds.height)).toEqual(framed ? [42, 21] : [40, 20]);
  expect(xml.match(/Line\d/g)).toEqual(labels);
  expect(xml.match(/Side\d/g)).toEqual(["Side1", "Side2", "Side3"]);
});

function labels(xml: string) {
  return [...xml.matchAll(/<(?:w|hp):t\b[^>]*>([^<]+)</g)].map(m => m[1]);
}

it.each(["direct", "docx", "via"])("emits the header, body and footer in reading order in %s XML", async route => {
  const lines = Array.from({ length: 11 }, (_, i) => "Line" + i);
  const grid = (word: string) => '<w:tbl><w:tblGrid><w:gridCol w:w="2200"/></w:tblGrid>' +
    '<w:tr><w:tc>' + paragraph(word, 9) + '</w:tc></w:tr></w:tbl>';
  const { doc, xml } = await convert(paragraph("Body") + section(both), {
    header: lines.map(line => paragraph(line, 7)).join("") + grid("HeadCell") + paragraph("Last", 7),
    footer: paragraph("Note", 10) + grid("FootCell") + paragraph("End", 10),
  });
  const expected = [...lines, "HeadCell", "Last", "Body", "Note", "FootCell", "End"];
  if (route === "direct") return expect(labels(xml)).toEqual(expected);
  const order = () => doc.pages[0].elements.map(e => [e.id, e.zIndex]);
  const original = order();
  const file = await new DocxCanvasRenderer().renderToBuffer(doc);
  expect(order()).toEqual(original);
  if (route === "docx") {
    const word = await (await JSZip.loadAsync(file)).file("word/document.xml")!.async("string");
    expect(labels(word)).toEqual(expected);
  } else {
    const result = await new CanvasPipeline().convertDocxToHwpx(file);
    const out = await JSZip.loadAsync(result.hwpxBuffer!);
    expect(labels(await out.file("Contents/section0.xml")!.async("string"))).toEqual(expected);
  }
});

it("keeps the body character style as Normal when a differently sized header is first in XML", async () => {
  const sized = (word: string, size: number) =>
    paragraph(word).replace("<w:r>", '<w:r><w:rPr><w:sz w:val="' + size + '"/></w:rPr>');
  const { doc } = await convert(sized("Body", 24) + section(reference("header")), { header: sized("Title", 32) });
  const file = await new DocxCanvasRenderer().renderToBuffer(doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(file);
  const out = await JSZip.loadAsync(via.hwpxBuffer!);
  expect(await out.file("Contents/header.xml")!.async("string")).toContain('<hh:charPr id="0" height="1200"');
});

it.each(["header", "footer"])("preserves an invisible grid and borderless outline in the %s after DOCX export", async kind => {
  // A single visible rectangle hides both boundaries of this 2 × 2 table.
  const rows = [340, 150].map((height, index) =>
    '<w:tr><w:trPr><w:trHeight w:val="' + height + '" w:hRule="exact"/></w:trPr>' +
    '<w:tc><w:tcPr><w:gridSpan w:val="2"/>' + (index ? '<w:vMerge/>' : '<w:vMerge w:val="restart"/>') +
    '</w:tcPr>' + (index ? '<w:p/>' : paragraph("Merged", 12)) + '</w:tc></w:tr>').join("");
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="1760"/><w:gridCol w:w="155"/></w:tblGrid>' + rows + '</w:tbl>';
  const { doc } = await convert(paragraph("Body") + section(reference(kind)), { [kind]: table });
  const file = await new DocxCanvasRenderer().renderToBuffer(doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(file);
  for (const page of [doc.pages[0], via.canvasDocument.pages[0]]) {
    const tables = page.elements.filter(e => e.tableData);
    expect(tables).toHaveLength(1);
    const data = tables[0].tableData!;
    expect(data.colWidthsPt).toEqual([88, 7.75]);
    expect(data.rowHeightsPt).toEqual([17, 7.5]);
    expect(data.cells.flat()).toHaveLength(1);
    expect(data.cells[0][0]).toMatchObject({ colSpan: 2, rowSpan: 2, textRuns: [{ text: "Merged" }] });
  }
  const out = await JSZip.loadAsync(via.hwpxBuffer!);
  const xml = await out.file("Contents/section0.xml")!.async("string");
  const header = await out.file("Contents/header.xml")!.async("string");
  expect(xml).toContain('<hp:cellSpan colSpan="2" rowSpan="2"');
  const id = xml.match(/<hp:tbl\b[^>]*\bborderFillIDRef="(\d+)"/)![1];
  const fill = header.split('<hh:borderFill id="' + id + '"')[1].split('</hh:borderFill>')[0];
  expect(fill.match(/<hh:(?:left|right|top|bottom)Border type="NONE"/g)).toHaveLength(4);
});

it.each(["header", "footer"])("does not widen the last column or raise the last row to 10 pt in the %s", async kind => {
  const rows = [340, 150].map((height, r) =>
    '<w:tr><w:trPr><w:trHeight w:val="' + height + '" w:hRule="exact"/></w:trPr>' +
    '<w:tc>' + paragraph("Row " + r, 6) + '</w:tc><w:tc><w:p/></w:tc></w:tr>').join("");
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="1760"/><w:gridCol w:w="155"/></w:tblGrid>' + rows + '</w:tbl>';
  const { doc } = await convert(paragraph("Body") + section(reference(kind)), { [kind]: table });
  const file = await new DocxCanvasRenderer().renderToBuffer(doc);
  const via = await new CanvasPipeline().convertDocxToHwpx(file);
  for (const page of [doc.pages[0], via.canvasDocument.pages[0]]) {
    const grid = page.elements.find(e => e.tableData)!;
    expect(grid.bounds).toMatchObject({ x: 20, y: kind === "header" ? 10 : 165.5, width: 95.75, height: 24.5 });
    expect(grid.tableData!.colWidthsPt).toEqual([88, 7.75]);
    expect(grid.tableData!.rowHeightsPt).toEqual([17, 7.5]);
  }
});

it("recognizes only exported story labels for the current page, including a Word save without titles", async () => {
  const shape = (attributes: string, label: string) =>
    '<w:r><w:pict><v:rect ' + attributes + ' style="width:120pt;height:25pt;z-index:1">' +
    '<v:textbox><w:txbxContent>' + paragraph(label) + '</w:txbxContent></v:textbox></v:rect></w:pict></w:r>';
  const input = '<w:p>' +
    shape('id="s_0_2" alt="footer_1_0" o:spid="_x0000_s1025"', "Last") +
    shape('id="caption" alt="header_1_0" o:title="Caption"', "Caption") +
    shape('id="s_0_3" alt="header_2_1" o:title="Other"', "Other") +
    shape('id="s_0_4" alt="header_1_2"', "Untitled") +
    shape('id="s_0_0" alt="header_1_3" o:spid="_x0000_s1026"', "First") + '</w:p>';
  const { xml, pages } = await convert(input + section(""), {});
  expect(pages[0].elements.map(e => e.wordStory?.kind)).toEqual(["footer", undefined, undefined, undefined, "header"]);
  expect(labels(xml)).toEqual(["First", "Caption", "Other", "Untitled", "Last"]);
});

const fieldStart = '<w:fldChar w:fldCharType="begin"/>';
const separator = '<w:fldChar w:fldCharType="separate"/>';
const fieldEnd = '<w:fldChar w:fldCharType="end"/>';
const pageCode = '<w:instrText> PA</w:instrText><w:instrText>GE \\* ROMAN </w:instrText>';

it.each(["complex", "simple"])("uses the first displayed %s page number run for text and layout", async kind => {
  const cache = '<w:r><w:rPr><w:sz w:val="14"/></w:rPr><w:t/></w:r>' +
    '<w:r><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="123456"/></w:rPr><w:t>9</w:t></w:r>' +
    '<w:r><w:t>99</w:t></w:r>';
  const number = kind === "simple" ? '<w:fldSimple w:instr="PAGE \\* ROMAN">' + cache + '</w:fldSimple>' :
    '<w:r>' + fieldStart + pageCode + '</w:r><w:r><w:rPr><w:sz w:val="12"/></w:rPr>' + separator +
    '</w:r>' + cache + '<w:r>' + fieldEnd + '</w:r>';
  const footer = '<w:p><w:r><w:t>Page </w:t></w:r>' + number + '<w:r><w:t>!</w:t></w:r></w:p>';
  const { doc } = await convert(paragraph("Body") + section(reference("footer") + '<w:pgNumType w:start="14"/>'), { footer });
  const via = await new CanvasPipeline().convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(doc));
  for (const page of [doc.pages[0], via.canvasDocument.pages[0]]) {
    const runs = page.elements.find(e => e.wordStory?.kind === "footer")!.textRuns!;
    expect(runs.map(r => r.text).join("")).toBe("Page XIV!");
    expect(runs.find(r => r.text === "XIV")).toMatchObject({ fontSizePt: 16, fontWeight: 700, color: "#123456" });
  }
});

it.each(["simple", "complex", "no separator"])("hides a nested %s page number inside an IF instruction", async kind => {
  const nested = kind === "simple" ? '<w:fldSimple w:instr="PAGE"/>' :
    '<w:r>' + fieldStart + pageCode + (kind === "complex" ? separator + "<w:t>7</w:t>" : "") + fieldEnd + '</w:r>';
  const header = '<w:p><w:r><w:t>[</w:t>' + fieldStart + '<w:instrText>IF </w:instrText></w:r>' +
    nested + '<w:r><w:instrText> = 1 "First" "Other"</w:instrText>' + separator +
    '<w:t>First</w:t>' + fieldEnd + '<w:t>]</w:t></w:r></w:p>';
  const { xml } = await convert(paragraph("Body") + section(reference("header")), { header });
  expect(labels(xml).join("")).toBe("[First]Body");
});

it("preserves text around uncached page fields and updates fields in the visible result of another field", async () => {
  const footer = '<w:p><w:r><w:t>A</w:t>' + fieldStart + pageCode + fieldEnd + '<w:t>B</w:t>' +
    fieldStart + '<w:instrText>OTHER</w:instrText>' + separator + fieldStart + '<w:instrText>NUMPAGES</w:instrText>' +
    separator + fieldEnd + fieldEnd + '<w:t>C</w:t></w:r></w:p>';
  const { xml } = await convert(paragraph("Body") + section(reference("footer")), { footer });
  expect(labels(xml).join("")).toBe("BodyAIB1C");
});

it.each(["simple", "complex"])("uses the blank result's own style when a %s field has no visible cache", async kind => {
  const blank = '<w:r><w:rPr><w:sz w:val="30"/></w:rPr><w:t/></w:r>';
  const field = kind === "simple" ? '<w:fldSimple w:instr="PAGE">' + blank + '</w:fldSimple>' :
    '<w:r>' + fieldStart + '<w:instrText>PAGE</w:instrText>' + separator +
    '</w:r>' + blank + '<w:r><w:fldChar w:fldCharType="end"></w:fldChar></w:r>';
  const { pages } = await convert(paragraph("Body") + section(reference("header")), { header: "<w:p>" + field + "</w:p>" });
  const header = pages[0].elements.find(e => e.wordStory?.kind === "header");
  expect(header?.textRuns).toMatchObject([{ text: "1", fontSizePt: 15 }]);
});

it("paginates using the displayed NUMPAGES font when the separator fits on one line", async () => {
  const run = (points: number, content: string) => '<w:r><w:rPr><w:sz w:val="' + points * 2 + '"/></w:rPr>' + content + '</w:r>';
  const source = (number: string) => {
    const title = run(10, '<w:t xml:space="preserve">Total </w:t>') + number;
    const header = paragraph("").replace("<w:pPr>", '<w:pPr><w:ind w:right="4760"/>')
      .replace("<w:r><w:t></w:t></w:r>", title);
    return convert(paragraph("Body").repeat(70) + section(reference("header")), { header });
  };
  const fixed = await source(run(14, "<w:t>12</w:t>"));
  const field = await source(run(6, fieldStart + "<w:instrText>NUMPAGES</w:instrText>" + separator) +
    run(14, "<w:t>8</w:t>") + run(6, fieldEnd));
  const layout = (p: CanvasPage) => [bodyOf(p).length, bodyOf(p)[0].bounds.y, p.elements.at(-1)!.bounds.height];
  expect(fixed.pages).toHaveLength(12);
  expect(layout(fixed.pages[0])).toEqual([6, 50, 40]);
  expect(field.pages.map(layout)).toEqual(fixed.pages.map(layout));
  expect(labels(field.xml).join("").match(/Total 12/g)).toHaveLength(12);
});

const fieldRun = (inner: string) => "<w:r>" + inner + "</w:r>";
const bodyNumber = (name: string, complex = false, cache = "") => {
  const result = cache ? fieldRun('<w:rPr><w:sz w:val="26"/><w:color w:val="123456"/></w:rPr><w:t>' + cache + "</w:t>") : "";
  return complex ? fieldRun(fieldStart + "<w:instrText>" + name + "</w:instrText>" + separator) +
    result + fieldRun(fieldEnd) : result ? '<w:fldSimple w:instr="' + name + '">' + result + "</w:fldSimple>" :
    '<w:fldSimple w:instr="' + name + '"/>';
};
const bodyFields = (inner: string) => paragraph("X").replace("<w:r><w:t>X</w:t></w:r>", inner);
const pageRow = (content: string, repeat = false) => "<w:tr><w:trPr>" + (repeat ? "<w:tblHeader/>" : "") +
  '<w:trHeight w:val="800" w:hRule="exact"/></w:trPr><w:tc>' + content + "</w:tc></w:tr>";
const pageTable = (rows: string) => '<w:tbl><w:tblGrid><w:gridCol w:w="4600"/></w:tblGrid>' + rows + "</w:tbl>";
const pageText = (page: CanvasPage) => bodyOf(page).map(e => (e.tableData?.cells.flat().flatMap(c => c.textRuns) ??
  e.textRuns ?? []).map(r => r.text).join("")).join("");

for (const complex of [false, true]) {
  it.each(["", "77"])("resolves body and cell page fields with cache '%s' (complex=" + complex + ")", async cache => {
    const numbers = ["PAGE", "NUMPAGES", "SECTION", "SECTIONPAGES"].map(k => bodyNumber(k, complex, cache)).join(fieldRun("<w:t>/</w:t>"));
    const item = (prior = "") => bodyFields(prior + fieldRun("<w:t>[</w:t>") + numbers + fieldRun("<w:t>]</w:t>"));
    const block = pageTable(pageRow(item()));
    const { pages, xml } = await convert(item() + block + item(fieldRun('<w:br w:type="page"/>')) + block +
      section('<w:pgNumType w:start="3" w:fmt="upperRoman"/>'), {});
    expect(pages.map(pageText)).toEqual(["[III/2/1/2]".repeat(2), "[IV/2/1/2]".repeat(2)]);
    expect(xml.match(/<hp:t>I(?:II|V)<\/hp:t>/g)).toHaveLength(4);
    if (cache) expect(pages[1].elements[0].textRuns!.find(r => r.text === "IV"))
      .toMatchObject({ fontSizePt: 13, color: "#123456" });
  });
}

it("uses the destination page after automatic overflow and an explicit section restart", async () => {
  const item = bodyFields(bodyNumber("PAGE") + fieldRun("<w:t>/</w:t>") + bodyNumber("SECTIONPAGES"));
  const boundary = item.replace("</w:pPr>", section("") + "</w:pPr>");
  const input = paragraph("X").repeat(8) + boundary + item + section('<w:pgNumType w:start="11"/>');
  expect((await convert(input, {})).pages.map(pageText)).toEqual(["XXXXXXXX", "2/2", "11/1"]);
});

it("recomputes page fields in repeated table headers and successive rows", async () => {
  const cell = bodyFields(bodyNumber("PAGE", true, "9"));
  const { pages, xml } = await convert(pageTable(pageRow(cell, true) + pageRow(cell).repeat(6)) + section(""), {});
  expect(pages.map(pageText)).toEqual(["1111", "2222"]);
  expect(xml.match(/<hp:t>2<\/hp:t>/g)).toHaveLength(4);
});

it("does not expose nested field instructions or discard the cached IF result", async () => {
  const xml = fieldRun(fieldStart + "<w:instrText>IF </w:instrText>") + bodyNumber("PAGE", false, "9") +
    fieldRun('<w:instrText> = 1 "Yes" "No"</w:instrText>' + separator + "<w:t>Yes</w:t>" + fieldEnd);
  expect((await convert(bodyFields(xml) + section(""), {})).pages.map(pageText)).toEqual(["Yes"]);
});

it.each([false, true])("measures the displayed Roman field before placing the next paragraph (table=%s)", async table => {
  const title = (value: string) => '<w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>' + value + "</w:t></w:r>";
  const read = async (number: string) => {
    const item = bodyFields(fieldRun("<w:t>Page </w:t>") + number + fieldRun("<w:t> End</w:t>"));
    const block = table ? pageTable("<w:tr><w:tc>" + item + "</w:tc></w:tr>").replace('w:w="4600"', 'w:w="1600"')
      : item.replace("</w:pPr>", '<w:ind w:right="4000"/></w:pPr>');
    const { pages } = await convert(block + paragraph("End") + section('<w:pgNumType w:start="28" w:fmt="upperRoman"/>'), {});
    return pages[0].elements.map(e => e.bounds);
  };
  const control = await read(title("XXVIII"));
  expect(control.at(-1)!.y).toBeGreaterThan(40);
  expect(await read('<w:fldSimple w:instr="PAGE">' + title("1") + "</w:fldSimple>")).toEqual(control);
});

it("preserves literal text surrounding two fields in the same run on subsequent sheets", async () => {
  const code = (name: string) => fieldStart + "<w:instrText>" + name + "</w:instrText>" + separator + "<w:t>99</w:t>" + fieldEnd;
  const item = bodyFields(fieldRun("<w:t>(</w:t>" + code("PAGE") + "<w:t>/</w:t>" + code("NUMPAGES") + "<w:t>)</w:t>"));
  const { pages, xml } = await convert(item.repeat(73) + section(""), {});
  expect(pages).toHaveLength(10);
  expect(pages.map(pageText)).toEqual(pages.map((_, i) => ("(" + (i + 1) + "/10)").repeat(i === 9 ? 1 : 8)));
  expect(xml).not.toContain("f2wPageField");
});

async function numberedHeader(format: string, start: number, rowHeight = 110, headerHeight = "", tabTwips?: number) {
  const style = '<w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:b/><w:sz w:val="32"/></w:rPr>';
  const label = (s: string) => '<w:r>' + style + '<w:t xml:space="preserve">' + s + '</w:t></w:r>';
  const field = '<w:fldSimple w:instr="PAGE">' + label("88") + '</w:fldSimple>';
  const heading = tabTwips ? bodyFields(field + fieldRun("<w:tab/>") + label("Page"))
    .replace("<w:pPr>", '<w:pPr><w:tabs><w:tab w:val="left" w:pos="' + tabTwips + '"/></w:tabs>') :
    bodyFields(label("Page ") + field);
  const row = (properties: string, contents: string) => '<w:tr><w:trPr><w:cantSplit/>' + properties +
    '</w:trPr><w:tc>' + contents + '</w:tc></w:tr>';
  const rows = Array.from({ length: rowHeight === 110 ? 4 : 8 }, (_, i) =>
    row('<w:trHeight w:hRule="exact" w:val="' + rowHeight * 20 + '"/>', paragraph("R" + (i + 1))));
  const table = '<w:tbl><w:tblPr><w:tblCellMar><w:left w:type="dxa" w:w="0"/><w:right w:type="dxa" w:w="0"/>' +
    '</w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="' + (tabTwips ? 2080 : 1240) + '"/></w:tblGrid>' +
    row("<w:tblHeader/>" + headerHeight, heading) + rows.join("") + "</w:tbl>";
  const props = '<w:pgNumType w:start="' + start + '" w:fmt="' + format + '"/>';
  return convert(table + paragraph("End") + section(props).replace('w:h="4000"', 'w:h="4600"'), {});
}

it.each([
  ["decimal", 8, "", [20, 20, 40, 40]],
  ["upperRoman", 7, "", [40, 40, 40, 20]],
  ["decimal", 8, '<w:trHeight w:hRule="atLeast" w:val="600"/>', [30, 30, 40, 40]],
  ["decimal", 8, '<w:trHeight w:hRule="exact" w:val="1000"/>', [50, 50, 50, 50]],
] as const)("remeasures repeated %s fields starting at %i with row height '%s'", async (format, start, height, expected) => {
  const { pages } = await numberedHeader(format, start, 110, height);
  expect(pages.map(p => p.elements[0].tableData!.rowHeightsPt![0])).toEqual(expected);
  expect(pages.map(p => p.elements[0].tableData!.cells[0][0].heightPt)).toEqual(expected);
  expect(pages.at(-1)!.elements.at(-1)!.bounds.y).toBe(130 + expected[3]);
});

it.each([
  ["decimal", 8, 1280, [5440, 5440, 4480, 4480]],
  ["upperRoman", 7, 1280, [3520, 2559, 4480, 5440]],
  // VII and VIII pass 25pt and advance to 36pt and 72pt. IX and X still fit.
  ["upperRoman", 7, 500, [720, 3359, 580, 1540]],
] as const)("measures tabs following a repeated %s PAGE field at %i with stop %i", async (format, start, stop, widths) => {
  const { pages, xml } = await numberedHeader(format, start, 110, "", stop);
  expect(Array.from(xml.matchAll(/<hp:tab width="(\d+)"/g), m => Number(m[1]))).toEqual(widths);
  // At 72pt the four 9.6pt letters of "Page" exceed this 104pt cell.
  const heights = stop === 500 ? [20, 40, 20, 20] : [20, 20, 20, 20];
  expect(pages.map(p => p.elements[0].tableData!.rowHeightsPt![0])).toEqual(heights);
  expect(pages.at(-1)!.elements.at(-1)!.bounds.y).toBe(150);
});

it("uses the new heading height when fitting body rows and advancing to the next sheet", async () => {
  const { pages } = await numberedHeader("decimal", 8, 80);
  expect(pages.map(pageText)).toEqual([
    "Page 8R1R2", "Page 9R3R4", "Page 10R5", "Page 11R6", "Page 12R7", "Page 13R8End",
  ]);
});

it.each([
  [60, "Caption", false],
  [60, "", false],
  [60.05, "Caption", false],
  [79.95, "Caption", false],
  [80, "Caption", true],
  [80, "", true],
] as const)("checks the table minimum on the %spt destination before moving '%s'", async (height, label, move) => {
  // The 40pt first page can hold the heading alone. A taller page can
  // start the table with both rows, so moving the caption needs 80pt.
  const refs = reference("headerFirst", "first") + reference("headerEven", "even") + reference("header") + "<w:titlePg/>";
  const keep = paragraph(label).replace("<w:pPr>", "<w:pPr><w:keepNext/>");
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="5600"/></w:tblGrid>' +
    "<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr><w:tc>" + paragraph("Head") + "</w:tc></w:tr>" +
    "<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc>" + paragraph("Row", 40) + "</w:tc></w:tr></w:tbl>";
  const { pages, xml } = await convert(paragraph("Prior") + keep + table + section(refs), {
    headerFirst: paragraph("First", 130), headerEven: paragraph("Even", 170 - height), header: paragraph("Default", 90),
  }, true);
  expect(pages).toHaveLength(2);
  const top = 180 - height;
  expect(pages.map(p => bodyOf(p).map(b => b.bounds.y))).toEqual([
    label && !move ? [140, 160] : [140], label && move ? [top, top + 20] : [top + (move ? 20 : 0)],
  ]);
  expect(bodyOf(pages[1]).at(-1)!.tableData!.rowHeightsPt).toEqual([20, 40]);
  expect(xml.match(/pageBreak="1"/g)).toHaveLength(1);
  expect(xml.match(/<hp:t>Row<\/hp:t>/g)).toHaveLength(1);
});

it.each([
  [1, 0, "Caption", 100, true],
  [1, -1, "Caption", 99.95, false],
  [1, 0, "", 100, true],
  [2, 0, "Caption", 120, true],
  [2, 1, "Caption", 120, true],
  [2, -1, "Caption", 119.95, false],
] as const)("starts %s heading rows with the first body row across a %s twip change (%s, %spt)",
  async (heads, gap, label, next, move) => {
    const refs = reference("headerFirst", "first") + reference("header") + "<w:titlePg/>";
    const row = (name: string, h: number) => "<w:tr><w:trPr><w:cantSplit/>" + (h === 20 ? "<w:tblHeader/>" : "") +
      "</w:trPr><w:tc>" + paragraph(name, h) + "</w:tc></w:tr>";
    const table = '<w:tbl><w:tblGrid><w:gridCol w:w="5600"/></w:tblGrid>' + row("Head", 20) +
      (heads === 2 ? row("Subhead", 20) : "") + row("Row", 60) + "</w:tbl>";
    const intro = paragraph("Prior", 20 + gap / 20) + paragraph(label).replace("<w:pPr>", "<w:pPr><w:keepNext/>");
    const { pages, xml } = await convert(intro + table + section(refs), {
      headerFirst: paragraph("First", 130 - 20 * heads), header: paragraph("Default", 170 - next),
    });
    expect(pages).toHaveLength(2);
    expect(bodyOf(pages[0]).map(e => e.textRuns?.[0]?.text ?? e.type)).toEqual(move ? ["Prior"] : ["Prior", "Caption"]);
    const last = bodyOf(pages[1]).at(-1)!;
    expect(last.bounds.y).toBeCloseTo(180 - next + (move ? 20 : 0));
    expect(last.tableData!.rowHeightsPt).toEqual(heads === 1 ? [20, 60] : [20, 20, 60]);
    expect(xml.match(/<hp:t>Head<\/hp:t>/g)).toHaveLength(1);
  });

it("avoids a heading-only start without moving a table off an empty first page", async () => {
  const props = section(reference("headerFirst", "first") + reference("header") + "<w:titlePg/>");
  const table = "<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>" + paragraph("Head") +
    "</w:tc></w:tr><w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc>" + paragraph("Row", 40) + "</w:tc></w:tr></w:tbl>";
  const stories = { headerFirst: paragraph("First", 130), header: paragraph("Later", 110) };
  const rows = async (prefix: string, header = stories.header) => (await convert(prefix + table + props, { ...stories, header }))
    .pages.map(p => bodyOf(p).flatMap(e => e.tableData?.rowHeightsPt ?? []));
  expect(await rows("")).toEqual([[20], [20, 40]]);
  expect(await rows(paragraph("Prior"), paragraph("Later", 110.05))).toEqual([[20], [40]]);
  expect(await rows(paragraph("Prior"))).toEqual([[], [20, 40]]);
});

const longTableLabels = Array.from({ length: 8 }, (_, i) => "Line" + i);
const longTableBreak = "</w:t><w:br/><w:t>";

async function longRunningRow(content: string, first: number, even: number, caption = true, starter = false) {
  const refs = reference("headerFirst", "first") + reference("headerEven", "even") + reference("header") + "<w:titlePg/>";
  const keep = paragraph("Caption").replace("<w:pPr>", "<w:pPr><w:keepNext/>");
  const table = '<w:tbl><w:tblGrid><w:gridCol w:w="5600"/></w:tblGrid>' +
    "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>" + paragraph("Head") + "</w:tc></w:tr>" +
    (starter ? "<w:tr><w:tc>" + paragraph("Starter") + "</w:tc></w:tr>" : "") +
    "<w:tr><w:tc>" + content + "</w:tc></w:tr></w:tbl>";
  const intro = starter ? "" : paragraph("Prior") + (caption ? keep : "");
  const { pages, xml } = await convert(intro + table + section(refs), {
    headerFirst: paragraph("First", 170 - first), headerEven: paragraph("Even", 170 - even),
    header: paragraph("Later", 70),
  }, true);
  expect(xml.match(/Line\d/g)).toEqual(longTableLabels);
  return pages.map(page => bodyOf(page).flatMap(e => e.tableData?.cells.flat().flatMap(c =>
    c.textRuns.flatMap(r => r.text.match(/Line\d/g) ?? [])) ?? []));
}

it.each([false, true])("places a first slice with its caption and header (manual breaks %s)", async manual => {
  const content = manual ? paragraph(longTableLabels.join(longTableBreak)) : longTableLabels.map(s => paragraph(s)).join("");
  const items = await longRunningRow(content, 100, 80);
  expect(items.map(row => row.length)).toEqual([2, 3, 3]);
  expect(items.flat()).toEqual(longTableLabels);
});

it.each([-1, 0, 1])("keeps the initial two lines together at a %i twip page boundary", async delta => {
  const lines = paragraph(longTableLabels.join(longTableBreak)).replace('w:widowControl w:val="0"', 'w:widowControl w:val="1"');
  const items = await longRunningRow(lines, 100 + delta / 20, 120);
  expect(items[0]).toEqual(delta < 0 ? [] : longTableLabels.slice(0, 2));
  expect(items.flat()).toEqual(longTableLabels);
});

it("does not shorten an intact first paragraph to fit the space before a tall row", async () => {
  const content = paragraph(longTableLabels.slice(0, 4).join(longTableBreak)) +
    longTableLabels.slice(4).map(s => paragraph(s)).join("");
  const items = await longRunningRow(content, 100, 120, false);
  expect(items[0]).toEqual([]);
  expect(items[1]).toEqual(longTableLabels.slice(0, 5));
});

it("keeps two headings with a split row after moving the caption to a taller sheet", async () => {
  const refs = reference("headerFirst", "first") + reference("headerEven", "even") + reference("header") + "<w:titlePg/>";
  const intro = paragraph("Prior") + paragraph("Caption").replace("<w:pPr>", "<w:pPr><w:keepNext/>").repeat(2);
  const heading = "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>" + paragraph("Header") + "</w:tc></w:tr>";
  const lines = paragraph(longTableLabels.join(longTableBreak)).replace('w:widowControl w:val="0"', 'w:widowControl w:val="1"');
  const table = "<w:tbl>" + heading.repeat(2) + "<w:tr><w:tc>" + lines + "</w:tc></w:tr></w:tbl>";
  const { pages } = await convert(intro + table + section(refs), {
    headerFirst: paragraph("First", 30.05), headerEven: paragraph("Even", 10), header: paragraph("Later", 30),
  }, true);
  expect(pages.map(p => bodyOf(p).flatMap(e => e.tableData?.rowHeightsPt ?? []))).toEqual([
    [], [20, 20, 80], [20, 20, 80],
  ]);
});

it.each([false, true])("uses space below ordinary rows before a long cell (manual breaks %s)", async manual => {
  const content = manual ? paragraph(longTableLabels.join(longTableBreak)) : longTableLabels.map(s => paragraph(s)).join("");
  const items = await longRunningRow(content, 100, 80, false, true);
  expect(items.map(row => row.length)).toEqual([3, 3, 2]);
  expect(items.flat()).toEqual(longTableLabels);
});

it("does not start a tall row under an ordinary row with a single orphan line", async () => {
  const lines = paragraph(longTableLabels.join(longTableBreak)).replace('w:widowControl w:val="0"', 'w:widowControl w:val="1"');
  const items = await longRunningRow(lines, 60, 100, false, true);
  expect(items.map(row => row.length)).toEqual([0, 4, 4]);
});

it.each([
  { bands: [2, 5, 2], first: 1, expected: [1, 5] },
  { bands: [4, 2, 4], first: 3, expected: [4, 2] },
  { bands: [4, 2, 5], first: 5, expected: [4, 1, 5] },
  { bands: [4, 4, 2], first: 7, expected: [4, 4, 2] },
  { bands: [2, 2, 5], first: 1, expected: [0, 1, 5] },
  { bands: [4, 4, 2], first: 3, expected: [0, 4, 2] },
])("fits keepNext under the following page's running area ($expected)", async ({ bands, first, expected }) => {
  const refs = reference("headerFirst", "first") + reference("headerEven", "even") + reference("header") + "<w:titlePg/>";
  const lines = Array.from({ length: expected.reduce((a, b) => a + b, 0) }, (_, i) => "Line" + i);
  const content = lines.map((s, i) => i === first || i === first + 1
    ? paragraph(s).replace("<w:pPr>", "<w:pPr><w:keepNext/>") : paragraph(s)).join("");
  const prior = expected[0] ? "" : paragraph("Prior", 20 * (bands[0] + 1));
  const table = "<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>" + paragraph("Head") +
    "</w:tc></w:tr><w:tr><w:tc>" + content + "</w:tc></w:tr></w:tbl>";
  const [headerFirst, headerEven, header] = bands.map(n => paragraph("Band", 150 - 20 * n));
  const { pages, xml } = await convert(prior + table + section(refs), { headerFirst, headerEven, header }, true);
  expect(xml.match(/Line\d+/g)).toEqual(lines);
  const rows = pages.map(page => bodyOf(page).flatMap(e => e.tableData?.rowHeightsPt ?? []));
  expect(rows).toEqual(expected.map(n => n ? [20, 20 * n] : []));
});
