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

async function paths(kind: string, objects: string, inCell = true, paragraphs?: string) {
  const xml = paragraphs ?? paragraph("First</w:t>" + objects + "<w:t>Last");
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
  if (/<(?:a:blip|v:imagedata)\b[^>]*\s(?:id|r:id|r:embed|r:link|o:relid)="logo"/.test(objects)) {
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

it.each(["docPr", "anchor", "vml", "vanish"])("omits %s-only image bytes but retains visible uses of the same target", async kind => {
  const hidden = kind === "vml" ? vml.replace("position:absolute", "position:absolute;visibility:hidden")
    : kind === "anchor" ? drawing.replace("<wp:anchor>", '<wp:anchor hidden="1">')
    : kind === "vanish" ? "</w:r><w:r><w:rPr><w:vanish/></w:rPr>" + drawing + "</w:r><w:r>"
    : drawing.replace("<a:graphic>", '<wp:docPr hidden="true"/><a:graphic>');
  for (const shared of [false, true]) {
    const result = await paths("body", hidden + (shared ? drawing : ""));
    for (const { canvasDocument, hwpxBuffer } of result) {
      expect(Object.values(canvasDocument.resources)).toHaveLength(shared ? 1 : 0);
      expect(canvasDocument.pages[0].elements.filter(e => e.imageRef)).toHaveLength(shared ? 1 : 0);
      const hwpx = await JSZip.loadAsync(hwpxBuffer!);
      const docx = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(canvasDocument));
      for (const pkg of [docx, hwpx]) {
        const media = pkg.file(/^(?:word\/media|BinData)\/.*\.png$/i);
        expect(media).toHaveLength(shared ? 1 : 0);
        if (shared) expect(await media[0].async("nodebuffer")).toEqual(pixel);
      }
    }
  }
});

it("resolves hidden and visible references by part, including aliases of the same file", async () => {
  const hidden = drawing.replace("<wp:anchor>", '<wp:anchor hidden="1">');
  const imageRel = (target: string) => '<Relationship Id="logo" Type="http://schemas.openxmlformats.org/' +
    'officeDocument/2006/relationships/image" Target="' + target + '"/>';
  const sameFile = "media/logo.png";
  for (const shared of [true, false]) {
    const pkg = new JSZip().file("word/document.xml", "<w:document><w:body>" +
      paragraph("Body</w:t>" + hidden + "<w:t>") + '<w:sectPr><w:headerReference w:type="default" r:id="top"/>' +
      "</w:sectPr></w:body></w:document>");
    pkg.file("word/header1.xml", "<w:hdr><w:p><w:r>" + drawing + "</w:r></w:p></w:hdr>");
    pkg.file("word/_rels/document.xml.rels", "<Relationships>" + imageRel(sameFile) +
      '<Relationship Id="top" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" ' +
      'Target="header1.xml"/></Relationships>');
    pkg.file("word/_rels/header1.xml.rels", "<Relationships>" +
      imageRel(shared ? "media/../media/logo.png" : "images/logo.png") + "</Relationships>");
    pkg.file("word/media/logo.png", pixel);
    if (!shared) pkg.file("word/images/logo.png", pixel);
    const { canvasDocument } = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
    const visible = canvasDocument.pages[0].elements.filter(e => e.imageRef);
    expect(visible).toHaveLength(1);
    expect(visible[0].wordStory?.kind).toBe("header");
    expect(Object.keys(canvasDocument.resources)).toEqual([visible[0].imageRef]);
  }
});

it.each(["fallback", "group"])("does not copy an image from a hidden %s", async kind => {
  const choice = anchor('<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr>' +
    '<wps:txbx><w:txbxContent>' + paragraph("Private") + '</w:txbxContent></wps:txbx></wps:wsp>')
    .replace("<wp:anchor>", '<wp:anchor hidden="1">');
  const object = kind === "fallback"
    ? '<mc:AlternateContent><mc:Choice Requires="wps">' + choice + '</mc:Choice><mc:Fallback>' +
      vml + '</mc:Fallback></mc:AlternateContent>'
    : vml.replace("<w:pict>", '<w:pict><v:group style="visibility:hidden"><v:group>')
      .replace("</w:pict>", "</v:group></v:group></w:pict>");
  for (const { canvasDocument } of await paths("body", object, false)) {
    expect(canvasDocument.pages[0].elements.some(e => e.imageRef)).toBe(false);
    expect(Object.keys(canvasDocument.resources)).toEqual([]);
  }
});

async function twoImageDocument(xml: string) {
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body><w:p><w:r>" +
    xml + "</w:r></w:p></w:body></w:document>");
  pkg.file("word/media/hidden.png", pixel).file("word/media/visible.png", pixel);
  const rel = (id: string, name: string) => '<Relationship Id="' + id +
    '" Target="media/' + name + '.png" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/>';
  pkg.file("word/_rels/document.xml.rels", "<Relationships>" + rel("logo", "hidden") + rel("visible", "visible") + "</Relationships>");
  return new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
}

it.each([
  'id="logo" r:id="visible"', 'id="logo" o:relid="visible"', 'o:relid="logo" r:id="visible"',
])("selects just one visible VML image from %s", async attrs => {
  const xml = drawing.replace("<wp:anchor>", '<wp:anchor hidden="1">') + vml.replace('r:id="logo"', attrs);
  const { canvasDocument } = await twoImageDocument(xml);
  expect(Object.keys(canvasDocument.resources)).toEqual(["visible.png"]);
  expect(canvasDocument.pages[0].elements.filter(e => e.imageRef).map(e => e.imageRef)).toEqual(["visible.png"]);
});

