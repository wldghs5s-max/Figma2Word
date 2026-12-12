import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

async function xml(buffer: Buffer, name = "Contents/section0.xml") {
  return (await JSZip.loadAsync(buffer)).file(name)!.async("string");
}

async function convert(body: string) {
  const doc = "<w:document><w:body><w:p><w:r>" + body + "</w:r></w:p></w:body></w:document>";
  const buffer = await new JSZip().file("word/document.xml", doc).generateAsync({ type: "nodebuffer" });
  return new CanvasPipeline().convertDocxToHwpx(buffer);
}

it("retains both endpoints on shallow, steep and sub-point VML diagonals", async () => {
  const coords = [[210, 25, 30, 65], [40, 310, 75, 200], [80, 30, 200, 30.5]];
  const result = await convert("<w:pict>" + coords.map(([x, y, u, v], i) =>
    `<v:line id="s${i}" from="${x}pt,${y}pt" to="${u}pt,${v}pt" strokeweight="2pt"/>`).join("") + "</w:pict>");
  const lines = (await xml(result.hwpxBuffer!)).match(/<hp:line\b[\s\S]*?<\/hp:line>/g)!;
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain('<hc:startPt x="18000" y="0"/>');
  expect(lines[0]).toContain('<hc:endPt x="0" y="4000"/>');
  expect(lines[1]).toContain('<hc:startPt x="0" y="11000"/>');
  expect(lines[1]).toContain('<hc:endPt x="3500" y="0"/>');
  expect(lines[2]).toContain('<hc:endPt x="12000" y="50"/>');
  const docx = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const word = await xml(docx, "word/document.xml");
  const points = Array.from(word.matchAll(/from="([\d.]+)pt,([\d.]+)pt"\s+to="([\d.]+)pt,([\d.]+)pt"/g),
    m => m.slice(1).map(Number));
  expect(points).toEqual(coords);
});

it("reads the normalized coordinates and flip flags written by Word on save", async () => {
  const result = await convert('<w:pict><v:line style="position:absolute;flip:x" from="1in,25pt" to="210pt,65pt"/>' +
    '<v:line style="position:absolute;flip:y" from="40pt,200pt" to="75pt,310pt"/></w:pict>');
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements.map(e => e.lineDirection)).toEqual([
    { reverseX: true, reverseY: false }, { reverseX: false, reverseY: true },
  ]);
  const section = await xml(result.hwpxBuffer!);
  expect(section).toContain('<hc:startPt x="13800" y="0"/>');
  expect(section).toContain('<hc:startPt x="0" y="11000"/>');
});

it("clips the Figma segment at the frame boundary and drops a near miss", async () => {
  const pipe = new CanvasPipeline();
  const input = {
    id: "root", type: "FRAME", name: "Page", clipsContent: true,
    absoluteBoundingBox: { x: 0, y: 0, width: 300, height: 300 },
    children: [{ x: -100, y: 50, width: 200, height: 100 }, { x: -90, y: -90, width: 100, height: 100 }]
      .map((absoluteBoundingBox, i) => ({ id: "l" + i, name: "Line", type: "LINE",
        rotation: Math.atan2(absoluteBoundingBox.height, absoluteBoundingBox.width), absoluteBoundingBox,
        strokeWeight: 2, strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 1, a: 1 } }] })),
  };
  const direct = await pipe.convertFigma(input, { format: "both", scalePolicy: "1:1" });
  for (const result of [direct, await pipe.convertDocxToHwpx(direct.docxBuffer!)]) {
    const elements = result.canvasDocument.pages[0].elements;
    expect(elements).toHaveLength(1);
    expect(elements[0].bounds).toEqual({ x: 0, y: 50, width: 100, height: 50 });
    const section = await xml(result.hwpxBuffer!);
    expect(section).toContain('<hc:startPt x="0" y="5000"/>');
    expect(section).toContain('<hc:endPt x="10000" y="0"/>');
  }
});

function drawing(transform: string, cy: number, kind = "line") {
  return '<w:drawing><wp:anchor><wp:positionH relativeFrom="page"><wp:posOffset>1270000</wp:posOffset></wp:positionH>' +
    '<wp:positionV relativeFrom="page"><wp:posOffset>1270000</wp:posOffset></wp:positionV>' +
    `<wp:extent cx="1270000" cy="${cy}"/><a:graphic><a:graphicData><wps:wsp><wps:spPr>` +
    `<a:xfrm ${transform}/><a:prstGeom prst="${kind}"/><a:ln w="25400"><a:solidFill><a:srgbClr val="204090"/>` +
    '</a:solidFill><a:prstDash val="dash"/></a:ln></wps:spPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
}

it("imports flipped native Word connectors once even with a VML fallback", async () => {
  const body = '<mc:AlternateContent><mc:Choice Requires="wps">' + drawing('flipV="1"', 381000, "straightConnector1") +
    '</mc:Choice><mc:Fallback><w:pict><v:line from="0pt,0pt" to="1pt,1pt"/></w:pict></mc:Fallback></mc:AlternateContent>';
  const result = await convert(body);
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements).toHaveLength(1);
  expect(elements[0]).toMatchObject({ type: "line", bounds: { x: 100, y: 100, width: 100, height: 30 },
    style: { strokeColor: "#204090", strokeWidth: 2, strokeDashed: true } });
  expect(await xml(result.hwpxBuffer!)).toContain('<hc:startPt x="0" y="3000"/>');
});

it("rotates a zero-height native line about its centre without an image-size fallback", async () => {
  const result = await convert(drawing('rot="5400000"', 0));
  expect(result.canvasDocument.pages[0].elements[0]?.bounds).toEqual({ x: 150, y: 50, width: 0, height: 100 });
  expect(await xml(result.hwpxBuffer!)).toContain('<hc:endPt x="0" y="10000"/>');
});
