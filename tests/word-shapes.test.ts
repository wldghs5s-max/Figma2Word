import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const picture = (kind: string) => '<w:drawing><wp:anchor relativeHeight="15"><wp:positionH relativeFrom="page"><wp:posOffset>381000</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="page"><wp:posOffset>635000</wp:posOffset></wp:positionV><wp:extent cx="1778000" cy="762000"/>' +
  '<wp:docPr id="23" name="Approval"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
  '<wps:wsp><wps:spPr><a:prstGeom prst="' + kind + '"/><a:solidFill><a:srgbClr val="205099"/></a:solidFill>' +
  '<a:ln w="25400"><a:solidFill><a:srgbClr val="102030"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' +
  '<w:t>Planned</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr anchor="ctr" lIns="91440"/>' +
  '</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
const fallback = '<w:pict><v:roundrect id="older" arcsize="10923f" style="width:140pt;height:60pt;position:absolute" fillcolor="#205099"/></w:pict>';
const choice = (xml: string) => '<mc:AlternateContent><mc:Choice Requires="wps">' + xml +
  '</mc:Choice><mc:Fallback>' + fallback + '</mc:Fallback></mc:AlternateContent>';

async function convert(xml: string) {
  const pkg = new JSZip().file("word/document.xml", '<w:document><w:body><w:p><w:r>' + xml + '</w:r></w:p></w:body></w:document>');
  return new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
}

it.each(["anchor", "docPr", "inline"])("omits a hidden %s drawing without losing the surrounding run", async kind => {
  let xml = picture("rect").replace("Planned", "Private");
  if (kind === "inline") {
    xml = xml.replace(/<wp:anchor[\s\S]*?<wp:extent/, "<wp:inline><wp:extent").replace("</wp:anchor>", "</wp:inline>");
  }
  xml = kind === "anchor" ? xml.replace("<wp:anchor ", '<wp:anchor hidden="true" ')
    : xml.replace("<wp:docPr ", "<wp:docPr hidden = '1' ");
  const { canvasDocument, hwpxBuffer } = await convert("<w:t>Pre</w:t>" + choice(xml) + "<w:t>Post</w:t>");
  const elements = canvasDocument.pages[0].elements;
  expect(elements).toHaveLength(1);
  expect(elements[0].textRuns?.map(r => r.text).join("")).toBe("PrePost");
  const docx = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(canvasDocument));
  const hwpx = await JSZip.loadAsync(hwpxBuffer!);
  expect(await docx.file("word/document.xml")!.async("string")).not.toContain("Private");
  expect(await hwpx.file("Contents/section0.xml")!.async("string")).not.toContain("Private");
});

function textBox(paragraphs: string, cell = false) {
  return '<w:pict><v:rect id="s_0_0" o:spid="_x0000_s1200" alt="' + (cell ? "flow_tbl_0_c_0_0" : "Label") +
    '" style="position:absolute;margin-left:20pt;margin-top:80pt;width:270pt;height:160pt" filled="f" stroked="f">' +
    '<v:textbox inset="0,0,0,0"><w:txbxContent>' + paragraphs + '</w:txbxContent></v:textbox></v:rect></w:pict>';
}

it.each(["left", "center", "right"])("keeps an imported label's actual width across %s aligned exports", async align => {
  const p = '<w:p><w:pPr><w:jc w:val="' + align + '"/></w:pPr><w:r><w:t>결재 상태</w:t></w:r></w:p>';
  const shape = textBox(p).replace("height:160pt", "height:14pt;mso-wrap-style:none");
  let result = await convert(shape);
  for (let pass = 0; pass < 3; pass++) {
    const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    result = await new CanvasPipeline().convertDocxToHwpx(bytes);
    const [label] = result.canvasDocument.pages[0].elements;
    expect(label.bounds).toEqual({ x: 20, y: 80, width: 270, height: 14 });
    expect(label.paragraphAlign).toBe(align);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section).toContain('lastWidth="27000"');
  }
});

