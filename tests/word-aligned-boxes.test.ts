import { expect, it } from "vitest";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const pipeline = new CanvasPipeline();
const renderer = new DocxCanvasRenderer();
async function readBoxes(b: Buffer) {
  const xml = await (await JSZip.loadAsync(b)).file("word/document.xml")!.async("string");
  return [...xml.matchAll(/<v:rect\b[^>]*>[\s\S]*?<\/v:rect>/g)].map(([tag]) => ({
    left: Number(tag.match(/margin-left:([\d.-]+)pt/)![1]),
    width: Number(tag.match(/;width:([\d.]+)pt/)![1]),
    wrap: tag.match(/mso-wrap-style:(\w+)/)![1],
    align: tag.match(/<w:jc w:val="(\w+)"/)?.[1],
    text: [...tag.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join(""),
  }));
}

it("retains a physical measure for right and centered Word text even when only a few letters are present", async () => {
  const body = ["left", "center", "right"].map(align =>
    '<w:p><w:pPr><w:jc w:val="' + align + '"/></w:pPr><w:r><w:t>' + align + '</w:t></w:r></w:p>').join("");
  const source = await new JSZip().file("word/document.xml", "<w:document><w:body>" + body +
    '<w:sectPr><w:pgSz w:w="10000" w:h="15000"/><w:pgMar w:left="1000" w:right="1000"/></w:sectPr></w:body></w:document>')
    .generateAsync({ type: "nodebuffer" });
  const { canvasDocument } = await pipeline.convertDocxToHwpx(source);
  const native = await renderer.renderToBuffer(canvasDocument);
  expect(await readBoxes(native)).toHaveLength(0);
  const reimport = await pipeline.convertDocxToHwpx(native);
  const rows = reimport.canvasDocument.pages[0].elements;
  expect(rows.map(e => [e.paragraphAlign, e.bounds.x, e.bounds.width])).toEqual([
    ["left",50,400],["center",50,400],["right",50,400],
  ]);
  // Explicit movement still requires positioned text boxes.
  rows[0].bounds.y += 2;
  const first = await renderer.renderToBuffer(reimport.canvasDocument);
  const second = await renderer.renderToBuffer((await pipeline.convertDocxToHwpx(first)).canvasDocument);
  for (const buffer of [first, second]) {
    const [left, center, right] = await readBoxes(buffer);
    expect(left).toMatchObject({ text: "left", left: 50, wrap: "none" });
    expect(center).toMatchObject({ text: "center", align: "center", wrap: "square" });
    expect(right).toMatchObject({ text: "right", align: "right", wrap: "square" });
    expect(center.left + center.width / 2).toBeCloseTo(250);
    expect(right.left + right.width).toBeCloseTo(450);
  }
});

it.each(["WIDTH_AND_HEIGHT", "NONE", "HEIGHT"] as const)("holds Figma anchors for %s, including the width allowance", async textAutoResize => {
  const children = (["LEFT","CENTER","RIGHT"] as const).map((textAlignHorizontal, i) => ({
    type: "TEXT" as const, id: "row" + i, name: "label", characters: "일정",
    absoluteBoundingBox: { x: 100, y: 50 + i * 40, width: 400, height: 20 },
    style: { fontFamily: "Inter", fontSize: 16, fontWeight: 400, lineHeightPx: 20, textAlignHorizontal, textAutoResize },
  }));
  const result = await pipeline.convertFigma({ type: "FRAME", id: "frame", name: "test",
    absoluteBoundingBox: { x: 0, y: 0, width: 700, height: 900 }, children }, { format: "both" });
  const [left, center, right] = await readBoxes(result.docxBuffer!);
  expect(left.wrap).toBe("none");
  expect(center.wrap).toBe("square");
  expect(right.wrap).toBe("square");
  expect(center.width).toBeGreaterThan(300);
  expect(center.left + center.width / 2).toBeCloseTo(225);
  expect(right.left + right.width).toBeCloseTo(375);
  const via = await pipeline.convertDocxToHwpx(result.docxBuffer!);
  expect(via.canvasDocument.pages[0].elements.map(e => e.paragraphAlign)).toEqual(["left","center","right"]);
});
