import JSZip from "jszip";
import { expect, it } from "vitest";
import type { FigmaNode } from "../src/parser/types.js";
import { FigmaCanvasParser } from "../src/canvas/parser/figmaCanvasParser.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

function label(id: string, x: number): FigmaNode {
  return {
    id, name: "Label " + id, type: "TEXT", characters: "Page " + id,
    absoluteBoundingBox: { x, y: 0, width: 400, height: 100 }, style: { fontSize: 14 },
  };
}

const first: FigmaNode = {
  id: "2:1", name: "First", type: "FRAME", absoluteBoundingBox: { x: 500, y: 0, width: 400, height: 600 },
  children: [label("2:2", 500)],
};
const nodes = { "2:1": { document: first }, "1:1": label("1:1", 10), "3:1": { document: label("3:1", 0) } };

it("exports each nodes entry in response order with its own page and editable text", async () => {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma({ name: "Packet", nodes }, { format: "both", scalePolicy: "css-96dpi" });
  expect(direct.canvasDocument.title).toBe("Packet");
  expect(direct.canvasDocument.pages.map(p => [p.pageNumber, p.frameId, p.bounds.height]))
    .toEqual([[1, "2:1", 450], [2, "1:1", 75], [3, "3:1", 75]]);
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  expect(via.stats.pageCount).toBe(3);
  for (const result of [direct, via]) {
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/Page \d:\d/g)).toEqual(["Page 2:2", "Page 1:1", "Page 3:1"]);
    expect(section.match(/pageBreak="1"/g)).toHaveLength(2);
  }
});

it("skips missing entries without dropping later nodes and reports the skipped count", () => {
  const result = new FigmaCanvasParser().parse({ nodes: { "8:1": null, ...nodes, "9:1": { document: null } } });
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1", "1:1", "3:1"]);
  expect(result.diagnostics.warnings).toContainEqual(expect.stringMatching(/2 invalid/i));
});

it("applies selectedFrameIds to nodes before emitting pages", () => {
  const result = new FigmaCanvasParser({ selectedFrameIds: ["3:1", "1:1"] }).parse({ nodes });
  expect(result.pages.map(p => p.frameId)).toEqual(["1:1", "3:1"]);
  expect(result.title).toBe("Label 1:1");
});

it("does not substitute an unrelated document for an empty selection", () => {
  expect(() => new FigmaCanvasParser({ selectedFrameIds: ["missing"] }).parse({ nodes })).toThrow(/selected/i);
  expect(() => new FigmaCanvasParser().parse({ nodes: { "8:1": null } })).toThrow(/Invalid Figma JSON/);
});

it("keeps existing single-document precedence when a snapshot also contains nodes", () => {
  const result = new FigmaCanvasParser().parse({ document: first, nodes });
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1"]);
});

it("retains an explicitly selected frame inside a returned canvas without exporting its siblings", () => {
  const other = { ...first, id: "5:1", children: [label("5:2", 500)] };
  const canvas = { id: "0:1", type: "CANVAS", name: "Sheet", children: [first, other] };
  const result = new FigmaCanvasParser({ selectedFrameIds: ["5:1"] })
    .parse({ nodes: { "0:1": { document: canvas }, "3:1": nodes["3:1"] } });
  expect(result.pages.map(p => p.frameId)).toEqual(["5:1"]);
});