it("does not enlarge the painted background of a one-line DrawingML shape", async () => {
  const doc = await convert(picture("rect").replace('cy="762000"', 'cy="177800"'));
  const bytes = await new DocxCanvasRenderer().renderToBuffer(doc.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(bytes);
  expect(via.canvasDocument.pages[0].elements[0].bounds).toEqual({ x: 30, y: 50, width: 140, height: 14 });
});

it.each([
  ["square", "f", "exact", 240, "1", false],
  ["none", "t", "atLeast", 340, "0", true],
  ["none", "f", "auto", 280, "", false],
] as const)("keeps the imported VML wrap %s, fit %s and %s line rule", async (wrap, fit, rule, line, toggle, paint) => {
  const wordWrap = toggle ? '<w:wordWrap w:val="' + toggle + '"/>' : "";
  const spacing = 'w:line="' + line + '" w:lineRule="' + rule + '"';
  const props = '<w:pPr>' + wordWrap + '<w:spacing ' + spacing + '/></w:pPr>';
  const shape = textBox('<w:p>' + props + '<w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>Details</w:t></w:r></w:p>')
    .replace("height:160pt", "height:16pt;mso-wrap-style:" + wrap)
    .replace("<v:textbox ", '<v:textbox style="mso-fit-shape-to-text:' + fit + '" ')
    .replace('filled="f"', paint ? 'filled="t" fillcolor="#BBCCFF"' : 'filled="f"');
  let result = await convert(shape);
  for (let pass = 0; pass < 3; pass++) {
    const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    const xml = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    expect(xml).toContain("mso-wrap-style:" + wrap);
    expect(xml).toContain("mso-fit-shape-to-text:" + fit);
    expect(xml).toContain(spacing);
    expect(xml.match(/<w:wordWrap\b[^>]*>/)?.[0] ?? "").toBe(wordWrap);
    result = await new CanvasPipeline().convertDocxToHwpx(bytes);
    expect(result.canvasDocument.pages[0].elements[0].textRuns![0].lineHeightRule).toBe(rule);
  }
});

it.each(["VML", "DrawingML"])("preserves blank paragraphs and distinct manual breaks in %s text", async kind => {
  const body = '<w:p/><w:p><w:r><w:t>One</w:t><w:br/></w:r></w:p><w:p></w:p><w:p w:rsidR="12345678"/>' +
    '<w:p><w:r><w:t>Two</w:t></w:r></w:p><w:p/>';
  const input = kind === "VML" ? textBox(body) : picture("rect").replace(
    /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/, "<w:txbxContent>" + body + "</w:txbxContent>");
  const direct = await convert(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const result of [direct, via]) {
    expect(result.canvasDocument.pages[0].elements[0].textRuns?.map(r => r.text).join("")).toBe("\nOne\n\n\n\nTwo\n");
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const lines = section.match(/<hp:subList\b[\s\S]*?<\/hp:subList>/)?.[0];
    expect(lines?.match(/<hp:p\b/g)).toHaveLength(7);
  }
});

it("retains self-closing paragraphs at both edges and inside a saved Word cell", async () => {
  const input = textBox('<w:p/><w:p><w:r><w:t>A</w:t></w:r></w:p><w:p w:rsidR="12345678"/>' +
    '<w:p/><w:p><w:r><w:t>B</w:t></w:r></w:p><w:p/>', true);
  const direct = await convert(input);
  const docx = await new DocxCanvasRenderer().renderToBuffer(direct.canvasDocument);
  const via = await new CanvasPipeline().convertDocxToHwpx(docx);
  for (const result of [direct, via]) {
    const cell = result.canvasDocument.pages[0].elements[0].tableData!.cells[0][0];
    expect(cell.paragraphs?.map(p => p.map(r => r.text).join(""))).toEqual(["", "A", "", "", "B", ""]);
  }
});

it.each([false, true])("renders a Word shape once with its editable label (compatibility copy: %s)", async withFallback => {
  const src = picture("roundRect");
  const result = await convert(withFallback ? choice(src) : src);
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements).toHaveLength(1);
  expect(elements[0]).toMatchObject({ type: "card", bounds: { x: 30, y: 50, width: 140, height: 60 },
    style: { fillColor: "#205099", strokeColor: "#102030", strokeWidth: 2 }, verticalAlign: "center",
    paragraphAlign: "center", textRuns: [{ text: "Planned", color: "#FFFFFF", fontWeight: 700 }] });
  expect(elements[0].style.cornerRadius).toBeCloseTo(10);
  const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section.match(/<hp:rect\b/g)).toHaveLength(1);
  expect(section).toContain('<hp:t>Planned</hp:t>');
});

it("uses the compatibility shape for unsupported geometry and decodes Word fixed-point corner radii", async () => {
  for (const input of [choice(picture("cloud")), fallback, fallback.replace("10923f", "16.667%")]) {
    const elements = (await convert(input)).canvasDocument.pages[0].elements;
    expect(elements).toHaveLength(1);
    expect(elements[0].id).toBe("older");
    expect(elements[0].style.cornerRadius).toBeCloseTo(10);
  }
});

