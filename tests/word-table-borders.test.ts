import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const edge = (side: string, color: string, val = "single", size = 8) =>
  `<w:${side} w:val="${val}" w:sz="${size}" w:color="${color}"/>`;
const grid = (s: string) => "<w:tblBorders>" + s + "</w:tblBorders>";
const cell = (s = "") => "<w:tc><w:tcPr>" + s + "</w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>";
const row = (...cells: string[]) => "<w:tr>" + cells.join("") + "</w:tr>";
const overrides = (s: string) => "<w:tcBorders>" + s + "</w:tcBorders>";

async function exportGrid(props: string, rows: string, styles?: string) {
  const input = new JSZip().file("word/document.xml", "<w:document><w:body><w:tbl><w:tblPr>" + props +
    "</w:tblPr>" + rows + "</w:tbl></w:body></w:document>");
  if (styles) input.file("word/styles.xml", "<w:styles>" + styles + "</w:styles>");
  const result = await new CanvasPipeline().convertDocxToHwpx(await input.generateAsync({ type: "nodebuffer" }));
  const cells = result.canvasDocument.pages[0].elements[0].tableData!.cells.flat();
  const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const refs = new Map([...header.matchAll(/<hh:borderFill\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/hh:borderFill>/g)]
    .map(m => [m[1], m[2]]));
  const formats = [...section.matchAll(/<hp:tc\b[^>]*\bborderFillIDRef="(\d+)"/g)].map(m => refs.get(m[1])!);
  return { cells, formats, section };
}

it("maps outer and inner Word grid edges to the individual HWPX cell style references", async () => {
  const props = grid(edge("top", "1647BC", "single", 24) + edge("bottom", "008046", "single", 16) +
    edge("left", "A05619") + edge("right", "A05619") + edge("insideH", "BE2052", "dashed", 12) +
    edge("insideV", "000000", "nil"));
  const { formats } = await exportGrid(props, row(cell(), cell()).repeat(2));
  expect(formats).toHaveLength(4);
  expect(formats[0]).toContain('<hh:topBorder type="SOLID" width="1.0 mm" color="#1647BC"/>');
  expect(formats[0]).toContain('<hh:rightBorder type="NONE"');
  expect(formats[1]).toContain('<hh:leftBorder type="NONE"');
  expect(formats[1]).toContain('<hh:rightBorder type="SOLID" width="0.4 mm" color="#A05619"/>');
  expect(formats[2]).toContain('<hh:topBorder type="DASH" width="0.5 mm" color="#BE2052"/>');
  expect(formats[3]).toContain('<hh:bottomBorder type="SOLID" width="0.7 mm" color="#008046"/>');
});

it("keeps a borderless layout table editable without adding a grey grid, including omitted columns", async () => {
  const { formats, section } = await exportGrid("", row(cell(), cell()) +
    row('<w:trPr><w:gridBefore w:val="1"/></w:trPr>', cell()));
  expect(section).toContain('editable="1"');
  expect(formats).toHaveLength(4);
  for (const f of formats) expect(f.match(/<hh:\w+Border type="NONE"/g)).toHaveLength(4);
});

it("merges inherited style sides and propagates direct overrides to matching neighbours", async () => {
  const styles = '<w:style w:type="table" w:styleId="Base"><w:tblPr>' +
    grid(edge("top", "102030") + edge("insideH", "445566") + edge("insideV", "112233")) +
    '</w:tblPr></w:style><w:style w:type="table" w:styleId="Derived"><w:basedOn w:val="Base"/>' +
    '<w:tblPr>' + grid(edge("bottom", "334455")) + '</w:tblPr>' +
    '<w:tblStylePr w:type="firstRow"><w:tcPr>' + overrides(edge("bottom", "123456", "dotted")) +
    '</w:tcPr></w:tblStylePr></w:style>';
  const { cells, formats } = await exportGrid('<w:tblStyle w:val="Derived"/><w:tblLook w:firstRow="1"/>',
    row(cell(), cell(overrides(edge("start", "000000", "nil")))) + row(cell(), cell()), styles);
  expect(cells[0].borders?.top.color).toBe("#102030");
  expect(cells[0].borders?.right.style).toBe("NONE");
  expect(cells[1].borders?.left.style).toBe("NONE");
  expect(cells[3].borders?.bottom.color).toBe("#334455");
  expect(formats[2]).toContain('<hh:topBorder type="DOT" width="0.4 mm" color="#123456"/>');
});