it.each(["secondary", "hidden", "shared", "link-only"])(
  "keeps just the selected DrawingML image relationships in %s", async kind => {
    const attrs = kind === "link-only" ? 'r:link="visible"' : 'r:link="logo" r:embed="visible"';
    const primary = drawing.replace('r:embed="logo"', attrs);
    const other = kind === "secondary" ? "" : kind === "shared" ? drawing.replace("r:embed", "r:link")
      : drawing.replace("<wp:anchor>", '<wp:anchor hidden="1">');
    const { canvasDocument, hwpxBuffer } = await twoImageDocument(primary + other);
    const refs = kind === "shared" ? ["hidden.png", "visible.png"] : ["visible.png"];
    expect(Object.keys(canvasDocument.resources).sort()).toEqual(refs);
    expect(canvasDocument.pages[0].elements.flatMap(e => e.imageRef ?? []).sort()).toEqual(refs);
    const docx = await new DocxCanvasRenderer().renderToBuffer(canvasDocument);
    for (const bytes of [docx, hwpxBuffer!]) {
      const pkg = await JSZip.loadAsync(bytes);
      expect(pkg.file(/^(?:word\/media|BinData)\/.*\.png$/i)).toHaveLength(refs.length);
    }
  });

it.each([
  'o:relid="logo" r:id="missing"', 'o:relid="missing" id="logo"', 'r:link="logo"', 'r:embed="logo"',
])("excludes unused VML image data in %s unless shared with a visible picture", async attrs => {
  const unused = vml.replace('r:id="logo"', attrs);
  for (const xml of [unused, unused.replace("position:absolute", "position:absolute;visibility:hidden")]) {
    for (const shared of [false, true]) {
      for (const { canvasDocument, hwpxBuffer } of await paths("body", xml + (shared ? drawing : ""), false)) {
        expect(Object.keys(canvasDocument.resources)).toHaveLength(shared ? 1 : 0);
        expect(canvasDocument.pages[0].elements.filter(e => e.imageRef)).toHaveLength(shared ? 1 : 0);
        const output = await JSZip.loadAsync(hwpxBuffer!);
        expect(output.file(/^BinData\/.*\.png$/i)).toHaveLength(shared ? 1 : 0);
      }
    }
  }
});

function asInline(xml: string) {
  return xml.replace(/<wp:anchor[\s\S]*?<wp:extent/, "<wp:inline><wp:extent")
    .replace("</wp:anchor>", "</wp:inline>");
}

it.each(["anchor", "inline", "inline-only", "vml-only"])("preserves an inner image in a cell's %s box", async kind => {
  const icon = asInline(anchor('<pic:pic><pic:blipFill><a:blip r:embed="logo"/><a:stretch/></pic:blipFill></pic:pic>', 12, 8));
  const only = kind.endsWith("-only");
  const inner = paragraph((only ? "" : "Before") + "</w:t>" + icon + "<w:t>" + (only ? "" : "After"));
  const content = "<w:txbxContent>" + inner + "</w:txbxContent>";
  const shape = anchor('<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr><wps:txbx>' +
    content + '</wps:txbx><wps:bodyPr lIns="0" rIns="0" tIns="0" bIns="0"/></wps:wsp>');
  const box = kind === "anchor" ? shape : kind === "vml-only"
    ? '<w:pict><v:rect style="width:80pt;height:30pt"><v:textbox inset="0,0,0,0">' +
      content + '</v:textbox></v:rect></w:pict>' : asInline(shape);
  for (const { canvasDocument, hwpxBuffer } of await paths("body", box)) {
    const items = canvasDocument.pages[0].elements;
    const runs = items.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.map(r => r.text).join("")).toBe("FirstLast");
    const slots = runs.flatMap(r => r.inlinePicture ?? []);
    expect(slots).toHaveLength(kind === "anchor" ? 0 : 1);
    const boxes = items.filter(e => e.textRuns?.some(r => r.inlinePicture));
    expect(boxes).toHaveLength(1);
    const text = boxes[0].textRuns!;
    expect(text.map(r => r.inlinePicture ? "*" : r.text).join("")).toBe(only ? "*" : "Before*After");
    const image = text.find(r => r.inlinePicture)!.inlinePicture!;
    expect(image).toMatchObject({ widthPt: 12, heightPt: 8 });
    expect(image.imageRef).not.toBe(slots[0]?.imageRef);
    expect(Buffer.from(canvasDocument.resources[image.imageRef].data)).toEqual(pixel);
    const output = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await output.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:pic\b/g)).toHaveLength(slots.length + 1);
  }
});

const inlineVmlImage = '<w:pict><v:shape style="width:12pt;height:8pt">' +
  '<v:imagedata r:id="logo"/></v:shape></w:pict>';

