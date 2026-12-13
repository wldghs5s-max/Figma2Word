import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const relative = "mso-position-horizontal-relative:margin;mso-position-vertical-relative:margin";
const vml = '<w:pict><v:shape id="logo" style="position:absolute;margin-left:10pt;margin-top:20pt;' +
  'width:80pt;height:30pt;' + relative + '"><v:imagedata r:id="logo"/></v:shape></w:pict>';
const line = '<v:line from="90pt,50pt" to="10pt,65pt" style="position:absolute;' + relative +
  '" strokecolor="#172839" strokeweight="2pt"><v:stroke dashstyle="dash"/></v:line>';
const anchor = (content: string, width = 80, height = 30) =>
  '<w:drawing><wp:anchor><wp:positionH relativeFrom="margin"><wp:posOffset>127000</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="margin"><wp:posOffset>254000</wp:posOffset></wp:positionV>' +
  '<wp:extent cx="' + width * 12700 + '" cy="' + height * 12700 + '"/><a:graphic><a:graphicData>' +
  content + '</a:graphicData></a:graphic></wp:anchor></w:drawing>';
const drawing = anchor('<pic:pic><pic:blipFill><a:blip r:embed="logo"/><a:stretch/></pic:blipFill></pic:pic>');
const wordLine = anchor('<wps:wsp><wps:spPr><a:prstGeom prst="line"/><a:ln w="25400">' +
  '<a:solidFill><a:srgbClr val="172839"/></a:solidFill></a:ln></wps:spPr></wps:wsp>', 80, 0);
const paragraph = (text: string) => '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
  '<w:r><w:t>' + text + '</w:t></w:r></w:p>';

async function paths(kind: string, objects: string, inCell = true) {
  const xml = paragraph("First</w:t>" + objects + "<w:t>Last");
  const content = inCell ? '<w:tbl><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc>' +
    xml + '</w:tc></w:tr></w:tbl>' : xml;
  const body = kind === "body";
  const reference = body ? "" : '<w:' + kind + 'Reference w:type="default" r:id="story"/>';
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body>" +
    (body ? content : paragraph("Body")) + '<w:sectPr>' + reference + '<w:pgSz w:w="8000" w:h="9000"/>' +
    '<w:pgMar w:top="800" w:bottom="900" w:left="500" w:right="600" w:header="200" w:footer="240"/>' +
    '</w:sectPr></w:body></w:document>');
  const base = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const links = (id: string, type: string, target: string) =>
    '<Relationships><Relationship Id="' + id + '" Type="' + base + type + '" Target="' + target + '"/></Relationships>';
  const part = body ? "document" : kind + "1";
  if (!body) {
    const tag = kind === "header" ? "hdr" : "ftr";
    pkg.file("word/" + part + ".xml", "<w:" + tag + ">" + content + "</w:" + tag + ">");
    pkg.file("word/_rels/document.xml.rels", links("story", kind, part + ".xml"));
  }
  if (objects.includes('r:id="logo"') || objects.includes('r:embed="logo"')) {
    pkg.file("word/media/logo.png", pixel);
    pkg.file("word/_rels/" + part + ".xml.rels", links("logo", "image", "media/logo.png"));
  }
  const pipeline = new CanvasPipeline();
  const direct = await pipeline.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  return [direct, await pipeline.convertDocxToHwpx(docx)];
}

it.each(["body", "header", "footer"])("retains a %s cell's anchored images and lines in both encodings", async kind => {
  const mixed = vml.replace("</w:pict>", line + "</w:pict>") + drawing + wordLine;
  for (const { canvasDocument } of await paths(kind, mixed)) {
    const items = canvasDocument.pages[0].elements.filter(e => (e.wordStory?.kind ?? "body") === kind);
    const table = items.find(e => e.tableData)!;
    expect(table.tableData!.rowHeightsPt).toEqual([20]);
    expect(table.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toBe("FirstLast");
    const images = items.filter(e => e.type === "image");
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image.bounds).toEqual({ x: 35, y: 60, width: 80, height: 30 });
      expect(Buffer.from(canvasDocument.resources[image.imageRef!].data)).toEqual(pixel);
      expect(image.zIndex).toBeGreaterThan(table.zIndex);
    }
    const lines = items.filter(e => e.type === "line");
    expect(lines).toHaveLength(2);
    expect(lines.find(e => e.bounds.height === 0)?.bounds).toEqual({ x: 35, y: 60, width: 80, height: 0 });
    expect(lines.find(e => e.bounds.height === 15)).toMatchObject({
      bounds: { x: 35, y: 90, width: 80, height: 15 }, lineDirection: { reverseX: true, reverseY: false },
      style: { strokeColor: "#172839", strokeWidth: 2, strokeDashed: true },
    });
    expect(new Set(items.map(e => e.id)).size).toBe(items.length);
  }
});

it.each(["body", "header", "footer"])("positions a %s VML image and flipped line outside a table", async kind => {
  const shapes = vml.replace("</w:pict>", line.replace("position:absolute", "position:absolute;flip:xy") + "</w:pict>");
  for (const { canvasDocument } of await paths(kind, shapes, false)) {
    const items = canvasDocument.pages[0].elements;
    expect(items.find(e => e.type === "image")?.bounds).toMatchObject({ x: 35, y: 60 });
    expect(items.find(e => e.type === "line")).toMatchObject({
      bounds: { x: 35, y: 90, width: 80, height: 15 }, lineDirection: { reverseX: false, reverseY: true },
    });
  }
});
