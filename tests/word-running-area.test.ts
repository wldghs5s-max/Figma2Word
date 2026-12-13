import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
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
  return { pages: result.canvasDocument.pages, xml: await out.file("Contents/section0.xml")!.async("string") };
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
