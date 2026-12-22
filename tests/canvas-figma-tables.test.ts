import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { detectSemanticTable } from "../src/canvas/parser/semanticTableDetector.js";
import type { FigmaNode } from "../src/parser/types.js";
import {
  createBusinessDataTableFixture, createComplexDesignSystemHoldoutFixture, createTableWithRowColSpanFixture,
  createTallRowsDesktopTableFixture,
} from "./fixtures/generalization/figmaFixtures.js";

async function tables(input: FigmaNode) {
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertFigma(input, { format: "both" });
  const via = await pipeline.convertDocxToHwpx(direct.docxBuffer!);
  return Promise.all([direct, via].map(async result => {
    const elements = result.canvasDocument.pages[0].elements;
    const grid = elements.find(e => e.tableData)!;
    const zip = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await zip.file("Contents/section0.xml")!.async("string");
    const tableXml = section.match(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/)![0];
    return { elements, bounds: grid.bounds, data: grid.tableData!, tableXml };
  }));
}

it("keeps the painted frame behind an inset table and sizes the editable grid to its cells", async () => {
  const input = createBusinessDataTableFixture();
  const container = input.children![0];
  // Leave 16 px to the left, 12 above and extra space on the right and bottom.
  container.absoluteBoundingBox = { x: 34, y: 38, width: 740, height: 200 };
  const paths = await tables(input);
  expect(paths[0].elements.find(e => e.id === container.id + "_background")?.bounds)
    .toEqual({ x: 25.5, y: 28.5, width: 555, height: 150 });
  for (const { bounds, data, tableXml } of paths) {
    expect(bounds).toEqual({ x: 37.5, y: 37.5, width: 525, height: 120 });
    expect(data.colWidthsPt).toEqual([131.25, 131.25, 131.25, 131.25]);
    expect(data.cells[2][1]).toMatchObject({ colSpan: 2, widthPt: 262.5 });
    expect(tableXml).toMatch(/<hp:sz width="52500"[^>]*height="12000"/);
    expect(tableXml).toContain('<hp:cellSz width="26250" height="3000"');
  }
});

it.each([
  ["trailing space", createComplexDesignSystemHoldoutFixture, 600, 60],
  ["fractional rows", createTallRowsDesktopTableFixture, 675, 236.25],
] as const)("matches the stored table size to every track in %s", async (_case, fixture, width, height) => {
  for (const { bounds, data, tableXml } of await tables(fixture())) {
    expect(bounds).toMatchObject({ width, height });
    expect(data.colWidthsPt.reduce((a, b) => a + b, 0)).toBe(width);
    expect(data.rowHeightsPt!.reduce((a, b) => a + b, 0)).toBe(height);
    expect(tableXml).toContain('height="' + height * 100 + '"');
  }
});

it("rounds shared Figma edges only once across both kinds of merged cell", () => {
  const input = createTableWithRowColSpanFixture();
  const result = detectSemanticTable(input.children![0], 0.61323, 0.7005, input.absoluteBoundingBox!);
  const grid = result.tableData!;
  expect(grid.colWidthsPt).toEqual([122.65, 122.64, 122.65]);
  expect(grid.rowHeightsPt).toEqual([35.03, 35.02, 35.03]);
  expect(grid.cells[0][0]).toMatchObject({ rowSpan: 2, heightPt: 70.05 });
  expect(grid.cells[0][1]).toMatchObject({ colSpan: 2, widthPt: 245.29 });
  expect(result.bounds).toMatchObject({ width: 367.94, height: 105.08 });
});

function gappedTable() {
  const input = createBusinessDataTableFixture();
  const rows = input.children![0].children!;
  for (const row of rows) {
    Object.assign(row, { paddingLeft: 16, paddingRight: 8, itemSpacing: 12 });
    for (const cell of row.children!) {
      const b = cell.absoluteBoundingBox!;
      const column = (b.x - 50) / 175;
      const span = b.width / 175;
      b.x = 66 + column * 172;
      b.width = span * 172 - 12;
    }
  }
  Object.assign(rows[1].children![0], { layoutMode: "HORIZONTAL", paddingLeft: 2, paddingRight: 4 });
  return input;
}

it("shares auto-layout gaps between columns without moving content on either HWPX route", async () => {
  for (const { bounds, data, tableXml } of await tables(gappedTable())) {
    expect(bounds).toEqual({ x: 37.5, y: 37.5, width: 525, height: 120 });
    expect(data.colWidthsPt).toEqual([136.5, 129, 129, 130.5]);
    expect(data.cells[1][0].innerPaddingPt).toMatchObject({ left: 13.5, right: 7.5 });
    expect(data.cells[2][1]).toMatchObject({ colSpan: 2, widthPt: 258, innerPaddingPt: { left: 4.5, right: 4.5 } });
    expect(data.cells[3][3].innerPaddingPt).toMatchObject({ left: 4.5, right: 6 });
    expect(tableXml).toContain('<hp:cellMargin left="1350" right="750"');
    expect(tableXml).toContain('<hp:cellSz width="25800"');
  }
});

it("does not infer a padded grid from a single misleading row", () => {
  const input = gappedTable();
  const table = input.children![0];
  table.children![3].children![2].absoluteBoundingBox!.x += 10;
  const data = detectSemanticTable(table, 0.75, 0.75, input.absoluteBoundingBox!).tableData!;
  expect(data.colWidthsPt).toEqual([120, 120, 120, 120]);
  expect(data.cells[0][0].innerPaddingPt).toBeUndefined();
});

it("rounds source edges once even with fractional scale and an inset row", () => {
  const input = gappedTable();
  const table = input.children![0];
  table.absoluteBoundingBox = { x: 36, y: 50, width: 731, height: 160 };
  const scale = 0.61323;
  const grid = detectSemanticTable(table, scale, 0.75, input.absoluteBoundingBox!);
  expect(grid.bounds?.x).toBe(30.66);
  expect(grid.bounds?.width).toBe(429.26);
  const row = grid.tableData!.cells[0];
  let x = 0;
  for (const [index, cell] of row.entries()) {
    const left = (16 + 172 * index) * scale;
    expect(x + cell.innerPaddingPt!.left!).toBeCloseTo(left, 2);
    x += cell.widthPt;
    expect(x - cell.innerPaddingPt!.right!).toBeCloseTo(left + 160 * scale, 2);
  }
});