it.each(["", '<w:jc w:val="center"/>'])("resolves VML paragraph alignment through its style before applying %j", async direct => {
  const caption = '<w:p><w:pPr><w:pStyle w:val="Caption"/>' + direct + '</w:pPr><w:r><w:t>Note</w:t></w:r></w:p>';
  const pkg = new JSZip().file("word/document.xml",
    "<w:document><w:body><w:p><w:r>" + textBox(caption) + "</w:r></w:p></w:body></w:document>")
    .file("word/styles.xml", '<w:styles><w:style w:type="paragraph" w:styleId="Caption"><w:pPr>' +
      '<w:jc w:val="right"/></w:pPr></w:style></w:styles>');
  const pipeline = new CanvasPipeline();
  const result = await pipeline.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const via = await pipeline.convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument));
  for (const { canvasDocument } of [result, via]) {
    expect(canvasDocument.pages[0].elements[0].paragraphAlign).toBe(direct ? "center" : "right");
  }
});

it.each([false, true])("decodes native and fallback names once, including numeric character references (native=%s)", async native => {
  const encoded = "결재 &#38; A &quot;x&quot; &#x1F4DD; &amp;lt;";
  const xml = native ? picture("rect").replace("Approval", encoded)
    : fallback.replace('id="older"', 'id="old&amp;id" name="' + encoded + '"');
  const result = await convert(xml);
  const [element] = result.canvasDocument.pages[0].elements;
  expect(element.name).toBe('결재 & A "x" 📝 &lt;');
  if (!native) expect(element.id).toBe("old&id");
});

it.each([
  ["VML", "direct"], ["DrawingML", "direct"], ["VML", "style"], ["DrawingML", "style"],
  ["VML", "reset"], ["DrawingML", "reset"],
] as const)("keeps a single %s paragraph's %s indent independent of the shape height", async (kind, source) => {
  const ind = '<w:ind w:left="240" w:right="140" w:hanging="80"/>';
  const pr = source === "direct" ? ind : '<w:pStyle w:val="Caption"/>' +
    (source === "reset" ? '<w:ind w:start="0" w:end="0" w:firstLine="0"/>' : "");
  const para = '<w:p><w:pPr>' + pr + '<w:spacing w:line="400" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:t>Note</w:t><w:br/><w:t>Details</w:t></w:r></w:p>';
  const box = kind === "VML" ? textBox(para) : picture("rect").replace(
    /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/, "<w:txbxContent>" + para + "</w:txbxContent>");
  const pkg = new JSZip().file("word/document.xml", "<w:document><w:body><w:p><w:r>" + box + "</w:r></w:p></w:body></w:document>")
    .file("word/styles.xml", '<w:styles><w:style w:type="paragraph" w:styleId="Caption"><w:pPr>' + ind + '</w:pPr></w:style></w:styles>');
  let bytes = await pkg.generateAsync({ type: "nodebuffer" });
  for (let i = 0; i < 2; i++) {
    const result = await new CanvasPipeline().convertDocxToHwpx(bytes);
    const element = result.canvasDocument.pages[0].elements[0];
    const reset = source === "reset";
    expect(element.paragraphIndent ?? { leftPt: 0, rightPt: 0, firstLinePt: 0 }).toEqual(
      reset ? { leftPt: 0, rightPt: 0, firstLinePt: 0 } : { leftPt: 8, rightPt: 7, firstLinePt: -4 });
    expect(element.textRuns!.some(r => r.shapeParagraphEnd)).toBe(false);
    const hp = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await hp.file("Contents/header.xml")!.async("string");
    const section = await hp.file("Contents/section0.xml")!.async("string");
    const lines = section.match(/<hp:subList\b[\s\S]*?<\/hp:subList>/)![0];
    const formats = [...lines.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(([, id]) =>
      header.match(new RegExp('<hh:paraPr id="' + id + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0]);
    expect(formats.map(f => Number(f.match(/intent value="(-?\d+)"/)![1]))).toEqual([reset ? 0 : -800, 0]);
    expect(formats.map(f => Number(f.match(/left value="(\d+)"/)![1]))).toEqual(reset ? [0, 0] : [1600, 2400]);
    bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    const xml = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    expect(xml.includes(ind)).toBe(!reset);
  }
});

it.each([
  ["VML", 2, 69, 8], ["DrawingML", 2, 69, 8], ["DrawingML", 1, 40, 8],
  ["VML", 2, 76, 0], ["DrawingML", 2, 64, 0], ["DrawingML", 1, 60, 0],
] as const)("measures the first line of a %s shape with %i paragraphs at %ipt", async (kind, count, height, top) => {
  // Two 20pt lines, the larger adjacent gap (7pt), then one 22pt line.
  const first = '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="400" w:after="' + (count === 2 ? 80 : 0) +
    '"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>First</w:t><w:br/><w:t>Next</w:t></w:r></w:p>';
  const last = '<w:p><w:pPr><w:spacing w:before="140" w:lineRule="exact" w:line="440"/></w:pPr>' +
    '<w:r><w:rPr><w:sz w:val="32"/></w:rPr><w:t>Last</w:t></w:r></w:p>';
  const body = first + (count === 2 ? last : "");
  const shape = kind === "VML" ? textBox(body).replace("height:160pt", "height:" + height + "pt") :
    picture("rect").replace(/<a:solidFill>[\s\S]*?<\/a:ln>/, "<a:noFill/>")
      .replace(/<wps:bodyPr[^>]*>/, '<wps:bodyPr tIns="0" bIns="0"/>')
      .replace('cy="762000"', 'cy="' + height * 12700 + '"')
      .replace(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/, "<w:txbxContent>" + body + "</w:txbxContent>");
  let result = await convert(shape);
  for (let pass = 0; pass < 2; pass++) {
    const element = result.canvasDocument.pages[0].elements[0];
    expect(element.bounds.height).toBe(height);
    expect(element.firstLineLeadingPt ?? 0).toBe(top);
    const doc = await JSZip.loadAsync(result.hwpxBuffer!);
    const xml = await doc.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/<hp:textMargin\b[^>]*\btop="(\d+)"/)![1]).toBe(String(top * 100));
    if (!pass) result = await new CanvasPipeline().convertDocxToHwpx(
      await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument));
  }
});

