import { expect, it } from "vitest";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const p = (t: string, pr = "") => "<w:p><w:pPr>" + pr + "</w:pPr><w:r><w:t>" + t + "</w:t></w:r></w:p>";
const pipeline = new CanvasPipeline();
const renderer = new DocxCanvasRenderer();
const input = (body: string) => new JSZip().file("word/document.xml",
  "<w:document><w:body>" + body + "</w:body></w:document>").generateAsync({type:"nodebuffer"});
const read = async (b: Buffer) => (await JSZip.loadAsync(b)).file("word/document.xml")!.async("string");

it.each(["default", "proportional", "fixed", "equation"])("keeps %s text as editable Word paragraphs", async kind => {
  const pr = kind === "fixed" ? '<w:spacing w:lineRule="exact" w:line="380"/>' :
    kind === "proportional" ? '<w:spacing w:lineRule="auto" w:line="330"/>' : "";
  const middle = kind === "equation" ?
    "<w:p><m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></w:p>" :
    p("Body",pr);
  let b = await input(p("Title",'<w:keepNext/><w:jc w:val="center"/>'+pr) + middle + p("End",pr));
  for (let i = 0; i < 2; i++) {
    const r = await pipeline.convertDocxToHwpx(b);
    b = await renderer.renderToBuffer(r.canvasDocument);
    const xml = await read(b);
    expect(xml).not.toContain("<w:txbxContent>");
    expect(xml.match(/<w:p>/g)).toHaveLength(3);
    expect(xml).toContain('<w:keepNext w:val="1"/>');
    expect(xml).toContain('<w:jc w:val="center"/>');
    expect(xml.indexOf("Title")).toBeLessThan(xml.indexOf("End"));
    if (kind === "equation") expect(xml).toContain("<m:f>");
    if (kind === "proportional") expect(xml).toContain('w:line="330" w:lineRule="auto"');
    if (kind === "fixed") expect(xml).toContain('w:line="380" w:lineRule="exact"');
  }
});
it("preserves a moved paragraph using the positioned path", async () => {
  const {canvasDocument} = await pipeline.convertDocxToHwpx(await input(p("A") + p("B")));
  const last = canvasDocument.pages[0].elements.at(-1)!;
  last.bounds.y += 18;
  const out = await renderer.renderToBuffer(canvasDocument);
  expect(await read(out)).toContain("<w:txbxContent>");
  const reopened = await pipeline.convertDocxToHwpx(out);
  expect(reopened.canvasDocument.pages[0].elements.at(-1)!.bounds.y).toBeCloseTo(last.bounds.y);
});


it("keeps implicit typefaces unset without dropping explicit and edited typefaces", async () => {
  const explicit = p("Chosen").replace("<w:r>", '<w:r><w:rPr><w:rFonts w:ascii="Pretendard"/></w:rPr>');
  const { canvasDocument } = await pipeline.convertDocxToHwpx(await input(p("Implicit") + explicit + p("Edited")));
  const last = canvasDocument.pages[0].elements[2].textRuns![0];
  last.fontFamily = "Arial";
  let b = await renderer.renderToBuffer(canvasDocument);
  for (let pass = 0; pass < 2; pass++) {
    const xml = await read(b);
    const styles = await (await JSZip.loadAsync(b)).file("word/styles.xml")!.async("string");
    const paragraphs = xml.match(/<w:p>[\s\S]*?<\/w:p>/g)!;
    expect(styles).not.toContain("<w:rFonts");
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).not.toContain("<w:rFonts");
    expect(paragraphs[1]).toContain('w:ascii="Pretendard"');
    expect(paragraphs[2]).toContain('w:ascii="Arial"');
    b = await renderer.renderToBuffer((await pipeline.convertDocxToHwpx(b)).canvasDocument);
  }
});
