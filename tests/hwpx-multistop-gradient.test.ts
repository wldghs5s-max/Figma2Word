import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { decodePng } from "../src/fidelity/pngDecoder.js";
import { multiStopTexture } from "../src/canvas/renderer/gradientTexture.js";
import type { FigmaNode } from "../src/parser/types.js";

it("keeps multi-colour paint on editable HWPX shapes from Figma and through DOCX", async () => {
  const bounds = { x: 0, y: 0, width: 400, height: 200 };
  const frame: FigmaNode = { id: "page", name: "Colour cards", type: "FRAME", absoluteBoundingBox: bounds,
    children: [0, 1].map(i => ({ id: "card_" + i, name: "Card " + i, type: "RECTANGLE", cornerRadius: 10,
      absoluteBoundingBox: { ...bounds, y: i * 80, height: 60 }, fills: [{ type: "GRADIENT_LINEAR",
        gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }],
        gradientStops: [
          { position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
          { position: 0.25, color: { r: 0, g: 1, b: 0, a: 1 } },
          { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
        ],
      }] })),
  };
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertFigma(frame, { format: "both" });
  for (const { hwpxBuffer } of [direct, await pipeline.convertDocxToHwpx(direct.docxBuffer!)]) {
    const pkg = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:rect\b/g)).toHaveLength(2);
    expect(xml.match(/<hc:imgBrush mode="TOTAL">/g)).toHaveLength(2);
    expect(xml).not.toContain("<hp:pic ");
    const id = xml.match(/<hc:img binaryItemIDRef="([^"]+)"/)![1];
    const path = "BinData/" + id + ".png";
    expect(Object.keys(pkg.files).filter(f => f.endsWith(".png"))).toEqual([path]);
    expect(await pkg.file("Contents/content.hpf")!.async("string")).toContain('href="' + path + '"');
    const { data, width } = decodePng(await pkg.file(path)!.async("nodebuffer"));
    expect([...data.slice(0, 4)]).toEqual([255, 0, 0, 255]);
    expect(data[Math.round((width - 1) / 4) * 4 + 1]).toBeGreaterThan(252);
    expect([...data.slice(-4)]).toEqual([0, 0, 255, 255]);
  }
});

it("samples reversed and offset Figma handles in the original shape coordinates", () => {
  const png = multiStopTexture({ type: "linear", handles: [{ x: 0, y: 0.75 }, { x: 0, y: 0.25 }, { x: 1, y: 0.75 }],
    stops: [{ position: 0, color: "#FF0000" }, { position: 0.5, color: "#00FF00" }, { position: 1, color: "#0000FF" }] });
  const { data, width, height } = decodePng(Buffer.from(png!));
  expect(width).toBe(1);
  expect(data[4 * Math.round(height * 0.1) + 2]).toBe(255);
  expect(data[4 * Math.round(height * 0.5) + 1]).toBeGreaterThan(250);
  expect(data[4 * Math.round(height * 0.9)]).toBe(255);
});