it.each(["body", "header", "footer"])("keeps VML pictures in the %s cell text flow", async kind => {
  for (const { canvasDocument, hwpxBuffer } of await paths(kind, inlineVmlImage)) {
    const items = canvasDocument.pages[0].elements;
    const runs = items.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.map(r => r.inlinePicture ? "*" : r.text).join("")).toBe("First*Last");
    const pic = runs.find(r => r.inlinePicture)!.inlinePicture!;
    expect(pic).toMatchObject({ widthPt: 12, heightPt: 8 });
    expect(Buffer.from(canvasDocument.resources[pic.imageRef].data)).toEqual(pixel);
    expect(items.some(e => e.imageRef)).toBe(false);
    const output = await JSZip.loadAsync(hwpxBuffer!);
    expect((await output.file("Contents/section0.xml")!.async("string")).match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it.each(["header", "footer"])("places an inline VML picture in the %s paragraph", async kind => {
  for (const { canvasDocument } of await paths(kind, inlineVmlImage.replaceAll("v:shape", "v:rect"), false)) {
    const items = canvasDocument.pages[0].elements;
    const images = items.flatMap(e => e.imageRef
      ? [{ imageRef: e.imageRef, widthPt: e.bounds.width, heightPt: e.bounds.height }]
      : e.textRuns?.flatMap(r => r.inlinePicture ?? []) ?? []);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ widthPt: 12, heightPt: 8 });
    expect(Buffer.from(canvasDocument.resources[images[0].imageRef].data)).toEqual(pixel);
    expect(items.flatMap(e => e.textRuns?.map(r => r.text) ?? []).join("").replace(/\uFFFC/g, "")).toContain("FirstLast");
  }
});

function pictureBox(kind: string, picture: string) {
  const content = '<w:txbxContent>' + paragraph("Pre</w:t>" + picture + "<w:t>Post") + '</w:txbxContent>';
  if (kind === "drawing") return anchor('<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr>' +
    '<wps:txbx>' + content + '</wps:txbx><wps:bodyPr/></wps:wsp>');
  return '<w:pict><v:' + kind + ' style="position:absolute;width:80pt;height:30pt;' +
    'margin-left:10pt;margin-top:20pt;' + relative + '"><v:textbox>' + content + '</v:textbox></v:' + kind + '></w:pict>';
}

it.each(["drawing", "rect", "shape"])("distinguishes a %s text box from its inner VML picture", async kind => {
  const picture = inlineVmlImage.replace("<v:imagedata", '<v:shadow on="t"/><v:imagedata');
  for (const { canvasDocument, hwpxBuffer } of await paths("header", pictureBox(kind, picture))) {
    const page = canvasDocument.pages[0].elements;
    expect(page.find(e => e.tableData)!.tableData!.cells[0][0].textRuns.map(r => r.text).join("")).toBe("FirstLast");
    const boxes = page.filter(e => e.textRuns?.some(r => r.inlinePicture));
    expect(boxes).toHaveLength(1);
    const box = boxes[0];
    expect(box.bounds).toEqual({ x: 35, y: 60, width: 80, height: 30 });
    expect(box.style?.shadow).toBeFalsy();
    expect(box.textRuns!.map(r => r.inlinePicture ? "*" : r.text).join("")).toBe("Pre*Post");
    const image = box.textRuns!.find(r => r.inlinePicture)!.inlinePicture!;
    expect(image).toMatchObject({ widthPt: 12, heightPt: 8 });
    expect(Buffer.from(canvasDocument.resources[image.imageRef].data)).toEqual(pixel);
    const output = await JSZip.loadAsync(hwpxBuffer!);
    expect((await output.file("Contents/section0.xml")!.async("string")).match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it.each(["rect", "shape"])("drops only the hidden child of a %s without losing its siblings", async kind => {
  const hidden = inlineVmlImage.replace("width:", "visibility:hidden;width:");
  for (const { canvasDocument } of await paths("body", pictureBox(kind, hidden))) {
    const items = canvasDocument.pages[0].elements;
    expect(items.some(e => e.textRuns?.map(r => r.text).join("") === "PrePost")).toBe(true);
    expect(Object.keys(canvasDocument.resources)).toHaveLength(0);
  }
  for (const { canvasDocument } of await paths("body", pictureBox(kind, hidden) + inlineVmlImage)) {
    const items = canvasDocument.pages[0].elements;
    const runs = items.find(e => e.tableData)!.tableData!.cells[0][0].textRuns;
    expect(runs.map(r => r.inlinePicture ? "*" : r.text).join("")).toBe("First*Last");
    expect(items.some(e => e.textRuns?.map(r => r.text).join("") === "PrePost")).toBe(true);
    expect(Object.keys(canvasDocument.resources)).toHaveLength(1);
  }
});

it.each(["visibili&#116;y:hidden", "displa&#x79;:none"])("decodes VML style names before filtering %s", async style => {
  const group = vml.replace("<w:pict>", '<w:pict><v:group style="' + style + '">')
    .replace("</w:pict>", "</v:group></w:pict>");
  const hide = (s: string) => s.replace("position:absolute", "position:absolute;" + style);
  for (const xml of [hide(vml), group, hide(pictureBox("rect", inlineVmlImage))]) {
    for (const { canvasDocument, hwpxBuffer } of await paths("body", xml, false)) {
      expect(canvasDocument.pages[0].elements.some(e => e.imageRef)).toBe(false);
      expect(Object.keys(canvasDocument.resources)).toHaveLength(0);
      const hwpx = await JSZip.loadAsync(hwpxBuffer!);
      const docx = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(canvasDocument));
      for (const pkg of [docx, hwpx]) expect(pkg.file(/\.png$/i)).toHaveLength(0);
    }
  }
});

function croppedDrawing(crop: string) {
  return drawing.replace("<a:stretch/>", "<a:srcRect " + crop + "/><a:stretch/>");
}

it.each(["anchor", "inline", "vml", "cell"])("reads percentage and fixed-point crops on %s pictures", async kind => {
  const dml = croppedDrawing('l="12.5%" t="25000" r="6.25%" b="18.75%"');
  const attrs = 'cropleft="12.5%" croptop="16384f" cropright=".0625" cropbottom="18.75%"';
  const image = kind === "anchor" ? dml : kind === "inline" ? asInline(dml) :
    (kind === "vml" ? vml : inlineVmlImage).replace("r:id=", attrs + " r:id=");
  for (const { canvasDocument, hwpxBuffer } of await paths("body", image)) {
    const page = canvasDocument.pages[0].elements;
    const cell = page.find(e => e.tableData)!.tableData!.cells[0][0];
    const crop = page.find(e => e.imageRef)?.imageCrop ?? cell.textRuns.find(r => r.inlinePicture)?.inlinePicture?.crop;
    expect(crop).toEqual({ left: .125, top: .25, right: .0625, bottom: .1875 });
    const output = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await output.file("Contents/section0.xml")!.async("string");
    expect(xml).toContain('<hp:imgClip left="9" right="70" top="19" bottom="61"/>');
  }
});

it.each([".5%", "bad", "42oops"])("keeps other crop edges finite with left=%s", async left => {
  const xml = asInline(croppedDrawing('l="' + left + '" r="12500"'));
  for (const { canvasDocument, hwpxBuffer } of await paths("body", xml)) {
    const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
    const pic = table.cells[0][0].textRuns.find(r => r.inlinePicture)?.inlinePicture;
    expect(pic?.crop).toEqual({ top: 0, bottom: 0, right: .125, left: left === ".5%" ? .005 : 0 });
    const output = await JSZip.loadAsync(hwpxBuffer!);
    expect(await output.file("Contents/section0.xml")!.async("string")).not.toMatch(/NaN|Infinity/);
  }
});

it.each(["anchor", "inline", "vml", "cell"])("preserves signed and narrow crop windows on %s pictures", async kind => {
  const dml = croppedDrawing('l="-12.5%" t="96.875%" r="25000" b="-25000"');
  const attrs = 'cropleft="-8192f" croptop=".96875" cropright="25%" cropbottom="-.25"';
  const image = kind === "anchor" ? dml : kind === "inline" ? asInline(dml) :
    (kind === "vml" ? vml : inlineVmlImage).replace("r:id=", attrs + " r:id=");
  for (const { canvasDocument, hwpxBuffer } of await paths("body", image)) {
    const page = canvasDocument.pages[0].elements;
    const cell = page.find(e => e.tableData)!.tableData!.cells[0][0];
    const crop = page.find(e => e.imageRef)?.imageCrop ?? cell.textRuns.find(r => r.inlinePicture)?.inlinePicture?.crop;
    expect(crop).toEqual({ left: -.125, top: .96875, right: .25, bottom: -.25 });
    const output = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await output.file("Contents/section0.xml")!.async("string");
    expect(xml).toContain('<hp:imgClip left="-9" right="56" top="73" bottom="94"/>');
  }
});

it.each(["anchor", "inline"])("retains at least one unit when a tiny %s crop rounds closed", async kind => {
  const dml = croppedDrawing('l="99.9999%" t="49.9999%" b="50%"');
  for (const { canvasDocument, hwpxBuffer } of await paths("body", kind === "anchor" ? dml : asInline(dml))) {
    const page = canvasDocument.pages[0].elements;
    const cell = page.find(e => e.tableData)!.tableData!.cells[0][0];
    const crop = page.find(e => e.imageRef)?.imageCrop ?? cell.textRuns.find(r => r.inlinePicture)?.inlinePicture?.crop;
    expect(crop!.left).toBeGreaterThan(.9999);
    expect(crop!.left).toBeLessThan(1);
    expect(crop!.top + crop!.bottom).toBeLessThan(1);
    const output = await JSZip.loadAsync(hwpxBuffer!);
    const xml = await output.file("Contents/section0.xml")!.async("string");
    const clip = xml.match(/<hp:imgClip left="(-?\d+)" right="(-?\d+)" top="(-?\d+)" bottom="(-?\d+)"/)!;
    expect(clip.slice(1, 3).map(Number)).toEqual([74, 75]);
    expect(Number(clip[4]) - Number(clip[3])).toBe(1);
  }
});

it("keeps a single negative source edge for a stretched picture and ignores it for a tile", async () => {
  for (const tiled of [false, true]) {
    const image = croppedDrawing('l="-12.5%"').replace("<a:stretch/>", tiled ? "<a:tile/>" : "<a:stretch/>");
    const results = await paths("body", image);
    if (tiled) {
      expect(results[0].canvasDocument.pages[0].elements.find(e => e.imageRef)?.imageCrop).toBeUndefined();
      continue;
    }
    for (const { canvasDocument, hwpxBuffer } of results) {
      expect(canvasDocument.pages[0].elements.find(e => e.imageRef)?.imageCrop?.left).toBe(-.125);
      const output = await JSZip.loadAsync(hwpxBuffer!);
      expect(await output.file("Contents/section0.xml")!.async("string"))
        .toContain('<hp:imgClip left="-9" right="75" top="0" bottom="75"/>');
    }
  }
});

it.each(["plain", "break", "indent", "last", "tall", "header", "footer"])(
  "uses the same line positions for DrawingML and VML pictures in %s flow", async scenario => {
    const tall = ["tall", "header", "footer"].includes(scenario);
    const width = tall ? 60 : 12, height = tall ? 36 : 8;
    const story = ["header", "footer"].includes(scenario) ? scenario : "body";
    const measure = async (picture: string) => {
      const lead = tall ? "North</w:t><w:br/><w:t>South" : "First";
      const content = tall ? lead + "</w:t></w:r><w:r>" + picture + "</w:r><w:r><w:t>East" :
        lead + "</w:t>" + (scenario === "break" || scenario === "last" ? "<w:br/>" : "") + picture +
        "<w:t>" + (scenario === "last" ? "" : "Last");
      let xml = paragraph(content) + paragraph("Next");
      if (scenario === "indent") xml = xml.replace("<w:pPr>", '<w:pPr><w:ind w:left="400" w:firstLine="180"/>')
        .replace('w:line="400" w:lineRule="exact"', 'w:line="288" w:lineRule="auto"');
      return (await paths(story, picture, false, xml)).map(({ canvasDocument }) =>
        canvasDocument.pages.map(page => page.elements.map(e => ({
          text: e.textRuns?.map(r => r.inlinePicture ? "*" : r.text).join(""),
          image: !!e.imageRef, bounds: e.bounds,
        })).sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)));
    };
    const dml = asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="' + width * 12700 + '" cy="' + height * 12700 + '"'));
    const target = await measure(dml);
    expect(target[0].flat().some(e => e.image && e.bounds.height === height)).toBe(true);
    const legacy = inlineVmlImage.replace("12pt;height:8pt", width + "pt;height:" + height + "pt");
    expect(await measure(legacy)).toEqual(target);
  });

it.each(["same", "separate", "after", "header", "footer"])(
  "keeps a floating picture out of inline VML line measurement in %s", async scenario => {
    const story = scenario === "header" || scenario === "footer" ? scenario : "body";
    const measure = async (inline: string, floating: string) => {
      let objects = scenario === "after" ? inline + floating : floating + inline;
      if (scenario === "same") objects = objects.replace("</w:pict><w:pict>", "");
      const lines = paragraph("Start</w:t><w:br/><w:t>North</w:t>" + objects + "<w:t>End")
        .replace('w:line="400" w:lineRule="exact"', 'w:line="300" w:lineRule="auto"');
      const results = await paths(story, objects, false, lines + paragraph("Next"));
      return results.map(({ canvasDocument }) => {
        const items = canvasDocument.pages[0].elements;
        expect(items.filter(e => e.imageRef && e.bounds.width === 80)).toHaveLength(1);
        const widths = items.flatMap(e => e.imageRef ? [e.bounds.width] :
          (e.textRuns ?? []).flatMap(r => r.inlinePicture?.widthPt ?? []));
        expect(widths.sort((a, b) => a - b)).toEqual([12, 80]);
        return items.map(e => ({ text: e.textRuns?.map(r => r.inlinePicture ? "*" : r.text).join(""), bounds: e.bounds }))
          .sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
      });
    };
    const icon = asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="152400" cy="101600"'));
    expect(await measure(inlineVmlImage, vml)).toEqual(await measure(icon, drawing));
  });

it.each(["drawing", "vml", "stroke", "shadow"])(
  "respects paragraph line height with only a %s picture", async kind => {
    const decoration = kind === "stroke" ? ' strokecolor="#FF0000" strokeweight="1pt"' : "";
    const shadow = kind === "shadow" ? '<v:shadow on="t" color="#666666"/>' : "";
    const picture = kind === "drawing"
      ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="304800" cy="152400"'))
      : inlineVmlImage.replace("<v:shape", "<v:shape" + decoration)
        .replace("12pt;height:8pt", "24pt;height:12pt").replace("</v:shape>", shadow + "</v:shape>");
    for (const rule of ["exact", "atLeast"]) {
      const row = paragraph("").replace("<w:t></w:t>", picture).replace("exact", rule);
      const xml = row.repeat(4) + paragraph("Next");
      for (const { canvasDocument } of await paths("body", picture, false, xml)) {
        const items = canvasDocument.pages[0].elements;
        const images = items.filter(e => e.imageRef);
        expect(images.map(e => e.bounds.height)).toEqual([12, 12, 12, 12]);
        const top = images.map(e => e.bounds.y).sort((a, b) => a - b);
        expect(top.slice(1).map((y, i) => y - top[i])).toEqual([20, 20, 20]);
        if (rule === "exact") expect(top[0]).toBe(44);
        expect(items.find(e => e.textRuns?.[0].text === "Next")?.bounds.y).toBe(120);
      }
    }
  });

it("paginates picture-only paragraphs at their fixed line spacing", async () => {
  const row = paragraph("").replace("<w:t></w:t>", inlineVmlImage);
  const xml = row.repeat(19) + paragraph("Next");
  for (const { canvasDocument } of await paths("body", inlineVmlImage, false, xml)) {
    const pages = canvasDocument.pages;
    expect(pages.map(p => p.elements.filter(e => e.imageRef).length)).toEqual([18, 1]);
    expect(pages[1].elements.find(e => e.textRuns?.[0].text === "Next")?.bounds.y).toBe(60);
  }
});

it("keeps plain VML image paragraphs editable without flattening a rotated frame", async () => {
  for (const rotated of [false, true]) {
    const logo = rotated ? inlineVmlImage.replace("width:", "rotation:15;width:") : inlineVmlImage;
    const line = paragraph("Alpha</w:t></w:r><w:r>" + logo + "</w:r><w:r><w:t>Beta")
      .replaceAll("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="20"/></w:rPr>')
      .replace('w:line="400" w:lineRule="exact"', 'w:line="300" w:lineRule="auto"');
    const [direct, via] = await paths("body", logo, false, paragraph("Lead") + line + paragraph("Next"));
    if (rotated) {
      expect(direct.canvasDocument.pages[0].wordBody).toBeUndefined();
      expect(direct.canvasDocument.pages[0].elements.find(e => e.imageRef)?.inlineRow).toBeUndefined();
      continue;
    }
    for (const page of [direct.canvasDocument.pages[0], via.canvasDocument.pages[0]]) {
      expect(page.wordBody?.paragraphs).toHaveLength(3);
      expect(page.elements.filter(e => e.inlineRow)).toHaveLength(3);
    }
  }
});

it.each(["anchor", "body", "header", "footer", "cell", "bare-id"])("binds the legacy image relationship in %s", async kind => {
  const story = kind === "header" || kind === "footer" ? kind : "body";
  const xml = (kind === "anchor" ? vml : inlineVmlImage).replace('r:id="logo"', kind === "bare-id" ? 'id="logo"' : 'o:relid="logo"');
  for (const { canvasDocument, hwpxBuffer } of await paths(story, xml, kind === "cell")) {
    const items = canvasDocument.pages[0].elements;
    const refs = items.flatMap(e => {
      const runs = [...(e.textRuns ?? []), ...(e.tableData?.cells.flat().flatMap(c => c.textRuns) ?? [])];
      return [...(e.imageRef ? [e.imageRef] : []), ...runs.flatMap(r => r.inlinePicture?.imageRef ?? [])];
    });
    expect(refs).toHaveLength(1);
    expect(Buffer.from(canvasDocument.resources[refs[0]].data)).toEqual(pixel);
    const output = await JSZip.loadAsync(hwpxBuffer!);
    expect((await output.file("Contents/section0.xml")!.async("string")).match(/<hp:pic\b/g)).toHaveLength(1);
  }
});

it.each(["anchor", "inline", "vml", "cell"])("preserves signed bounds beyond the source image in %s", async kind => {
  for (const [edges, clip] of [
    [[-.5, 1.125, 1.125, -.5], [-37, -9, 84, 113]],
    [[1.125, -.5, -.5, 1.125], [84, 113, -37, -9]],
    [[-.000001, 1, 1, -.000001], [-1, 0, 75, 76]],
  ]) {
    const sides = ["left", "top", "right", "bottom"];
    const attrs = (legacy: boolean) => sides.map((s, i) =>
      (legacy ? "crop" + s : s[0]) + '="' + (edges[i] * 100).toFixed(6) + '%"').join(" ");
    const dml = croppedDrawing(attrs(false));
    const image = kind === "anchor" ? dml : kind === "inline" ? asInline(dml) :
      (kind === "vml" ? vml : inlineVmlImage).replace("r:id=", attrs(true) + " r:id=");
    for (const { hwpxBuffer } of await paths("body", image)) {
      const output = await JSZip.loadAsync(hwpxBuffer!);
      const xml = await output.file("Contents/section0.xml")!.async("string");
      const match = xml.match(/<hp:imgClip left="(-?\d+)" right="(-?\d+)" top="(-?\d+)" bottom="(-?\d+)"/)!;
      expect(match.slice(1).map(Number)).toEqual(clip);
    }
  }
});

it.each(["anchor", "inline"])("uses the same minimum strip for an inverted %s crop across exports", async kind => {
  const dml = croppedDrawing('l="60000" r="70000" t="80000" b="75000"');
  for (const { hwpxBuffer } of await paths("body", kind === "anchor" ? dml : asInline(dml))) {
    const output = await JSZip.loadAsync(hwpxBuffer!);
    expect(await output.file("Contents/section0.xml")!.async("string"))
      .toContain('<hp:imgClip left="45" right="46" top="60" bottom="61"/>');
  }
});

it.each(["drawing", "vml"])("uses a minimum line advance for %s pictures in a cell without text", async kind => {
  const icon = kind === "drawing" ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="304800" cy="152400"')) :
    inlineVmlImage.replace("12pt;height:8pt", "24pt;height:12pt");
  for (const n of [4, 11]) {
    const row = paragraph("").replace("<w:t></w:t>", icon).replace("exact", "atLeast");
    const results = await paths("body", icon, true, row.repeat(n));
    for (const { canvasDocument } of results) {
      const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
      expect(table.rowHeightsPt).toEqual([20 * n]);
      expect(table.cells[0][0].textRuns.filter(r => r.inlinePicture)).toHaveLength(n);
    }
  }
});

it.each(["drawing", "vml"])("measures automatic spacing for %s picture paragraphs like zero-padding cells", async kind => {
  const icon = kind === "drawing" ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="304800" cy="152400"')) :
    inlineVmlImage.replace("12pt;height:8pt", "24pt;height:12pt");
  for (const [line, pitch] of [[240, 14], [360, 20], [480, 26]]) {
    const row = paragraph("").replace("<w:t></w:t>", icon)
      .replace('w:line="400" w:lineRule="exact"', 'w:line="' + line + '" w:lineRule="auto"');
    for (const { canvasDocument } of await paths("body", icon, false, row.repeat(4) + paragraph("Next"))) {
      const items = canvasDocument.pages[0].elements;
      expect(items.filter(e => e.imageRef).map(e => e.bounds.y)).toEqual([0, 1, 2, 3].map(i => 40 + i * pitch));
      expect(items.find(e => e.textRuns?.[0].text === "Next")?.bounds.y).toBe(40 + 4 * pitch);
    }
    for (const { canvasDocument } of await paths("body", icon, true, row.repeat(4))) {
      const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
      expect(table.rowHeightsPt).toEqual([4 * pitch]);
    }
  }
});

it.each(["body", "header", "footer"])("advances automatic picture lines in the %s with tab stops but no tab text", async story => {
  const icon = inlineVmlImage;
  const row = paragraph("").replace("<w:t></w:t>", icon + "<w:br/>" + icon)
    .replace("<w:spacing", '<w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs><w:spacing')
    .replace('w:line="400" w:lineRule="exact"', 'w:line="360" w:lineRule="auto"');
  for (const { canvasDocument } of await paths(story, icon, false, row.repeat(2))) {
    const tops = canvasDocument.pages[0].elements.filter(e => e.imageRef).map(e => e.bounds.y).sort((a, b) => a - b);
    expect(tops).toHaveLength(4);
    expect(tops.slice(1).map((y, i) => y - tops[i])).toEqual([18, 18, 18]);
  }
});

const markedPictures = (content: string, rule = "auto") => paragraph("").replace("<w:t></w:t>",
  '<w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="72"/></w:rPr>' + content)
  .replace('w:line="400" w:lineRule="exact"', 'w:line="240" w:lineRule="' + rule + '"')
  .replace("</w:pPr>", '<w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="28"/></w:rPr></w:pPr>');

it("uses the paragraph mark and tallest image for each automatic line, independent of the editing font", async () => {
  const icon = inlineVmlImage;
  const large = icon.replace("height:8pt", "height:12pt");
  const row = markedPictures(icon + large + "<w:br/>" + large + icon);
  // Calibri 14pt has a 17.09pt pitch and a 13.33pt ascent.
  for (const { canvasDocument } of await paths("body", icon, false, row + paragraph("Next"))) {
    const items = canvasDocument.pages[0].elements;
    const images = items.filter(e => e.imageRef);
    expect(images).toHaveLength(4);
    const bottoms = images.map(e => e.bounds.y + e.bounds.height).sort((a, b) => a - b);
    for (const [i, bottom] of bottoms.entries()) expect(bottom).toBeCloseTo(i < 2 ? 53.33 : 70.42, 2);
    expect(items.find(e => e.textRuns?.[0].text === "Next")?.bounds.y).toBeCloseTo(74.18, 2);
  }
  for (const { canvasDocument, hwpxBuffer } of await paths("body", icon, true, row)) {
    const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.rowHeightsPt?.[0]).toBeCloseTo(34.18, 2);
    const hwpx = await JSZip.loadAsync(hwpxBuffer!);
    expect(await hwpx.file("Contents/section0.xml")!.async("string")).toMatch(/<hp:cellMargin\b[^>]* top="133"/);
    expect(await hwpx.file("Contents/header.xml")!.async("string")).toContain('<hh:lineSpacing type="PERCENT" value="142"');
  }
});

it.each(["auto", "exact", "atLeast"])("retains %s picture cell mark fonts across two Word exports", async rule => {
  const row = markedPictures(inlineVmlImage, rule);
  for (const { canvasDocument } of await paths("body", inlineVmlImage, true, row)) {
    const pkg = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(canvasDocument));
    const xml = await pkg.file("word/document.xml")!.async("string");
    expect(xml).toMatch(/<w:rPr><w:rFonts w:ascii="Calibri"[^>]*\/><w:sz w:val="28"\/><\/w:rPr>\s*<\/w:pPr>/);
  }
});

it("uses the ending break for an empty picture line and the mark for a final empty line", async () => {
  const breaks = '</w:r><w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="44"/></w:rPr><w:br/><w:br/>';
  const row = markedPictures(inlineVmlImage + breaks + inlineVmlImage + "<w:br/>");
  // The two picture lines and the final mark use Calibri 14pt. Only the middle line uses Arial 22pt.
  const height = (3 * 14 * 2500 + 22 * 2355) / 2048;
  for (const { canvasDocument } of await paths("body", inlineVmlImage, false, row + paragraph("Next"))) {
    const items = canvasDocument.pages[0].elements;
    expect(items.find(e => e.textRuns?.[0].text === "Next")?.bounds.y).toBeCloseTo(40 + height, 1);
  }
  for (const { canvasDocument } of await paths("body", inlineVmlImage, true, row)) {
    const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.rowHeightsPt?.[0]).toBeCloseTo(height, 1);
  }
});

it("keeps a small first picture on its baseline when the next picture wraps in a cell", async () => {
  const icon = inlineVmlImage.replace("width:12pt", "width:90pt");
  const row = markedPictures(icon + icon.replace("height:8pt", "height:24pt"));
  for (const { canvasDocument, hwpxBuffer } of await paths("body", icon, true, row)) {
    const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
    expect(table.cells[0][0].paragraphLayouts?.[0].autoLines?.count).toBe(2);
    const hwpx = await JSZip.loadAsync(hwpxBuffer!);
    expect(await hwpx.file("Contents/section0.xml")!.async("string")).toMatch(/<hp:cellMargin\b[^>]* top="533"/);
  }
});

it.each(["drawing", "vml"])("keeps fixed %s picture baselines when empty lines have no explicit mark", async kind => {
  const icon = (height: number) => kind === "drawing"
    ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="304800" cy="' + height * 12700 + '"'))
    : inlineVmlImage.replace("height:8pt", "height:" + height + "pt");
  for (const [first, second] of [[5, 24], [24, 5], [5, 12]]) {
    for (const end of [1, 2]) {
      const row = paragraph("").replace('w:line="400"', 'w:line="600"')
        .replace("<w:t></w:t>", icon(first) + "<w:br/>" + icon(second) + "<w:br/>".repeat(end));
      for (const { canvasDocument, hwpxBuffer } of await paths("body", icon(first), true, row)) {
        const table = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!;
        expect(table.rowHeightsPt).toEqual([30 * (2 + end)]);
        const cell = table.cells[0][0];
        const boxes = cell.paragraphLayouts?.[0].wrappedLines?.boxes;
        expect(boxes?.map(b => b.heightPt)).toEqual([first, second, ...Array(end).fill(10)]);
        const section = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
        const margin = section.match(/<hp:cellMargin\b[^>]* top="(\d+)"/);
        expect(margin?.[1] ?? "0").toBe(String((24 - Math.max(first, second)) * 100));
      }
    }
  }
});

async function characterStyles(buffer: Uint8Array) {
  const pkg = await JSZip.loadAsync(buffer);
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const styles = [...header.matchAll(/<hh:charPr id="(\d+)"[^>]*>[\s\S]*?<\/hh:charPr>/g)];
  const refs = new Set(Array.from((header + section).matchAll(/\bcharPrIDRef="(\d+)"/g), m => Number(m[1])));
  expect(styles.map(m => Number(m[1]))).toEqual(styles.map((_, i) => i));
  expect(Number(header.match(/<hh:charProperties itemCnt="(\d+)"/)?.[1])).toBe(styles.length);
  expect([...refs].sort((a, b) => a - b)).toEqual(styles.map((_, i) => i));
  expect(header).toMatch(/<hh:style\b[^>]*engName="Normal"[^>]*charPrIDRef="0"/);
  return { section, resolve: (id: string) => styles[Number(id)][0] };
}

it.each(["drawing", "vml"])("emits only referenced HWPX styles for %s pictures and their trailing blank lines", async kind => {
  const icon = (h: number) => kind === "drawing"
    ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="304800" cy="' + h * 12700 + '"'))
    : inlineVmlImage.replace("height:8pt", "height:" + h + "pt");
  const row = paragraph("").replace('w:line="400"', 'w:line="600"')
    .replace("<w:t></w:t>", icon(5) + "<w:br/>" + icon(24) + "<w:br/><w:br/>");
  for (const { hwpxBuffer } of await paths("body", icon(5), true, row + paragraph("Next"))) {
    const { section, resolve } = await characterStyles(hwpxBuffer!);
    const runs = [...section.matchAll(/<hp:run charPrIDRef="(\d+)">(<hp:pic\b|<hp:t\/>|<hp:t>Next)/g)];
    expect(runs.map(m => m[2])).toEqual(["<hp:pic", "<hp:pic", "<hp:t/>", "<hp:t/>", "<hp:t>Next"]);
    expect(resolve("0")).toContain('height="1000"');
    expect(resolve(runs[4][1])).toContain('<hh:offset hangul="0"');
  }
});

it.each(["body", "header", "footer"])("keeps %s text styles after removing the unused style of a manual break", async story => {
  const part = (sz: number, color: string, content: string) =>
    '<w:r><w:rPr><w:sz w:val="' + sz + '"/><w:color w:val="' + color + '"/></w:rPr>' + content + '</w:r>';
  const row = "<w:p>" + part(20, "112233", "<w:t>First</w:t>") + part(36, "445566", "<w:br/>") +
    part(24, "778899", "<w:t>Last</w:t>") + "</w:p>";
  for (const { hwpxBuffer } of await paths(story, "", true, row)) {
    const { section, resolve } = await characterStyles(hwpxBuffer!);
    for (const [word, color] of [["First", "112233"], ["Last", "778899"]]) {
      const run = section.match(new RegExp('<hp:run charPrIDRef="(\\d+)"><hp:t>' + word + '</hp:t>'));
      expect(resolve(run![1])).toContain('textColor="#' + color + '"');
    }
  }
});

it("remaps double-digit IDs without treating escaped text as HWPX markup", async () => {
  const literal = '&lt;hp:run charPrIDRef=&quot;1&quot;&gt;';
  const label = (i: number) => i === 0 ? literal : "Item " + i;
  const color = (i: number) => (100000 + i).toString();
  const run = (i: number, content: string) =>
    '<w:r><w:rPr><w:color w:val="' + color(i) + '"/></w:rPr>' + content + '</w:r>';
  const row = "<w:p>" + Array.from({ length: 12 }, (_, i) =>
    (i ? run(100 + i, "<w:br/>") : "") + run(i, "<w:t>" + label(i) + "</w:t>")).join("") + "</w:p>";
  for (const { hwpxBuffer } of await paths("body", "", true, row)) {
    const { section, resolve } = await characterStyles(hwpxBuffer!);
    const runs = [...section.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]+)<\/hp:t>/g)];
    expect(runs.map(m => m[2])).toEqual(Array.from({ length: 12 }, (_, i) => label(i)));
    for (const [i, match] of runs.entries()) expect(resolve(match[1])).toContain('textColor="#' + color(i) + '"');
  }
});

