import { expect, it } from "vitest";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";

const ns = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:office="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:future="urn:future"';
const run = (s: string) => "<w:r><w:t>" + s + "</w:t></w:r>";
const p = (s: string) => "<w:p>" + run(s) + "</w:p>";
const choice = (requires: string, xml: string) => '<mc:Choice Requires="' + requires + '">' + xml + "</mc:Choice>";
const alt = (choices: string, fallback?: string) => "<mc:AlternateContent>" + choices +
  (fallback === undefined ? "" : "<mc:Fallback>" + fallback + "</mc:Fallback>") + "</mc:AlternateContent>";
async function convert(body: string, extras: Record<string,string> = {}) {
  const z = new JSZip().file("word/document.xml", "<w:document " + ns + "><w:body>" + body + "</w:body></w:document>");
  for (const [name, content] of Object.entries(extras)) z.file("word/" + name, content);
  const r = await new CanvasPipeline().convertDocxToHwpx(await z.generateAsync({type:"nodebuffer"}));
  const hw = await JSZip.loadAsync(r.hwpxBuffer!);
  const word = await JSZip.loadAsync(await new DocxCanvasRenderer().renderToBuffer(r.canvasDocument));
  const section = await hw.file("Contents/section0.xml")!.async("string");
  const doc = await word.file("word/document.xml")!.async("string");
  const text = [...section.matchAll(/<hp:t>([^<]+)<\/hp:t>/g)].map(m => m[1]).join("");
  return { text, section, doc, ir:r.canvasDocument, hw, word };
}

it("selects just the five paragraphs observed in Word, including two levels of choices", async () => {
  const r = await convert(p("Before") + alt(choice("future", p("Unused")) + choice("office", p("Modern")), p("Older")) +
    alt(choice("office future", p("Dormant")), p("Plain")) +
    alt(choice("office", alt(choice("future", p("Unknown")), p("Nested"))), p("Discard")) + p("After"));
  expect(r.text).toBe("BeforeModernPlainNestedAfter");
  expect(r.ir.pages[0].elements).toHaveLength(5);
  expect(r.doc).not.toMatch(/Unused|Older|Dormant|Unknown|Discard/);
});
it("uses the first supported branch, including an explicitly empty one", async () => {
  const a = alt(choice("office", run("A")) + choice("w", run("B")), run("C"));
  const b = alt('<mc:Choice Requires="office"/>',run("D"));
  const c = alt(choice("future", run("E")));
  expect((await convert("<w:p>" + a + b + c + run("F") + "</w:p>")).text).toBe("AF");
});
it("resolves a rebound prefix at the point of use and keeps the original text unchanged", async () => {
  const active = alt(choice("office", p("office:keep")), p("omit"));
  const local = active.replace('<mc:Choice ', '<mc:Choice xmlns:office="urn:different" ');
  expect((await convert(active + local + active)).text).toBe("office:keepomitoffice:keep");
});
it("does not import bytes, notes or unresolved references from dormant branches", async () => {
  const picture = '<w:p><w:r><w:pict><v:rect id="private" style="width:20pt;height:20pt">' +
    '<v:imagedata r:id="logo"/></v:rect></w:pict></w:r></w:p>';
  const dormant = picture + '<w:p><w:r><w:footnoteReference w:id="9"/></w:r></w:p><w:altChunk r:id="missing"/>';
  const r = await convert(alt(choice("office", p("OK")), dormant), {
    "_rels/document.xml.rels": '<Relationships><Relationship Id="logo" Type="x/image" Target="media/a.png"/></Relationships>',
    "media/a.png": "private",
  });
  expect(r.text).toBe("OK");
  expect(Object.keys(r.ir.resources)).toHaveLength(0);
  expect(r.hw.file(/^BinData\//)).toHaveLength(0);
  expect(r.word.file(/^word\/media\//)).toHaveLength(0);
});
it("selects inside table cells and running parts before assigning paragraphs", async () => {
  const r = await convert("<w:tbl><w:tr><w:tc>" + alt(choice("future", p("Secret")), p("Cell")) +
    '</w:tc></w:tr></w:tbl><w:sectPr><w:headerReference r:id="h" w:type="default"/></w:sectPr>', {
      "header.xml": "<w:hdr " + ns + ">" + alt(choice("office", p("Head")), p("Secret")) + "</w:hdr>",
      "_rels/document.xml.rels": '<Relationships><Relationship Id="h" Type="x/header" Target="header.xml"/></Relationships>',
    });
  expect(r.text).toContain("Cell");
  expect(r.text).toContain("Head");
  expect(r.text).not.toContain("Secret");
});
it("rejects malformed branches rather than concatenating their contents", async () => {
  await expect(convert(p("A") + "<mc:AlternateContent>" + choice("office",p("B")))).rejects.toThrow(/CONTENT_LOSS/);
});