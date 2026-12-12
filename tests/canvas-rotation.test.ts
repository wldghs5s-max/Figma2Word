import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { canvasRotationDegrees } from "../src/canvas/types.js";

async function part(input: Buffer, name: string) {
  return (await JSZip.loadAsync(input)).file(name)!.async("string");
}

it("preserves small degree values through Word import, DOCX re-export and HWPX rotation", async () => {
  const xml = '<w:document><w:body><w:p><w:r><w:drawing><wp:anchor><wp:extent cx="1778000" cy="762000"/>' +
    '<a:graphic><a:graphicData><wps:wsp><wps:spPr><a:xfrm rot="180000"/><a:prstGeom prst="roundRect"/>' +
    '<a:solidFill><a:srgbClr val="205099"/></a:solidFill></wps:spPr></wps:wsp></a:graphicData></a:graphic>' +
    '</wp:anchor></w:drawing></w:r></w:p></w:body></w:document>';
  const source = await new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
  const pipe = new CanvasPipeline();
  const result = await pipe.convertDocxToHwpx(source);
  const reexport = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  expect(await part(reexport, "word/document.xml")).toContain("rotation:3.00");
  for (const conversion of [result, await pipe.convertDocxToHwpx(reexport)]) {
    const section = await part(conversion.hwpxBuffer!, "Contents/section0.xml");
    expect(section).toContain('<hp:rotationInfo angle="3"');
    expect(section).toContain('<hc:rotMatrix e1="0.9986295348" e2="-0.0523359562"');
    expect(section).toContain('<hp:sz width="14295" height="6724"');
  }
  const labelled = xml.replace('rot="180000"', 'rot="5400000"').replace("</wps:wsp>",
    "<wps:txbx><w:txbxContent><w:p><w:r><w:t>Planned</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp>");
  const quarter = await new JSZip().file("word/document.xml", labelled).generateAsync({ type: "nodebuffer" });
  const vertical = await pipe.convertDocxToHwpx(quarter);
  expect(await part(vertical.hwpxBuffer!, "Contents/section0.xml")).toContain('textDirection="VERTICAL"');
});

it("uses local Figma size for quarter turns and preserves the centre in both output routes", async () => {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma({
    id: "page", name: "Page", type: "FRAME", absoluteBoundingBox: { x: 0, y: 0, width: 600, height: 600 },
    children: [{ id: "pill", name: "Pill", type: "ELLIPSE", rotation: Math.PI / 2, size: { x: 160, y: 80 },
      absoluteBoundingBox: { x: 140, y: 100, width: 80, height: 160 },
      fills: [{ type: "SOLID", color: { r: 0, g: 1, b: 0, a: 1 } }] }],
  }, { format: "both", scalePolicy: "1:1" });
  const el = direct.canvasDocument.pages[0].elements[0];
  expect(el.bounds.width / el.bounds.height).toBeCloseTo(2);
  expect(el.bounds.x + el.bounds.width / 2).toBeCloseTo(el.bounds.y + el.bounds.height / 2);
  expect(canvasRotationDegrees(el)).toBe(-90);
  expect(canvasRotationDegrees({ ...el, rotation: Math.PI / 2, rotationUnit: undefined })).toBe(-90);
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  for (const result of [direct, via]) {
    const section = await part(result.hwpxBuffer!, "Contents/section0.xml");
    expect(section).toContain('<hp:rotationInfo angle="270"');
    expect(section).toContain('<hc:rotMatrix e1="0" e2="1"');
    const sizes = section.match(/<hp:ellipse\b[\s\S]*?<hp:sz width="(\d+)" height="(\d+)"/)!;
    expect(Number(sizes[1]) / Number(sizes[2])).toBeCloseTo(0.5);
  }
});
