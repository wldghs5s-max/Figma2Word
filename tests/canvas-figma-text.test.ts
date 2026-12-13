import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import type { FigmaNode } from "../src/parser/types.js";

async function exportLabel(align: "LEFT" | "CENTER" | "RIGHT", start: number, width: number, clipped = false) {
  const label: FigmaNode = {
    id: "label", name: "Label", type: "TEXT", characters: "점검 Report", visible: true,
    style: { fontSize: 12, textAlignHorizontal: align }, textAutoResize: "WIDTH_AND_HEIGHT",
    absoluteBoundingBox: { x: start, y: 80, width, height: 16 },
  };
  const input: FigmaNode = {
    id: "page", type: "FRAME", name: "Page", visible: true,
    absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 300 },
    children: clipped ? [{
      id: "clip", type: "FRAME", name: "Parent", visible: true, clipsContent: true,
      absoluteBoundingBox: { x: 100, y: 60, width: 200, height: 80 }, children: [label],
    }] : [label],
  };
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma(input, { format: "both" });
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  const bounds = (pages: typeof direct.canvasDocument.pages) => pages[0].elements.find(e => e.id === "label")!.bounds;
  const xml = await (await JSZip.loadAsync(via.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const rect = xml.match(/<hp:rect\b[\s\S]*?<\/hp:rect>/)![0];
  return { original: bounds(direct.canvasDocument.pages), output: bounds(via.canvasDocument.pages), rect };
}

it.each([
  ["LEFT", 0, 400, 0, 300], ["CENTER", 0, 400, 0, 300], ["RIGHT", 0, 400, 0, 300],
  ["CENTER", 2, 360, 0, 273], ["LEFT", 196, 202, 147, 153], ["RIGHT", 2, 200, 0, 151.5],
  ["LEFT", 100, 100, 75, 78], ["RIGHT", -5, 200, -3.75, 150],
] as const)("limits %s label expansion at x=%i to spare page space", async (align, start, width, x, w) => {
  const { original, output, rect } = await exportLabel(align, start, width);
  expect(original).toMatchObject({ x: start * .75, width: width * .75 });
  expect(output).toMatchObject({ x, width: w });
  expect(rect).toContain('horzOffset="' + Math.round(x * 100) + '"');
  expect(rect).toContain('width="' + Math.round(w * 100) + '"');
});

it.each([
  ["LEFT", 120, 180, 90, 135], ["CENTER", 101, 180, 75, 136.5], ["RIGHT", 100, 100, 75, 75],
] as const)("keeps the %s anchor within a clipping frame even if the original label fits", async (align, start, width, x, w) => {
  const { output } = await exportLabel(align, start, width, true);
  expect(output).toMatchObject({ x, width: w });
});