function wrappedPictures(sequence: string, kind: string) {
  const icon = (height: number) => kind === "drawing"
    ? asInline(drawing.replace('cx="1016000" cy="381000"', 'cx="1143000" cy="' + height * 12700 + '"'))
    : inlineVmlImage.replace("12pt;height:8pt", "90pt;height:" + height + "pt");
  const content = Array.from(sequence, c => c === "|" ? "<w:br/>" : icon(c === "s" ? 5 : 24)).join("");
  return paragraph("").replace("<w:t></w:t>", content)
    .replace('w:line="400" w:lineRule="exact"', 'w:line="240" w:lineRule="auto"');
}

async function cellPictureSpacing(buffer: Uint8Array) {
  const pkg = await JSZip.loadAsync(buffer);
  const section = await pkg.file("Contents/section0.xml")!.async("string");
  const header = await pkg.file("Contents/header.xml")!.async("string");
  const cell = section.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
  return Array.from(cell.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"[^>]*>([\s\S]*?)<\/hp:p>/g), m => {
    const style = header.match(new RegExp('<hh:paraPr id="' + m[1] + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0];
    const [, type, value] = style.match(/<hh:lineSpacing type="(\w+)" value="(\d+)"/)!;
    const before = Number(style.match(/<hc:prev value="(-?\d+)"/)![1]) / 200;
    return { pictures: m[2].match(/<hp:pic\b/g)?.length ?? 0, type, value: Number(value), before };
  });
}

