import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

async function outlines(type: string, strokeAlign?: string, strokeWeight = 4, cornerRadius = 0) {
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertFigma({
    id: "page", name: "Page", type: "FRAME", absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 300 },
    children: [{ id: "shape", name: "Shape", type, strokeWeight, strokeAlign, cornerRadius,
      absoluteBoundingBox: { x: 40, y: 80, width: 120, height: 64 },
      strokes: [{ type: "SOLID", color: { r: .125, g: .25, b: .5, a: 1 } }] }],
  }, { format: "both", scalePolicy: "css-96dpi" });
  const via = await pipeline.convertDocxToHwpx(direct.docxBuffer!);
  const results = [];
  for (const result of [direct, via]) {
    const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const shape = xml.match(/<hp:(rect|ellipse)\b[\s\S]*?<\/hp:\1>/g)!;
    expect(shape).toHaveLength(1);
    const [, w, h] = shape[0].match(/<hp:sz width="(\d+)" height="(\d+)"/)!;
    const [, y, x] = shape[0].match(/vertOffset="(-?\d+)" horzOffset="(-?\d+)"/)!;
    expect(shape[0]).toContain(`width="${Math.round(strokeWeight * 75)}" style="SOLID"`);
    results.push({ x: +x, y: +y, width: +w, height: +h, ratio: shape[0].match(/ ratio="(\d+)"/)?.[1] });
  }
  expect(direct.canvasDocument.pages[0].elements[0].bounds).toEqual({ x: 30, y: 60, width: 90, height: 48 });
  return { paths: results, word: via.canvasDocument.pages[0].elements[0].bounds };
}

for (const type of ["RECTANGLE", "ELLIPSE"]) {
  it.each([undefined, "INSIDE", "CENTER", "OUTSIDE"])("places the " + type + " stroke along the requested edge (%s)", async align => {
    const { paths, word } = await outlines(type, align);
    const inset = align === "CENTER" ? 0 : align === "OUTSIDE" ? -1.5 : 1.5;
    expect(word).toEqual({ x: 30 + inset, y: 60 + inset, width: 90 - 2 * inset, height: 48 - 2 * inset });
    for (const p of paths) expect(p).toMatchObject({
      x: 3000 + inset * 100, y: 6000 + inset * 100, width: 9000 - inset * 200, height: 4800 - inset * 200,
    });
  });
}

it("computes the rounded corner ratio on the adjusted path", async () => {
  const { paths } = await outlines("RECTANGLE", "INSIDE", 8, 16);
  expect(paths.map(p => p.ratio)).toEqual(["29", "29"]);
});

it("keeps the path centered for a stroke wider than the short side", async () => {
  const { paths, word } = await outlines("ELLIPSE", "INSIDE", 72);
  expect(word.y + word.height / 2).toBeCloseTo(84);
  for (const p of paths) {
    expect(p.height).toBeGreaterThan(0);
    expect(p.y + p.height / 2).toBe(8400);
  }
});