it.each(["exact", "atLeast"])("keeps a DrawingML text box's %s spacing when the font fills the line", async rule => {
  const p = '<w:p><w:pPr><w:wordWrap w:val="1"/><w:spacing w:line="280" w:lineRule="' + rule +
    '"/></w:pPr><w:r><w:rPr><w:sz w:val="28"/></w:rPr><w:t>Full</w:t></w:r></w:p>';
  const input = picture("rect").replace(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/,
    "<w:txbxContent>" + p + "</w:txbxContent>");
  const output = await new DocxCanvasRenderer().renderToBuffer((await convert(input)).canvasDocument);
  const xml = await (await JSZip.loadAsync(output)).file("word/document.xml")!.async("string");
  const content = xml.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)![0];
  expect(content).toContain('w:line="280" w:lineRule="' + rule + '"');
  expect(content).toContain('<w:wordWrap w:val="1"/>');
});

it.each(["VML", "DrawingML"])("suppresses each side of a contextual gap separately inside a %s shape", async kind => {
  const same = '<w:pStyle w:val="Entry"/>';
  const reset = '<w:contextualSpacing w:val="0"/>';
  const other = '<w:pStyle w:val="Other"/>';
  const p = (text: string, props: string) => '<w:p><w:pPr>' + props +
    '<w:spacing w:before="240" w:after="160" w:line="400" w:lineRule="exact"/></w:pPr>' +
    '<w:r><w:t>' + text + '</w:t></w:r></w:p>';
  const body = p("First", same) + p("Second", same) + p("Third", same + reset) + p("Fourth", same) + p("Last", other);
  const shape = kind === "VML" ? textBox(body) : picture("rect").replace(
    /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/, "<w:txbxContent>" + body + "</w:txbxContent>");
  const styles = '<w:styles><w:style w:type="paragraph" w:styleId="Entry"><w:pPr><w:contextualSpacing/>' +
    '</w:pPr></w:style><w:style w:type="paragraph" w:styleId="Other"><w:basedOn w:val="Entry"/></w:style></w:styles>';
  const pkg = new JSZip().file("word/styles.xml", styles).file("word/document.xml",
    "<w:document><w:body><w:p><w:r>" + shape + "</w:r></w:p></w:body></w:document>");
  let source = await pkg.generateAsync({ type: "nodebuffer" });
  for (let pass = 0; pass < 2; pass++) {
    const result = await new CanvasPipeline().convertDocxToHwpx(source);
    const runs = result.canvasDocument.pages[0].elements[0].textRuns!;
    const margins = runs.flatMap(({ shapeParagraphEnd: m }) => m ? [[m.spaceBeforePt, m.spaceAfterPt]] : []);
    expect(margins).toEqual([[12, 0], [0, 0], [12, 8], [0, 8], [12, 8]]);
    const hp = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await hp.file("Contents/header.xml")!.async("string");
    const section = await hp.file("Contents/section0.xml")!.async("string");
    const box = section.match(/<hp:drawText\b[\s\S]*?<\/hp:drawText>/)![0];
    const formats = [...box.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(([, id]) =>
      header.match(new RegExp('<hh:paraPr id="' + id + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0]);
    // Different styles retain both source settings, with only the larger gap applied.
    expect(formats.map(f => Number(f.match(/prev value="(\d+)"/)![1]))).toEqual([2400, 0, 2400, 0, 800]);
    expect(formats.map(f => Number(f.match(/next value="(\d+)"/)![1]))).toEqual([0, 0, 1600, 1600, 1600]);
    if (!pass) source = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  }
});

it.each(["VML", "DrawingML"])("retains editable paragraphs and their separate line rules in a %s shape", async kind => {
  const body = '<w:p><w:pPr><w:jc w:val="right"/><w:wordWrap w:val="1"/><w:ind w:left="120" w:firstLine="80"/>' +
    '<w:spacing w:line="300" w:lineRule="exact" w:after="80"/></w:pPr><w:r><w:t>First</w:t><w:br/><w:t>Next</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="140" w:line="440" w:lineRule="exact"/><w:rPr><w:sz w:val="28"/></w:rPr></w:pPr></w:p>' +
    '<w:p><w:pPr><w:wordWrap w:val="0"/><w:spacing w:line="380" w:lineRule="exact"/></w:pPr><w:r><w:t>Last</w:t></w:r></w:p>';
  const shape = kind === "VML" ? textBox(body) : picture("rect").replace(
    /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/, "<w:txbxContent>" + body + "</w:txbxContent>");
  let result = await convert(shape);
  for (let i = 0; i < 2; i++) {
    const doc = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await doc.file("Contents/header.xml")!.async("string");
    const section = await doc.file("Contents/section0.xml")!.async("string");
    const lines = section.match(/<hp:subList\b[\s\S]*?<\/hp:subList>/)![0];
    const formats = [...lines.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"/g)].map(([, id]) =>
      header.match(new RegExp('<hh:paraPr id="' + id + '"[^>]*>[\\s\\S]*?</hh:paraPr>'))![0]);
    expect(formats.map(f => f.match(/horizontal="(\w+)"/)![1])).toEqual(["RIGHT", "RIGHT", "CENTER", "LEFT"]);
    expect(formats.map(f => f.match(/lineSpacing type="FIXED" value="(\d+)"/)![1])).toEqual(["3000", "3000", "4400", "3800"]);
    expect(formats.map(f => f.match(/intent value="(\d+)"/)![1])).toEqual(["800", "0", "0", "0"]);
    expect(formats.map(f => f.match(/next value="(\d+)"/)![1])).toEqual(["0", "800", "0", "0"]);
    // Preserve both Word settings, but the gap is max(4pt, 7pt), even after a manual break.
    expect(formats.map(f => f.match(/prev value="(\d+)"/)![1])).toEqual(["0", "0", "600", "0"]);
    const runs = result.canvasDocument.pages[0].elements[0].textRuns!;
    if (!i) runs.find(run => run.text === "Last")!.text = "Edited";
    const data = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    const xml = await (await JSZip.loadAsync(data)).file("word/document.xml")!.async("string");
    const content = xml.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)![0];
    expect(content.match(/<w:p>/g)).toHaveLength(3);
    expect(content.match(/<w:br\b/g)).toHaveLength(1);
    expect(content.match(/<w:wordWrap[^>]*>/g)).toEqual(['<w:wordWrap w:val="1"/>', '<w:wordWrap w:val="0"/>']);
    expect(content).toContain('<w:sz w:val="28"/>');
    expect(content).toContain('w:before="140"');
    expect(content).toContain('w:after="80"');
    expect(content).toContain("Edited");
    result = await new CanvasPipeline().convertDocxToHwpx(data);
  }
});

it("uses replacement text when an edit discards shape paragraph boundaries", async () => {
  const result = await convert(textBox("<w:p><w:r><w:t>Old</w:t></w:r></w:p><w:p/>"));
  result.canvasDocument.pages[0].elements[0].textRuns = [{ text: "New\nvalue" }];
  const data = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
  const xml = await (await JSZip.loadAsync(data)).file("word/document.xml")!.async("string");
  const content = xml.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)![0];
  expect(content).not.toContain("Old");
  expect(content.match(/<w:p>/g)).toHaveLength(1);
  expect(content.match(/<w:br\b/g)).toHaveLength(1);
  const via = await new CanvasPipeline().convertDocxToHwpx(data);
  expect(via.canvasDocument.pages[0].elements[0].textRuns!.map(run => run.text).join("")).toBe("New\nvalue");
});