it.each(["drawing", "vml"])("keeps %s wraps editable and positions the picture after a manual break", async kind => {
  // The two picture tops are 7pt apart. The next hard line needs 31pt
  // instead of 24 + 2, so only that boundary gets an extra 5pt.
  const row = wrappedPictures("st|s", kind);
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    const [first, second, ...rest] = await cellPictureSpacing(hwpxBuffer!);
    expect(first).toMatchObject({ pictures: 2, type: "BETWEEN_LINES", value: 400 });
    expect(second).toMatchObject({ pictures: 1, before: 5 });
    expect(rest).toEqual([]);
  }
});

it.each(["st", "ts"])("corrects the next paragraph after a wrapped %s picture pair", async pair => {
  const row = wrappedPictures(pair, "vml") + wrappedPictures("s", "vml");
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    const [first, second] = await cellPictureSpacing(hwpxBuffer!);
    // The first paragraph occupies 12 + 26pt. Its top inset is 5pt for
    // the short first picture, zero for the tall one. The next inset is 5pt.
    const advance = first.type === "PERCENT" ? 29 * first.value / 100 : 29 + first.value / 100;
    expect(advance + second.before).toBeCloseTo(pair === "st" ? 38 : 43, 2);
  }
});

it("fits all three wrapped picture tops instead of stretching the final interval", async () => {
  const row = wrappedPictures("sts", "drawing");
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    // Desired top offsets 0, 7, 38pt. A 132% pitch gives 0, 6.6, 38.28pt.
    expect(await cellPictureSpacing(hwpxBuffer!)).toEqual([
      { pictures: 3, type: "PERCENT", value: 132, before: 0 },
    ]);
  }
});