it("uses the bottom of the last continuation row on a merged two-by-two cell", async () => {
  const span = '<w:gridSpan w:val="2"/>';
  const { cells, formats } = await exportGrid(grid(edge("insideH", "FF0000") + edge("right", "AABBCC")),
    row(cell(span + '<w:vMerge w:val="restart"/>')) +
    row(cell(span + '<w:vMerge/>' + overrides(edge("bottom", "103254")))));
  expect(cells).toHaveLength(1);
  expect(cells[0]).toMatchObject({ colSpan: 2, rowSpan: 2 });
  expect(formats[0]).toContain('color="#103254"');
  expect(formats[0]).toContain('color="#AABBCC"');
  expect(formats[0]).not.toContain("#FF0000");
});

const red = (side: string) => edge(side, "A81522", "double", 16);
const frame = edge("top", "1847B1", "double", 16) + edge("bottom", "247930", "double", 16);

async function pageGrids(props: string, cellRules: (row: number, col: number) => string, {
  height = 430, count = 18, columns = 1, repeat = false, fixed = false, longLabel = false,
} = {}) {
  const makeCell = (r: number, c: number) => {
    const rules = cellRules(r, c);
    const extra = longLabel && rules.includes("restart") ? "</w:t><w:br/><w:t>Second line" : "";
    return cell(rules).replace("<w:p>", '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="400"/></w:pPr>')
      .replace(">A<", ">Row " + r + extra + "<");
  };
  const rows = Array.from({ length: count }, (_, r) => row(
    "<w:trPr>" + (repeat && !r ? "<w:tblHeader/>" : "") +
    (fixed ? '<w:trHeight w:hRule="exact" w:val="520"/>' : "") + "</w:trPr>",
    ...Array.from({ length: columns }, (_, c) => makeCell(r, c))
  )).join("");
  const body = "<w:document><w:body><w:tbl><w:tblPr>" + grid(props) + "</w:tblPr>" + rows +
    '</w:tbl><w:sectPr><w:pgSz w:w="8400" w:h="' + (height + 60) * 20 + '"/>' +
    '<w:pgMar w:top="600" w:bottom="600" w:left="600" w:right="600"/></w:sectPr></w:body></w:document>';
  const pipe = new CanvasPipeline();
  const input = await new JSZip().file("word/document.xml", body).generateAsync({ type: "nodebuffer" });
  const direct = await pipe.convertDocxToHwpx(input);
  const via = await pipe.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument));
  return [direct, via].map(result => result.canvasDocument.pages.map(p => p.elements[0].tableData!));
}

it("keeps cell-specific top and bottom rules on their own side of a page break", async () => {
  for (const tables of await pageGrids("", (_, c) => overrides(red(c ? "top" : "bottom")), { columns: 2 })) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 2]);
    const last = tables[0].cells.at(-1)!;
    const first = tables[1].cells[0];
    expect(last.map(c => c.borders!.bottom.widthPt)).toEqual([6, 0]);
    expect(first.map(c => c.borders!.top.widthPt)).toEqual([0, 6]);
    expect(first.map(c => c.borders!.bottom.widthPt)).toEqual([6, 6]);
  }
});

it("replaces insideH with the outer frame at both ends of each printed table", async () => {
  for (const tables of await pageGrids(frame + red("insideH"), () => "", { count: 34 })) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 16, 2]);
    for (const t of tables) {
      expect(t.cells[0][0].borders!.top.color).toBe("#1847B1");
      expect(t.cells[1][0].borders!.top.color).toBe("#A81522");
      expect(t.cells.at(-1)![0].borders!.bottom.color).toBe("#247930");
    }
  }
});

it("reconciles the repeated header with its new neighbour instead of the previous page", async () => {
  const routes = await pageGrids("", r => overrides(r ? red("bottom") : edge("bottom", "247930", "double", 16)),
    { repeat: true });
  for (const tables of routes) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 3]);
    expect(tables[1].cells.map(row => row[0].textRuns[0].text)).toEqual(["Row 0", "Row 16", "Row 17"]);
    expect(tables[1].cells[1][0].borders!.top.color).toBe("#247930");
    expect(tables[0].cells.at(-1)![0].borders!.bottom.color).toBe("#A81522");
  }
});

