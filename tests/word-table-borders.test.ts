import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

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
