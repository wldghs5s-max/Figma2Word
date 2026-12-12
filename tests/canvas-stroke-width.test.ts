import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { HwpxCanvasRenderer } from "../src/canvas/renderer/hwpxCanvasRenderer.js";
import type { CanvasElement } from "../src/canvas/types.js";

async function outlines(buffer: Buffer) {
  const xml = await (await JSZip.loadAsync(buffer)).file("Contents/section0.xml")!.async("string");
  return Array.from(xml.matchAll(/<hp:lineShape color="#204090" width="(\d+)" style="(\w+)"/g),
    m => [Number(m[1]), m[2]]);
}

it("writes the same hundredths of a point for shape outlines and native dashed lines", async () => {
  const elements: CanvasElement[] = [];
  for (const [i, strokeWidth] of [0.5, 1, 2, 4, 8, 0].entries()) {
    for (const [j, type] of (["card", "oval", "line"] as const).entries()) {
      if (type === "line" && !strokeWidth) continue;
      elements.push({ id: type + i, name: type + i, type, zIndex: elements.length + 1,
        bounds: { x: 10 + j * 100, y: 10 + i * 50, width: 80, height: type === "line" ? 1 : 30 },
        style: { strokeColor: "#204090", strokeWidth, strokeDashed: type === "line", fillColor: "#EEEEEE" } });
    }
  }
  const buffer = await new HwpxCanvasRenderer().renderToBuffer({
    title: "Widths", pageSize: { name: "Custom", widthPt: 320, heightPt: 320, unit: "pt" },
    marginsPt: { left: 0, top: 0, right: 0, bottom: 0 },
    diagnostics: { notices: [], warnings: [] }, resources: {},
    pages: [{ pageNumber: 1, bounds: { x: 0, y: 0, width: 320, height: 320 }, elements }],
  });
  expect(await outlines(buffer)).toEqual([50, 100, 200, 400, 800].flatMap(w =>
    [[w, "SOLID"], [w, "SOLID"], [w, "DASH"]]));
});

it("preserves a 4px Figma outline through both direct and DOCX routes", async () => {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma({
    id: "frame", name: "Frame", type: "FRAME", absoluteBoundingBox: { x: 0, y: 0, width: 600, height: 600 },
    children: [{ id: "oval", name: "Oval", type: "ELLIPSE", strokeWeight: 4,
      absoluteBoundingBox: { x: 60, y: 60, width: 120, height: 80 },
      strokes: [{ type: "SOLID", color: { r: 32 / 255, g: 64 / 255, b: 144 / 255, a: 1 } }] }],
  }, { format: "both", scalePolicy: "css-96dpi" });
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  for (const result of [direct, via]) {
    expect(result.canvasDocument.pages[0].elements[0].style.strokeWidth).toBe(3);
    expect(await outlines(result.hwpxBuffer!)).toEqual([[300, "SOLID"]]);
  }
});