it("fits whole outer strokes and drops insideH at the page limit before choosing the last row", async () => {
  for (const tables of await pageGrids(frame, () => "", { count: 24 })) {
    expect(tables.map(t => t.rowCount)).toEqual([20, 4]);
  }
  for (const tables of await pageGrids(red("insideH"), () => "", { height: 410 })) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 2]);
    expect(tables[1].rowHeightsPt).toEqual([23, 23]);
    expect(tables[1].cells[0][0].heightPt).toBe(23);
  }
});

it("includes the original top stroke in exact heights even when a page break removes that stroke", async () => {
  for (const tables of await pageGrids("", () => overrides(red("bottom")), { fixed: true, height: 419 })) {
    expect(tables.map(t => t.rowCount)).toEqual([15, 3]);
    expect(tables[0].rowHeightsPt!.slice(0, 2)).toEqual([29, 26]);
    expect(tables[1].rowHeightsPt).toEqual([23, 26, 26]);
    expect(tables[1].cells[0][0].borders!.top.style).toBe("NONE");
  }
});

it("uses a blank continuation with the page frame when a short merged label fits above the break", async () => {
  const routes = await pageGrids(frame + red("insideH"), (r, c) =>
    c || r < 15 || r > 16 ? "" : r === 15 ? '<w:vMerge w:val="restart"/><w:shd w:fill="FDEABE"/>' : '<w:vMerge/>',
    { columns: 2 });
  for (const tables of routes) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 2]);
    expect(tables[0].cells[15][0].textRuns[0].text).toBe("Row 15");
    const merged = tables[1].cells[0][0];
    expect(merged.textRuns.map(r => r.text).join("")).toBe("");
    expect(merged.backgroundColor).toBe("#FDEABE");
    expect(merged.heightPt).toBe(26);
    expect(merged.borders!.top.color).toBe("#1847B1");
    expect(merged.borders!.bottom.color).toBe("#A81522");
    expect(tables[0].cells.at(-1)![0].borders!.bottom.color).toBe("#247930");
  }
});

it("clips a long vertical merge to each page and never repeats its label with the headers", async () => {
  const routes = await pageGrids(frame + red("insideH"), (r, c) =>
    c || r < 12 || r > 33 ? "" : r === 12 ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>',
    { columns: 2, repeat: true, count: 36 });
  for (const tables of routes) {
    expect(tables.map(t => t.rowCount)).toEqual([16, 16, 6]);
    expect(tables.map((t, i) => t.cells[i ? 1 : 12][0].rowSpan)).toEqual([4, 15, 3]);
    expect(tables.map(t => t.cells[0][1].textRuns[0].text)).toEqual(["Row 0", "Row 0", "Row 0"]);
    expect(tables.flatMap(t => t.cells.flat()).flatMap(c => c.textRuns).filter(r => r.text === "Row 12")).toHaveLength(2);
    expect(tables[2].cells[1][0].borders!.bottom.color).toBe("#A81522");
  }
});

it("keeps a multi-line label together if its content exceeds the first row", async () => {
  const routes = await pageGrids(frame + red("insideH"), (r, c) =>
    c || r < 15 || r > 16 ? "" : r === 15 ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>',
    { columns: 2, longLabel: true });
  for (const tables of routes) {
    expect(tables.map(t => t.rowCount)).toEqual([15, 3]);
    const merged = tables[1].cells[0][0];
    expect(merged.rowSpan).toBe(2);
    expect(merged.textRuns.map(r => r.text).join("")).toContain("Second line");
  }
});

it("reserves a merged cell's top and bottom strokes on the rows they actually touch", async () => {
  const pair = (r: number, c: number) => c ? "" : r % 2
    ? '<w:vMerge/>' + overrides(red("bottom"))
    : '<w:vMerge w:val="restart"/>' + overrides(red("top"));
  for (const fixed of [true, false]) {
    for (const [table] of await pageGrids("", pair, { columns: 2, fixed, count: 4 })) {
      expect(table.rowHeightsPt).toEqual(fixed ? [23, 29, 23, 29] : [23, 23, 23, 23]);
      expect(table.cells[2][0].heightPt).toBe(fixed ? 52 : 46);
    }
  }
});
