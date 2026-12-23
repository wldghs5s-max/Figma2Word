import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const pipeline = new CanvasPipeline();
const eq = (s: string) => "<m:oMath>" + s + "</m:oMath>";
const atom = (s: string) => "<m:r><m:t>" + s + "</m:t></m:r>";
const label = (s: string) => "<w:r><w:t>" + s + "</w:t></w:r>";
const power = "<m:sSup><m:e>" + atom("x") + "</m:e><m:sup>" + atom("2") + "</m:sup></m:sSup>";
const root = '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>' + atom("a+b") + '</m:e></m:rad>';
const fraction = "<m:f><m:num>" + power + "</m:num><m:den>" + root + "</m:den></m:f>";
async function source(body: string) {
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:q="http://purl.oclc.org/ooxml/officeDocument/math"><w:body>' +
    body.replaceAll("m:", "q:") + '</w:body></w:document>';
  return new JSZip().file("word/document.xml", xml).generateAsync({ type: "nodebuffer" });
}
async function convert(input: Buffer) {
  const { canvasDocument: doc, hwpxBuffer } = await pipeline.convertDocxToHwpx(input);
  const h = await (await JSZip.loadAsync(hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  const text = [...h.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
  const out = await new DocxCanvasRenderer().renderToBuffer(doc);
  const word = await (await JSZip.loadAsync(out)).file("word/document.xml")!.async("string");
  return { doc, text, out, word };
}

it("keeps inline formulas in order, with structure through the Word round trip", async () => {
  const body = "<w:p>" + label("Before") + eq(fraction) + label("After") + eq(atom("&lt;3")) + "</w:p>";
  const a = await convert(await source(body));
  const b = await convert(a.out);
  for (const result of [a, b]) {
    expect(result.text).toBe("Before(x^(2))/(√(a+b))After&lt;3");
    expect(result.word.match(/<m:oMath\b/g)).toHaveLength(2);
    expect(result.word).toMatch(/<m:f>.*<m:num>.*<m:sSup>.*<m:den>.*<m:rad>/s);
    expect(result.doc.diagnostics.warnings.join(" ")).toContain("EQUATION");
  }
});
it("retains a standalone formula and honors a later text edit", async () => {
  const a = await convert(await source("<w:p><m:oMathPara>" + eq(atom("z=12")) + "</m:oMathPara></w:p>"));
  expect(a.text).toBe("z=12");
  const line = a.doc.pages[0].elements[0];
  expect(line.paragraphAlign).toBe("center");
  line.textRuns![0].text = "z=16";
  const edited = await convert(await new DocxCanvasRenderer().renderToBuffer(a.doc));
  expect(edited.text).toBe("z=16");
  expect(edited.word).not.toContain("z=12");
});
it("keeps equation scripts in cells and excludes deleted expressions", async () => {
  const index = "<m:sSub><m:e>" + atom("b") + "</m:e><m:sub>" + atom("n+1") + "</m:sub></m:sSub>";
  const body = "<w:tbl><w:tr><w:tc><w:p><w:del>" + eq(atom("removed")) + "</w:del>" +
    label("Index") + eq(index) + "</w:p></w:tc></w:tr></w:tbl>";
  const a = await convert(await source(body));
  expect(a.text).toBe("Indexb_(n+1)");
  expect(a.word).toContain("<m:sSub>");
  expect((await convert(a.out)).text).toBe(a.text);
});
it.each([ "<m:f><m:num>" + atom("1") + "</m:num></m:f>", "<m:unknown>" + atom("1") + "</m:unknown>",
  "<m:sSup>".repeat(45) + atom("x") + "</m:sSup>".repeat(45),
])("never emits a partial equation when structure is unsupported", async bad => {
  await expect(convert(await source("<w:p>" + label("A") + eq(bad) + "</w:p>"))).rejects.toThrow(/CONTENT_LOSS/);
});

it("reserves the full fraction stack and gives standalone equations a fixed horizontal measure", async () => {
  const body = "<w:p>" + eq(fraction) + "</w:p><w:p>" + label("After") + "</w:p>";
  const a = await convert(await source(body));
  const [formula, after] = a.doc.pages[0].elements;
  expect(after.bounds.y - formula.bounds.y).toBeGreaterThanOrEqual(24);
  const simple = await convert(await source("<w:p>" + eq(atom("z=12")) + "</w:p>"));
  expect(simple.word.match(/<v:rect\b[^>]*alt="flow_p_[^>]*>/)?.[0]).toContain("mso-wrap-style:square");
});

it("keeps delimiter boundaries and radical degrees across a Word export", async () => {
  const cube = '<m:rad><m:deg>' + atom("3") + '</m:deg><m:e>' + atom("v") + '</m:e></m:rad>';
  const pair = '<m:d><m:dPr><m:begChr m:val="["/><m:sepChr m:val=","/><m:endChr m:val="]"/></m:dPr>' +
    '<m:e>' + atom("u") + '</m:e><m:e>' + cube + '</m:e></m:d>';
  const direct = await convert(await source("<w:p>" + eq(pair) + "</w:p>"));
  expect(direct.text).toBe("[u,root[3](v)]");
  expect((await convert(direct.out)).text).toBe(direct.text);
});
it("does not recover hidden math runs or lose following text", async () => {
  const hide = '<m:r><m:rPr><m:sty m:val="i"/></m:rPr><w:rPr><w:vanish/></w:rPr><m:t>secret</m:t></m:r>';
  const a = await convert(await source("<w:p>" + eq(hide + atom("3")) + label("After") + "</w:p>"));
  expect(a.text).toBe("3After");
  expect(a.word).not.toContain("secret");
});
it("rejects a truncated formula even if ordinary text would pass the empty document guard", async () => {
  await expect(convert(await source("<w:p>" + label("Before") + "<m:oMath>" + atom("x") + "</w:p>"))).rejects.toThrow(/CONTENT_LOSS/);
});