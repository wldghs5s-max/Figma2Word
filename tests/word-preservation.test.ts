import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const p = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';
const documentXml = (body: string) => '<w:document xmlns:w="' + ns + '"><w:body>' + body + '</w:body></w:document>';
async function pack(xml: string, extra: Record<string, string> = {}) {
  const zip = new JSZip().file("word/document.xml", xml);
  for (const [key, value] of Object.entries(extra)) zip.file(key, value);
  return zip.generateAsync({ type: "nodebuffer" });
}
async function convert(xml: string, extra?: Record<string, string>) {
  const r = await new CanvasPipeline().convertDocxToHwpx(await pack(xml, extra));
  const zip = await JSZip.loadAsync(r.hwpxBuffer!);
  const section = await zip.file("Contents/section0.xml")!.async("string");
  const text = [...section.matchAll(/<hp:t(?: [^>]*)?>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
  return { section, text, doc: r.canvasDocument };
}

it("reads aliased Word tags and attributes including a scoped redefinition", async () => {
  const xml = documentXml(p("ALPHA") + '<w:p><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>wd:OMEGA</w:t></w:r></w:p>')
    .replace(/xmlns:w=/g, "xmlns:wd=").replace(/w:/g, "wd:")
    .replace("</wd:body>", '<wd:p xmlns:wd="urn:unrelated"><wd:r><wd:t>NO</wd:t></wd:r></wd:p>' + p("NEXT").replace(/w:/g, "wd:") + '</wd:body>');
  expect((await convert(xml)).text).toBe("ALPHAwd:OMEGANEXT");
});
it("resolves default Word and strict Word namespaces without modifying text", async () => {
  for (const uri of [ns, "http://purl.oclc.org/ooxml/wordprocessingml/main"]) {
    const xml = '<document xmlns="' + uri + '"><body><p><r><t>ALPHA &amp; BETA</t></r></p></body></document>';
    expect((await convert(xml)).text).toBe("ALPHA &amp; BETA");
  }
});
it("distinguishes genuine blanks and hidden-only content from an unreadable body", async () => {
  for (const body of ["<w:p/>", "<w:del>" + p("REMOVED") + "</w:del>", '<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>SECRET</w:t></w:r></w:p>']) {
    expect((await convert(documentXml(body))).text).toBe("");
  }
  await expect(convert(documentXml("<w:r><w:t>UNPLACED</w:t></w:r>"))).rejects.toThrow(/CONTENT_LOSS/);
  await expect(convert('<w:document xmlns:w="' + ns + '"/>')).rejects.toThrow(/body/i);
});

function cli(dir: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/cli.ts"), "--engine", "canvas", ...args], { cwd: dir, encoding: "utf8", timeout: 20000 });
  if (result.error) throw result.error;
  return { code: result.status, output: result.stdout + result.stderr };
}
it("returns nonzero for missing, unreadable and mixed batches, still converts valid siblings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "word-preserve-"));
  try {
    writeFileSync(join(dir, "good.docx"), await pack(documentXml(p("OK"))));
    writeFileSync(join(dir, "bad.docx"), "broken");
    expect(cli(dir, "missing.docx").code).toBe(1);
    const mixed = cli(dir, "missing.docx", "bad.docx", "good.docx");
    expect(mixed.code).toBe(1);
    expect(mixed.output).toContain("bad.docx");
    expect(existsSync(join(dir, "good.hwpx"))).toBe(true);
    expect(existsSync(join(dir, "bad.hwpx"))).toBe(false);
    expect(cli(dir, "good.docx").code).toBe(0);
    writeFileSync(join(dir, "safe.hwpx"), "KEEP");
    expect(cli(dir, "good.docx", "bad.docx", "--output", "safe.hwpx").code).toBe(1);
    expect(readFileSync(join(dir, "safe.hwpx"), "utf8")).toBe("KEEP");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

it("keeps editable inline cell text even when the drawing has no preset geometry", async () => {
  const box = '<w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>' +
    p("Inside") + '</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const table = '<w:tbl><w:tr><w:tc><w:p><w:r>' + box + '</w:r></w:p></w:tc></w:tr></w:tbl>';
  expect((await convert(documentXml(table))).text).toBe("Inside");
});

const ref = (id: number, kind = "footnote") => '<w:r><w:' + kind + 'Reference w:id="' + id + '"/></w:r>';
const note = (id: number, name: string, kind = "footnote") =>
  '<w:' + kind + ' w:id="' + id + '"><w:p><w:r><w:' + kind + 'Ref/></w:r><w:r><w:t>' +
  name + '</w:t></w:r></w:p></w:' + kind + '>';

it("links footnotes and endnotes in first-reference order, omitting hidden and unrelated notes", async () => {
  const first = '<w:p><w:r><w:t>Body</w:t></w:r>' + ref(7) + ref(3, "endnote") + ref(7) + '</w:p>';
  const second = '<w:tbl><w:tr><w:tc><w:p>' + ref(0) + '</w:p></w:tc></w:tr></w:tbl>';
  const hidden = '<w:p><w:del>' + ref(11) + '</w:del><w:r><w:rPr><w:vanish/></w:rPr><w:footnoteReference w:id="12"/></w:r></w:p>';
  const result = await convert(documentXml(first + hidden + second + "<w:sectPr/>"), {
    "word/_rels/document.xml.rels": '<Relationships><Relationship Id="rF" Target="extras/f.xml" Type="type/footnotes"/></Relationships>',
    "word/extras/f.xml": '<w:footnotes>' + note(0, "Second") + note(7, "First") + note(11, "Deleted") +
      note(12, "Hidden") + note(99, "Unused") + '</w:footnotes>',
    "word/footnotes.xml": '<w:footnotes>' + note(7, "Stale") + '</w:footnotes>',
    "word/endnotes.xml": '<w:endnotes>' + note(3, "End", "endnote") + '</w:endnotes>',
  });
  expect(result.text.replace(/\s/g, "")).toBe("Body[F1][E1][F1][F2][F1]First[F2]Second[E1]End");
  expect(result.doc.wordNotes?.map(n => [n.kind, n.sourceId, n.references])).toEqual([
    ["footnote", "7", 2], ["footnote", "0", 1], ["endnote", "3", 1],
  ]);
  expect(result.doc.diagnostics.warnings.join(" ")).toContain("NOTE_PLACEMENT");
});
it("keeps multi-paragraph notes without explicit marker runs and does not leak deleted runs", async () => {
  const { text } = await convert(documentXml("<w:p>" + ref(4) + "</w:p>"), {
    "word/footnotes.xml": '<w:footnotes><w:footnote w:id="4">' + p("First") +
      "<w:del>" + p("Gone") + "</w:del>" + p("Second") + "</w:footnote></w:footnotes>",
  });
  expect(text.replace(/\s/g, "")).toBe("[F1][F1]FirstSecond");
});
it("fails on missing or ambiguous active references but ignores hidden ones", async () => {
  const xml = documentXml("<w:p>" + ref(1) + "</w:p>");
  await expect(convert(xml)).rejects.toThrow(/CONTENT_LOSS/);
  await expect(convert(xml, { "word/footnotes.xml": "<w:footnotes>" + note(1, "A") + note(1, "B") +
    "</w:footnotes>" })).rejects.toThrow(/CONTENT_LOSS/);
  expect((await convert(documentXml("<w:del><w:p>" + ref(1) + "</w:p></w:del>"))).text).toBe("");
});

it("keeps the note image in its own part and omits media used only by orphan notes", async () => {
  const pic = (id: string) => '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="127000" cy="127000"/>' +
    '<a:graphic><a:graphicData><a:blip r:embed="' + id + '"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  const rel = (id: string, file: string) => '<Relationship Id="' + id + '" Type="type/image" Target="media/' + file + '"/>';
  const xml = documentXml(pic("same") + "<w:p>" + ref(1) + "</w:p>");
  const result = await convert(xml, {
    "word/_rels/document.xml.rels": '<Relationships>' + rel("same", "body.png") + '</Relationships>',
    "word/_rels/footnotes.xml.rels": '<Relationships>' + rel("same", "note.png") + rel("other", "orphan.png") + '</Relationships>',
    "word/footnotes.xml": '<w:footnotes><w:footnote w:id="1">' + pic("same") + '</w:footnote>' +
      '<w:footnote w:id="2">' + pic("other") + '</w:footnote></w:footnotes>',
    "word/media/body.png": "body", "word/media/note.png": "note", "word/media/orphan.png": "orphan",
  });
  expect(Object.keys(result.doc.resources).sort()).toEqual(["body.png", "note.png"]);
  expect(result.doc.pages.flatMap(p => p.elements).map(e => e.imageRef).filter(Boolean)).toEqual(["body.png", "note.png"]);
});