it("keeps separate gaps for consecutive wrapped lines and only adjusts the final break", async () => {
  const row = wrappedPictures("st|ts|t", "vml");
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    const [first, second, last] = await cellPictureSpacing(hwpxBuffer!);
    expect(first).toMatchObject({ pictures: 2, type: "BETWEEN_LINES", value: 400 });
    expect(second).toMatchObject({ pictures: 2, type: "BETWEEN_LINES", value: 1400, before: 0 });
    expect(last).toMatchObject({ pictures: 1, before: -5 });
  }
});

it("limits the worst adjacent gap when fitting four automatic picture lines", async () => {
  const row = wrappedPictures("stts", "drawing").replace("</w:pPr>",
    '<w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="20"/></w:rPr></w:pPr>');
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    // At 123% the largest cumulative error is smaller, but the middle
    // interval misses by 2.84pt, worse than the original maximum of 2.41pt.
    expect(await cellPictureSpacing(hwpxBuffer!)).toEqual([
      { pictures: 4, type: "PERCENT", value: 121, before: 0 },
    ]);
  }
});

it.each(["s|t", "st|t"])("carries the final hard line's inset into a new paragraph after %s", async sequence => {
  const row = wrappedPictures(sequence, "vml") + wrappedPictures("s", "vml");
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    const [, tall, next] = await cellPictureSpacing(hwpxBuffer!);
    // A 24pt picture uses a 26pt line. The next 5pt picture starts
    // another 5pt below its line top, including percentage rounding.
    expect(tall.type).toBe("PERCENT");
    expect(24 * tall.value / 100 + next.before).toBeCloseTo(31, 2);
  }
});

