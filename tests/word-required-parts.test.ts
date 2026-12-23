import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasParser } from "../src/canvas/parser/docxCanvasParser.js";

const p = (xml: string) => "<w:p><w:r>" + xml + "</w:r></w:p>";
const text = p("<w:t>Visible</w:t>");
const logo = p('<w:drawing><wp:inline><wp:extent cx="254000" cy="254000"/><a:graphic><a:graphicData>' +
  '<pic:pic><pic:blipFill><a:blip r:embed="logo"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>');
const part = (kind: string, which = "default") =>
  '<w:sectPr><w:' + kind + 'Reference w:type="' + which + '" r:id="area"/></w:sectPr>';
const rel = (id: string, type: string, file: string) => '<Relationship Id="' + id +
  '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + type + '" Target="' + file + '"/>';
const header = rel("area","header","header1.xml");
const image = rel("logo","image","media/logo.png");
const external = rel("logo","image","https://example.invalid/photo?private-token").replace("Id=", 'TargetMode="External" Id=');
const relations = (s: string) => "<Relationships>" + s + "</Relationships>";
const table = (content: string) => "<w:tbl><w:tr><w:tc>" + content + "</w:tc></w:tr></w:tbl>";
const orphan = "<w:r><w:t>Unplaced</w:t></w:r>";
async function doc(body: string, links = "", entries: Record<string,string> = {}) {
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body>" + text + body + "</w:body></w:document>")
    .file("word/_rels/document.xml.rels", relations(links));
  for (const [key, value] of Object.entries(entries)) zip.file("word/" + key, value);
  return zip.generateAsync({type:"nodebuffer"});
}

it.each([
  ["unplaced run", doc("<w:r><w:t>lost</w:t></w:r>" + text)],
  ["paragraph in a rowless table", doc("<w:tbl>" + text + "</w:tbl>")],
  ["paragraph between rows", doc(table(text).replace("</w:tbl>", text + "</w:tbl>"))],
  ["paragraph outside a cell", doc(table(text).replace("<w:tc>", text + "<w:tc>"))],
  ["run between cell paragraphs", doc(table(text + orphan + text))],
  ["unplaced symbol in a nested table", doc(table(text + table('<w:r><w:sym w:char="0041"/></w:r>') + text))],
  ["unplaced run in an active header table", doc(part("header"), header, {
    "header1.xml": "<w:hdr>" + table(text + orphan) + "</w:hdr>",
  })],
  ["unplaced run in a footnote table", doc(p('<w:footnoteReference w:id="9"/>'), "", {
    "footnotes.xml": '<w:footnotes><w:footnote w:id="9">' + text + table(orphan) + '</w:footnote></w:footnotes>',
  })],
  ["missing body image", doc(logo)],
  ["missing image file", doc(logo, image)],
  ["empty image", doc(logo, image, { "media/logo.png": "" })],
  ["external target", doc(logo, external)],
  ["duplicate image id", doc(logo, image + image, { "media/logo.png": "bytes" })],
  ["missing header file", doc(part("header"), header)],
  ["empty header file", doc(part("header"), header, { "header1.xml": "" })],
  ["wrong header root", doc(part("header"), header, { "header1.xml": "<w:ftr>" + text + "</w:ftr>" })],
  ["missing footer relation", doc(part("footer"))],
  ["wrong running part kind", doc(part("footer"), header, { "header1.xml": "<w:hdr>" + text + "</w:hdr>" })],
  ["missing active header image", doc(part("header"), header, { "header1.xml": "<w:hdr>" + logo + "</w:hdr>" })],
  ["missing note image", doc(p('<w:footnoteReference w:id="9"/>'), "", {
    "footnotes.xml": '<w:footnotes><w:footnote w:id="9">' + text + logo + '</w:footnote></w:footnotes>',
  })],
] as const)("protects an existing output when Word has %s", async (_name, input) => {
  const folder = mkdtempSync(join(tmpdir(), "word-part-"));
  const outputPath = join(folder, "kept.hwpx");
  try {
    writeFileSync(outputPath, "original");
    const result = new CanvasPipeline().convertDocxToHwpx(await input, { outputPath });
    await expect(result.then(() => "unexpected success")).rejects.toThrow(/CONTENT_LOSS/);
    expect(readFileSync(outputPath, "utf8")).toBe("original");
  } finally { rmSync(folder, {recursive:true, force:true}); }
});

