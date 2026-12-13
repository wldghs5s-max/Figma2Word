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