it.each(["ts", "st", "ss"])("ends a wrapped %s group at the start of the following unmeasured text", async pair => {
  const row = wrappedPictures(pair, "vml").replace("height:24pt", "height:40pt") +
    paragraph("Next").replace('w:line="400" w:lineRule="exact"', 'w:line="240" w:lineRule="auto"');
  for (const { canvasDocument, hwpxBuffer } of await paths("body", row, true, row)) {
    const cell = canvasDocument.pages[0].elements.find(e => e.tableData)!.tableData!.cells[0][0];
    expect(cell.paragraphLayouts?.[1].autoLines?.metrics).toBeUndefined();
    const [first, next] = await cellPictureSpacing(hwpxBuffer!);
    const height = pair === "ss" ? 10 : 45;
    const pitch = first.type === "PERCENT" ? height * first.value / 100 : height + first.value / 100;
    const inset = pair.startsWith("s") ? 5 : 0;
    expect(inset + pitch + next.before).toBeCloseTo(pair === "ss" ? 24 : 54, 2);
  }
});

it.each(["drawing", "vml"])("keeps %s picture pitch after repeated manual breaks", async kind => {
  const row = wrappedPictures(Array(8).fill("t").join("|"), kind);
  for (const { hwpxBuffer } of await paths("body", row, true, row)) {
    const lines = await cellPictureSpacing(hwpxBuffer!);
    expect(lines).toHaveLength(8);
    let y = 0;
    for (const [i, line] of lines.entries()) {
      y += line.before;
      expect(y).toBeCloseTo(26 * i, 2);
      y += line.type === "PERCENT" ? 24 * line.value / 100 : 24 + line.value / 200;
    }
  }
});