it("accepts wrapped table blocks and ignores deleted, empty or hidden table content", async () => {
  const wrapped = "<w:sdt><w:sdtContent>" + text + "</w:sdtContent></w:sdt>";
  const hidden = orphan.replace("<w:r>", "<w:r><w:rPr><w:vanish/></w:rPr>");
  const input = await doc("<w:tbl/>" + table(hidden + wrapped + "<w:del>" + orphan + "</w:del>"));
  const out = await new CanvasPipeline().convertDocxToHwpx(input);
  const hw = await (await JSZip.loadAsync(out.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(hw.match(/Visible/g)).toHaveLength(2);
  expect(hw).not.toContain("Unplaced");
});

it("keeps recoverable in-memory diagnostics without disclosing an external target", async () => {
  const preview = await new DocxCanvasParser().parse(await doc(logo, external));
  expect(JSON.stringify(preview.diagnostics)).not.toContain("private-token");
  expect(preview.diagnostics.warnings.join(" ")).toContain("CONTENT_LOSS");
});
it("ignores unselected and deleted parts and unused relationships", async () => {
  const input = await doc("<w:del>" + logo + "</w:del>" + part("header", "even"), image +
    rel("unused","image","media/unused.png"), { "media/unused.png": "private" });
  const preview = await new DocxCanvasParser().parse(input, { requireResolvedParts: true });
  expect(preview.diagnostics.warnings.join(" ")).not.toContain("CONTENT_LOSS");
  expect(Object.keys(preview.resources)).toEqual([]);
});
it("resolves a percent-encoded image part without making a network request", async () => {
  const input = await doc(logo, image.replace("logo.png", "a%20b.png"), { "media/a b.png": "bytes" });
  const parsed = await new DocxCanvasParser().parse(input, { requireResolvedParts: true });
  expect(Object.keys(parsed.resources)).toEqual(["a b.png"]);
});

it("checks actual page selection before reporting a damaged even header", async () => {
  const entries = { "settings.xml": "<w:settings><w:evenAndOddHeaders/></w:settings>",
    "header1.xml": '<w:hdr><w:altChunk r:id="irrelevant"/></w:hdr>' };
  const parser = new DocxCanvasParser();
  const one = await doc(part("header", "even"), header, entries);
  await expect(parser.parse(one, {requireResolvedParts:true})).resolves.toHaveProperty("pages.length", 1);
  const two = await doc(p('<w:br w:type="page"/>') + text + part("header","even"), header, entries);
  await expect(parser.parse(two, {requireResolvedParts:true})).rejects.toThrow(/CONTENT_LOSS/);
});
it("returns failure for a real CLI batch with a broken picture and table, yet converts its healthy neighbor", async () => {
  const folder = mkdtempSync(join(tmpdir(), "word-batch-"));
  try {
    writeFileSync(join(folder, "valid.docx"), await doc(text));
    writeFileSync(join(folder, "invalid.docx"), await doc(logo, external));
    writeFileSync(join(folder, "table.docx"), await doc(table(text + table(orphan))));
    writeFileSync(join(folder, "invalid.hwpx"), "original");
    const r = spawnSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/cli.ts"),
      "--engine", "canvas", "invalid.docx", "table.docx", "valid.docx"], { cwd:folder, encoding:"utf8", timeout:20000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CONTENT_LOSS");
    expect(r.stderr + r.stdout).not.toContain("private-token");
    expect(r.stderr).toContain("table.docx");
    expect(r.stderr + r.stdout).not.toContain("Unplaced");
    expect(() => readFileSync(join(folder, "table.hwpx"))).toThrow(/ENOENT/);
    expect(readFileSync(join(folder, "invalid.hwpx"), "utf8")).toBe("original");
    const good = await JSZip.loadAsync(readFileSync(join(folder, "valid.hwpx")));
    expect(await good.file("Contents/section0.xml")!.async("string")).toContain("Visible");
  } finally { rmSync(folder, {recursive:true, force:true}); }
}, 25000);
