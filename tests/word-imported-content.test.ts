import JSZip from "jszip";
import { expect, it } from "vitest";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

const p = (content: string) => "<w:p><w:r>" + content + "</w:r></w:p>";
const t = (value: string) => "<w:t>" + value + "</w:t>";
const pipeline = new CanvasPipeline();
const before = p(t("Before"));
const after = p(t("After"));
async function packageWith(body: string, extra: Record<string, string | Uint8Array> = {}) {
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:link="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    "<w:body>" + before + body + after + "</w:body></w:document>";
  const zip = new JSZip().file("word/document.xml", xml);
  for (const [name, data] of Object.entries(extra)) zip.file(name, data);
  return zip.generateAsync({ type: "nodebuffer" });
}
async function convert(buffer: Buffer) {
  const { hwpxBuffer, canvasDocument } = await pipeline.convertDocxToHwpx(buffer);
  const zip = await JSZip.loadAsync(hwpxBuffer!);
  const xml = await zip.file("Contents/section0.xml")!.async("string");
  const text = [...xml.matchAll(/<hp:t(?: [^>]*)?>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
  const header = await zip.file("Contents/header.xml")!.async("string");
  return { doc: canvasDocument, xml, header, text, warnings: canvasDocument.diagnostics.warnings.join(" ") };
}
const annex = '<w:altChunk link:id="annex"/>';
const rel = '<Relationship Id="annex" Target="../import/a.txt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/aFChunk"/>';
function parts(data: string | Uint8Array, contentType = "text/plain", relationship = rel) {
  return {
    "word/_rels/document.xml.rels": '<Relationships>' + relationship + '</Relationships>',
    "[Content_Types].xml": '<Types><Override PartName="/import/a.txt" ContentType="' + contentType + '"/></Types>',
    "import/a.txt": data,
  };
}
it.each(["utf8", "utf16le"] as const)("imports referenced %s text at its exact body position as editable paragraphs", async encoding => {
  const files = parts(Buffer.from("\uFEFF금액 3280\r\n\r\n<NotXML> & text", encoding));
  const source = await packageWith(annex + p(t("Middle")) + annex, files);
  const direct = await convert(source);
  const via = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  const part = "금액 3280&lt;NotXML&gt; &amp; text";
  for (const result of [direct, via]) expect(result.text).toBe("Before" + part + "Middle" + part + "After");
  expect(direct.doc.pages[0].elements).toHaveLength(7);
});
it("expands plain text in a cell but ignores deleted imports and unreferenced attachments", async () => {
  const input = await packageWith('<w:del><w:altChunk link:id="deleted"/></w:del>' +
    '<w:tbl><w:tr><w:tc>' + annex + '</w:tc></w:tr></w:tbl>', {
      ...parts("LineA\nLineB"), "import/other.txt": "Orphan",
    });
  const result = await convert(input);
  expect(result.text).toBe("BeforeLineALineBAfter");
  expect(result.doc.pages[0].elements[1].tableData?.cells[0][0].paragraphs).toHaveLength(2);
});
it.each([
  ["missing", {}],
  ["unsupported", parts("<div>no</div>", "text/html")],
  ["malformed", parts(new Uint8Array([0xc3,0x28]))],
  ["external", parts("ignore", "text/plain", rel.replace("<Relationship ", '<Relationship TargetMode="External" '))],
  ["ambiguous", parts("ignore", "text/plain", rel + rel)],
  ["wrong relation", parts("ignore", "text/plain", rel.replace("aFChunk","image"))],
] as const)("rejects %s imports before writing a misleading partial document", async (_reason, files) => {
  await expect(convert(await packageWith(annex, files))).rejects.toThrow(/CONTENT_LOSS/);
});

const check = '<w:sym w:font="Wingdings" w:char="F0FC"/>';
it("keeps Word symbols in run order, discards hidden ones and respects subsequent edits", async () => {
  const input = await packageWith(p(t("A") + check + t("B") + '<w:sym w:font="Symbol" w:char="f0b7"/>') +
    p('<w:rPr><w:vanish/></w:rPr>' + check));
  const result = await convert(input);
  expect(result.text).toBe("BeforeA✓B•After");
  const runs = result.doc.pages[0].elements[1].textRuns!;
  expect(runs.map(r => r.text)).toEqual(["A", "✓", "B", "•"]);
  expect(runs[0].fontFamily).toEqual(runs[2].fontFamily);
  const render = () => new DocxCanvasRenderer().renderToBuffer(result.doc);
  const zip = await JSZip.loadAsync(await render());
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain(check);
  expect((await convert(await render())).text).toBe(result.text);
  runs[1].text = "no";
  expect((await convert(await render())).text).toBe("BeforeAnoB•After");
});
it("preserves unverified private glyphs with a font dependency warning", async () => {
  const input = await packageWith(p('<w:sym w:font="Other" w:char="F0FC"/>'));
  const result = await convert(input);
  expect(result.text).toBe("Before\uf0fcAfter");
  expect(result.doc.pages[0].elements[1].textRuns![0].fontFamily).toBe("Other");
  expect(result.warnings).toContain("SYMBOL_FONT");
});
it.each(["D801", "0", "oops"])("reports invalid symbol code %s", async code => {
  await expect(convert(await packageWith(p(check.replace("F0FC", code))))).rejects.toThrow(/CONTENT_LOSS/);
});

it.each([["right", 2], ["center", 3]] as const)("preserves %s position tabs independently of custom stops", async (alignment, type) => {
  const token = '<w:ptab w:relativeTo="margin" w:alignment="' + alignment + '" w:leader="dot"/>';
  const body = '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="900"/></w:tabs></w:pPr>' +
    '<w:r>' + t("Front") + token + '</w:r><w:r>' + t("Rear") + '</w:r></w:p>';
  const direct = await convert(await packageWith(body));
  const via = await convert(await new DocxCanvasRenderer().renderToBuffer(direct.doc));
  for (const result of [direct, via]) {
    const line = result.doc.pages[0].elements[1];
    const tab = line.textRuns!.find(run => run.listTabWidthPt);
    expect(tab?.listTabWidthPt).toBeGreaterThan(100);
    const target = direct.doc.pages[0].elements[1].bounds.width / (type === 2 ? 1 : 2);
    expect(tab?.tabStopPt).toBeCloseTo(target, 1);
    // Re-export rounds the local stop to Word's nearest twip.
    expect(result.header).toContain(`<hh:tabItem pos="${2 * Math.round(100 * tab!.tabStopPt!)}" type="${alignment.toUpperCase()}" leader="DOT"/>`);
    expect(result.xml).toMatch(new RegExp('<hp:tab width="[0-9]+" leader="3" type="' + type + '"/>'));
  }
});

it("assigns each paragraph its own ruler and reuses identical stops in table cells", async () => {
  function row(alignment: string) {
    return '<w:p><w:pPr><w:tabs><w:tab w:val="' + alignment + '" w:pos="2200"/></w:tabs></w:pPr>' +
      '<w:r>' + t("Front") + '<w:tab/>' + t("Rear") + '</w:r></w:p>';
  }
  const { header, xml } = await convert(await packageWith(row("right") + row("center") +
    '<w:tbl><w:tr><w:tc>' + row("right") + '</w:tc></w:tr></w:tbl>'));
  const ids = [...xml.matchAll(/<hp:p [^>]*paraPrIDRef="(\d+)"[^>]*>(?:(?!<hp:p )[\s\S])*?Front/g)]
    .map(m => header.match(new RegExp('<hh:paraPr id="' + m[1] + '" tabPrIDRef="(\\d+)"'))![1]);
  expect(ids).toHaveLength(3);
  expect(ids[0]).toBe(ids[2]);
  expect(ids[0]).not.toBe(ids[1]);
  expect(header.match(/<hh:tabItem pos="22000"/g)).toHaveLength(2);
  expect(header).toContain('<hh:tabProperties itemCnt="3">');
});