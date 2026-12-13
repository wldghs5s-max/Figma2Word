import { describe, it, expect } from "vitest";
import zlib from "zlib";
import JSZip from "jszip";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageNumber,
  PageBreak,
  Paragraph,
  ShadingType,
  SimpleField,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from "docx";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasParser } from "../src/canvas/parser/docxCanvasParser.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { HwpxCanvasRenderer } from "../src/canvas/renderer/hwpxCanvasRenderer.js";
import type { CanvasDocument } from "../src/canvas/types.js";
import { createBusinessDataTableFixture } from "./fixtures/generalization/figmaFixtures.js";

it.each([
  ["word/document.xml", false, "🙂"], ["docProps/core.xml", true, "𠀋"],
  ["Contents/section0.xml", false, "𠀋"], ["Contents/content.hpf", true, "🙂"],
] as const)("keeps a supplementary character across a ZIP chunk boundary in %s", async (part, title, symbol) => {
  const writer = part.startsWith("Contents/") ? new HwpxCanvasRenderer() : new DocxCanvasRenderer();
  const make = (value: string): CanvasDocument => ({
    title: title ? value : "검사", pageSize: { name: "A4", unit: "pt", widthPt: 595, heightPt: 842 },
    marginsPt: { left: 0, top: 0, right: 0, bottom: 0 }, diagnostics: { notices: [], warnings: [] }, resources: {},
    pages: [{ pageNumber: 1, bounds: { x: 0, y: 0, width: 595, height: 842 }, elements: [{
      id: "body", type: "text", zIndex: 1, style: {}, bounds: { x: 12, y: 18, width: 530, height: 720 },
      textRuns: [{ text: title ? "본문" : value, fontSizePt: 12, fontFamily: "맑은 고딕" }],
    }] }],
  });
  const marker = "경계앞";
  const probe = await (await writer.buildZip(make(marker))).file(part)!.async("string");
  const offset = probe.indexOf(marker);
  expect(offset).toBeGreaterThan(0);
  const input = "문".repeat(16383 - offset) + symbol + "끝";
  const pkg = await JSZip.loadAsync(await writer.renderToUint8Array(make(input)), { checkCRC32: true });
  const xml = await pkg.file(part)!.async("string");
  expect(xml.slice(16383, 16386)).toBe(symbol + "끝");
  expect(xml).toContain(input);
});

it.each([false, true])("keeps a Word core title through both exports (custom part=%s)", async custom => {
  const zip = new JSZip().file("word/document.xml", "<w:document><w:body><w:p/></w:body></w:document>");
  const core = '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:x="http://purl.org/dc/elements/1.1/"><x:creator>omit-name</x:creator>' +
    '<!--<x:title>old</x:title>--><x:title>  &#xAC00; &amp; &amp;lt; <![CDATA[<D>]]>  </x:title></cp:coreProperties>';
  zip.file(custom ? "metadata/title.xml" : "docProps/core.xml", core);
  if (custom) {
    zip.file("docProps/core.xml", core.replace("&#xAC00;", "obsolete"));
    zip.file("_rels/.rels", '<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<p:Relationship Target="/metadata/title.xml" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Id="r1"/></p:Relationships>');
  }
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  expect(result.canvasDocument.title).toBe("가 & &lt; <D>");
  const word = await new DocxCanvasRenderer().buildZip(result.canvasDocument);
  const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
  for (const xml of [await word.file("docProps/core.xml")!.async("string"), await hwpx.file("Contents/content.hpf")!.async("string")]) {
    expect(xml).toContain("가 &amp; &amp;lt; &lt;D&gt;");
    expect(xml).not.toContain("omit-name");
  }
});

it("ignores external or missing properties, invalid titles and unrelated namesakes", async () => {
  const core = '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>stale</dc:title></cp:coreProperties>';
  for (const [rel, props] of [
    ['TargetMode="External" Target="docProps/core.xml"', core],
    ['Target="missing.xml"', core],
    ['Target="../docProps/core.xml"', core],
    ["", core.replace("stale", "   ")],
    ["", core.replace("http://purl.org/dc/elements/1.1/", "urn:other")],
    ["", core.replace("<dc:title>stale</dc:title>", "<cp:extra><dc:title>nested</dc:title></cp:extra>")],
    ["", "<!--"],
  ]) {
    const zip = new JSZip().file("word/document.xml", "<w:document><w:body><w:p/></w:body></w:document>");
    zip.file("docProps/core.xml", props);
    if (rel) zip.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Id="r1" ' + rel + '/></Relationships>');
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    expect(result.canvasDocument.title).toBe("Extracted Canvas Document");
  }
});

function createTestPng(width = 80, height = 40): Buffer {
  const rowStride = 1 + width * 4;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowStride] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * rowStride + 1 + x * 4;
      raw[off] = 20;
      raw[off + 1] = 160;
      raw[off + 2] = 150;
      raw[off + 3] = 255;
    }
  }
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("DOCX -> Canvas IR -> HWPX Practical Conversion Suite", () => {
  it("sizes automatic Word table rows to the text, keeps minimum and exact heights, and flows the next paragraph", async () => {
    const para = '<w:p><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>Item</w:t></w:r></w:p>';
    const row = (props: string, body: string) => '<w:tr><w:trPr>' + props + '</w:trPr><w:tc>' + body + '</w:tc></w:tr>';
    const rows = row("", para) + row("", para + para) + row('<w:trHeight w:val="600" w:hRule="atLeast"/>', para) +
      row('<w:trHeight w:val="200" w:hRule="exact"/>', para);
    const pkg = new JSZip().file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>' +
      rows + '</w:tbl>' + para + '</w:body></w:document>');
    const result = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({type: "nodebuffer"}));
    const [table, following] = result.canvasDocument.pages[0].elements;
    expect(table.tableData!.rowHeightsPt).toEqual([12, 24, 30, 10]);
    expect(following.bounds.y).toBeCloseTo(table.bounds.y + table.bounds.height);
  });

  it("keeps inline pictures between styled runs and inside image-only paragraphs of a native table", async () => {
    const bytes = createTestPng();
    const picture = () => new ImageRun({data: bytes, type: "png", transformation: {width: 80, height: 40}});
    const table = new Table({rows: [new TableRow({children: [new TableCell({children: [
      new Paragraph({children: [new TextRun("Before"), picture(), new TextRun({text: "After", bold: true})]}),
      new Paragraph({children: [picture()]}),
    ]})]})]});
    const input = await Packer.toBuffer(new Document({sections:[{children:[new Paragraph({children:[picture()]}), table]}]}));
    const result = await new CanvasPipeline().convertDocxToHwpx(input);
    const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
    const xml = await pkg.file("Contents/section0.xml")!.async("string");
    const cell = xml.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    expect(xml.match(/<hp:pic\b/g)).toHaveLength(3);
    expect(cell.match(/<hp:pic\b/g)).toHaveLength(2);
    expect(cell).toMatch(/Before<\/hp:t>[\s\S]*?<hp:pic\b[\s\S]*?After<\/hp:t>/);
    expect(cell.match(/treatAsChar="1"/g)).toHaveLength(2);
    expect(cell.match(/<hp:p\s/g)).toHaveLength(2);
    expect(await pkg.file("BinData/BIN0001.png")!.async("nodebuffer")).toEqual(bytes);
    const exported = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    const roundtrip = await new CanvasPipeline().convertDocxToHwpx(exported);
    const via = await (await JSZip.loadAsync(roundtrip.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(via.match(/<hp:pic\b/g)).toHaveLength(3);
    const viaCell = via.match(/<hp:tc\b[\s\S]*?<\/hp:tc>/)![0];
    expect(viaCell.match(/<hp:pic\b/g)).toHaveLength(2);
    expect(viaCell.match(/<hp:p\s/g)).toHaveLength(2);
  });

  it("retains character styles inside a single editable cell on both conversion paths", async () => {
    const frame = createBusinessDataTableFixture();
    const label = frame.children![0].children![0].children![0].children![0];
    label.characters = "Total 42";
    const cell = frame.children![0].children![0].children![0];
    cell.layoutMode = "HORIZONTAL";
    cell.paddingLeft = 12;
    cell.paddingRight = 4;
    label.style = { ...label.style, fontWeight: 400, textDecoration: "UNDERLINE" };
    label.characterStyleOverrides = [0, 0, 0, 0, 0, 0, 1, 1];
    label.styleOverrideTable = { 1: { fontWeight: 700, textDecoration: "NONE",
      fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }] } };
    const pipe = new CanvasPipeline();
    const direct = await pipe.convertFigma(frame, { format: "both" });
    for (const result of [direct, await pipe.convertDocxToHwpx(direct.docxBuffer!)]) {
      const table = result.canvasDocument.pages[0].elements.find(e => e.type === "table")!.tableData!;
      const runs = table.cells[0][0].textRuns;
      const padding = table.cells[0][0].innerPaddingPt!;
      expect(padding.left).toBeGreaterThan(0);
      expect(padding.left! / padding.right!).toBeCloseTo(3, 1);
      expect(runs.map(r => r.text)).toEqual(["Total ", "42"]);
      expect(runs[0].underline).toBe(true);
      expect(runs[1].underline).toBeFalsy();
      expect(runs[1]).toMatchObject({ fontWeight: 700, color: "#FF0000" });
      const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
      const section = await pkg.file("Contents/section0.xml")!.async("string");
      const header = await pkg.file("Contents/header.xml")!.async("string");
      const id = section.match(/<hp:run charPrIDRef="(\d+)"><hp:t>42<\/hp:t>/)?.[1];
      expect(id).toBeDefined();
      const property = [...header.matchAll(/<hh:charPr\b[^>]*>[\s\S]*?<\/hh:charPr>/g)]
        .find(([xml]) => xml.includes('id="' + id + '"'))?.[0];
      expect(property).toContain('textColor="#FF0000"');
      expect(property).toContain("<hh:bold");
      const margin = section.match(/<hp:cellMargin left="(\d+)" right="(\d+)"/);
      expect(Number(margin?.[1])).toBe(Math.round(padding.left! * 100));
    }
  });

  it("keeps side-by-side labels on one line and wrapped labels on separate lines in editable cells", async () => {
    const frame = createBusinessDataTableFixture();
    const cells = frame.children![0].children![0].children!;
    for (const [i, cell] of cells.slice(0, 2).entries()) {
      cell.layoutMode = "HORIZONTAL";
      const text = cell.children![0];
      const { x, y } = cell.absoluteBoundingBox!;
      text.characters = "Status";
      text.absoluteBoundingBox = { x, y, width: 40, height: 18 };
      cell.children!.push({ ...text, id: text.id + "_sort", characters: "↕",
        style: { ...text.style, fontSize: 8 }, absoluteBoundingBox: { x: x + 43, y: y + (i ? 20 : 3), width: 7, height: 11 } });
    }
    const pipe = new CanvasPipeline();
    const direct = await pipe.convertFigma(frame, { format: "both" });
    for (const result of [direct, await pipe.convertDocxToHwpx(direct.docxBuffer!)]) {
      const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
      const cells = [...xml.matchAll(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)].map(m => m[0]);
      expect(cells[0].match(/<hp:p\s/g)).toHaveLength(1);
      expect(cells[1].match(/<hp:p\s/g)).toHaveLength(2);
      expect([...cells[0].matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("")).toBe("Status ↕");
    }
  });

  it("keeps a painted table container behind transparent cells in both HWPX conversion paths", async () => {
    const frame = createBusinessDataTableFixture();
    const container = frame.children![0];
    container.fills = [{ type: "SOLID", color: { r: 1, g: 0.8, b: 0.4, a: 1 } }];
    const pipe = new CanvasPipeline();
    const direct = await pipe.convertFigma(frame, { format: "both" });
    for (const result of [direct, await pipe.convertDocxToHwpx(direct.docxBuffer!)]) {
      const elements = result.canvasDocument.pages[0].elements;
      const table = elements.find(e => e.type === "table")!;
      const surface = elements.find(e => e.style.fillColor === "#FFCC66")!;
      expect(surface).toBeDefined();
      expect(surface.zIndex).toBeLessThan(table.zIndex);
      const pkg = await JSZip.loadAsync(result.hwpxBuffer!);
      const section = await pkg.file("Contents/section0.xml")!.async("string");
      expect(section).toContain('faceColor="#FFCC66"');
      expect(section).toContain("<hp:tbl ");
    }
  });

  it("flows a long styled Word paragraph over page boundaries within the printable area", async () => {
    const labels = Array.from({ length: 35 }, (_, i) => "Line" + String(i + 1).padStart(2, "0"));
    const text = labels.map((s, i) => `<w:r><w:rPr>${i % 2 ? "<w:b/>" : ""}</w:rPr>${i ? "<w:br/>" : ""}<w:t>${s}</w:t></w:r>`).join("");
    const wrapWords = Array.from({ length: 110 }, (_, i) => "token" + i).join(" ");
    const zip = new JSZip().file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>Opening</w:t></w:r></w:p><w:p>${text}</w:p><w:p><w:r><w:t>${wrapWords}</w:t></w:r></w:p>
      <w:p><w:r><w:t>End</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="4400" w:h="3600"/><w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    expect(result.canvasDocument.pages.length).toBeGreaterThan(4);
    const runs = result.canvasDocument.pages.flatMap(page => page.elements.flatMap(e => {
      expect(e.bounds.y).toBeGreaterThanOrEqual(20);
      expect(e.bounds.y + e.bounds.height).toBeLessThanOrEqual(160.01);
      return e.textRuns ?? [];
    }));
    expect(runs.map(r => r.text).join("").replace(/\n/g, "")).toBe("Opening" + labels.join("") + wrapWords + "End");
    expect(runs.filter(r => r.fontWeight === 700).map(r => r.text).join("").replace(/\n/g, ""))
      .toBe(labels.filter((_, i) => i % 2).join(""));
  });

  it("paginates unspecified Word paragraph spacing like explicit single spacing and zero paragraph gaps", async () => {
    const convert = async (properties: string) => {
      const paragraphs = Array.from({ length: 24 }, (_, i) =>
        '<w:p>' + properties + '<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>Line ' + i + '</w:t></w:r></w:p>'
      ).join("");
      const zip = new JSZip().file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        paragraphs + '<w:sectPr><w:pgSz w:w="4400" w:h="3680"/><w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>');
      return new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    };
    const implicit = await convert("");
    const explicit = await convert('<w:pPr><w:spacing w:line="240" w:lineRule="auto" w:before="0" w:after="0"/></w:pPr>');
    expect(implicit.canvasDocument.pages).toEqual(explicit.canvasDocument.pages);
    expect(implicit.canvasDocument.pages.map(p => p.elements.length)).toEqual([12, 12]);
  });

  it("fills the current page while honoring Word's widow control and inherited keep-lines flag", async () => {
    const convert = async (properties: string) => {
      const paragraph = (count: number, label: string, extra: string) => '<w:p><w:pPr>' + extra +
        '<w:spacing w:line="240" w:lineRule="exact"/></w:pPr><w:r>' +
        Array.from({length: count}, (_, i) => (i ? "<w:br/>" : "") + "<w:t>" + label + i + "</w:t>").join("") + '</w:r></w:p>';
      const zip = new JSZip().file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        paragraph(7, "A", "") + paragraph(4, "B", properties) +
        '<w:sectPr><w:pgSz w:w="4400" w:h="3200"/><w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>');
      zip.file("word/styles.xml", '<w:styles><w:style w:type="paragraph" w:styleId="Together"><w:pPr><w:keepLines/></w:pPr></w:style></w:styles>');
      const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({type:"nodebuffer"}));
      return result.canvasDocument.pages.map(page => page.elements.flatMap(e => e.textRuns!.map(r=>r.text)).join("").match(/B\d/g) ?? []);
    };
    expect(await convert("")).toEqual([["B0", "B1"], ["B2", "B3"]]);
    expect(await convert('<w:widowControl w:val="0"/>')).toEqual([["B0", "B1", "B2"], ["B3"]]);
    expect(await convert('<w:pStyle w:val="Together"/>')).toEqual([[], ["B0", "B1", "B2", "B3"]]);
  });

  it("keeps a GIF's format, bytes and FIT aspect ratio in direct and DOCX-derived documents", async () => {
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
    gif.writeUInt16LE(16, 6);
    gif.writeUInt16LE(8, 8);
    const box = { x: 0, y: 0, width: 100, height: 100 };
    const node = { id: "frame", name: "Sample", type: "FRAME", absoluteBoundingBox: box,
      children: [{ id: "picture", name: "Picture", type: "RECTANGLE", absoluteBoundingBox: box,
        fills: [{ type: "IMAGE", imageRef: "asset", scaleMode: "FIT" }] }] };
    const pipe = new CanvasPipeline();
    const direct = await pipe.convertFigma(node as any, { format: "both", imageMap: { asset: "data:image/gif;base64," + gif.toString("base64") } });
    const docx = await JSZip.loadAsync(direct.docxBuffer!);
    expect(await docx.file("word/media/image1.gif")?.async("nodebuffer")).toEqual(gif);
    expect(await docx.file("[Content_Types].xml")!.async("string")).toContain('ContentType="image/gif"');
    for (const result of [direct, await pipe.convertDocxToHwpx(direct.docxBuffer!)]) {
      const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
      expect(await hwpx.file("BinData/BIN0001.gif")?.async("nodebuffer")).toEqual(gif);
      expect(await hwpx.file("Contents/content.hpf")!.async("string")).toContain('media-type="image/gif"');
      const xml = await hwpx.file("Contents/section0.xml")!.async("string");
      const pic = xml.match(/<hp:pic\b[\s\S]*?<\/hp:pic>/)![0];
      const size = pic.match(/<hp:sz\b[^>]*width="(\d+)"[^>]*height="(\d+)"/)!;
      expect(Number(size[1]) / Number(size[2])).toBeCloseTo(2);
    }
  });

  it("preserves skipped columns and cells following a nested table in an incomplete Word grid", async () => {
    const p = (s: string) => `<w:p><w:r><w:t>${s}</w:t></w:r></w:p>`;
    const cell = (s: string) => `<w:tc>${p(s)}</w:tc>`;
    const nested = `<w:tbl><w:tr>${cell("Nested A")}${cell("Nested B")}</w:tr></w:tbl>`;
    const table = `<w:tbl><w:tblGrid><w:gridCol w:w="1200"/><w:gridCol/><w:gridCol w:w="1800"/></w:tblGrid>
      <w:tr><w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/></w:trPr><w:tc>${p("Before")}${nested}${p("After")}</w:tc>${cell("Right")}</w:tr>
      <w:tr>${cell("One")}${cell("Two")}${cell("Three")}${cell("Four")}</w:tr></w:tbl>`;
    const zip = new JSZip().file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${table}</w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const td = result.canvasDocument.pages[0].elements[0].tableData!;
    expect(td.rowCount).toBe(2);
    expect(td.colCount).toBe(4);
    expect(td.colWidthsPt[0]).toBe(60);
    expect(td.colWidthsPt[2]).toBe(90);
    expect(td.cells.map(row => row.map(c => c.col))).toEqual([[1, 2], [0, 1, 2, 3]]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    const texts = [...section.matchAll(/<hp:t>([^<]+)<\/hp:t>/g)].map(m => m[1]);
    expect(texts).toEqual(["Before", "Nested A", "Nested B", "After", "Right", "One", "Two", "Three", "Four"]);
  });

  it("repeats running headers and footers with first/even selection, section inheritance and current page fields", async () => {
    const header = (text: string) => new Header({ children: [new Paragraph(text)] });
    const footer = new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
      children: [new TextRun({ children: ["Page ", PageNumber.CURRENT, " / ", PageNumber.TOTAL_PAGES] }),
        new SimpleField("SECTION", "99")] })] });
    const pageBreak = () => new Paragraph({ children: [new PageBreak()] });
    const body = await Packer.toBuffer(new Document({ evenAndOddHeaderAndFooters: true, sections: [
      { properties: { titlePage: true }, headers: { first: header("Cover"), even: header("Even"), default: header("Odd") },
        footers: { default: footer, first: footer, even: footer },
        children: [new Paragraph("A"), pageBreak(), new Paragraph("B"), pageBreak(), new Paragraph("C")] },
      { children: [new Paragraph("D")] },
    ] }));
    const result = await new CanvasPipeline().convertDocxToHwpx(body);
    expect(result.canvasDocument.pages).toHaveLength(4);
    for (const [i, page] of result.canvasDocument.pages.entries()) {
      const text = (e: typeof page.elements[number]) => e.textRuns?.map(r => r.text).join("");
      const runningHeader = page.elements.find(e => text(e) === ["Cover", "Even", "Odd", "Even"][i]);
      const runningFooter = page.elements.find(e => text(e) === `Page ${i + 1} / 4${i === 3 ? 2 : 1}`);
      expect(runningHeader?.bounds.y).toBeCloseTo(35.4);
      expect(runningFooter?.paragraphAlign).toBe("right");
      expect(runningFooter!.bounds.y + runningFooter!.bounds.height).toBeCloseTo(page.bounds.height - 35.4);
    }
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/Cover/g)).toHaveLength(1);
    expect(section.match(/Even/g)).toHaveLength(2);
    expect(section).not.toContain(">99<");
  });

  it("keeps Word list labels in reading order across page breaks, table cells, and independent lists", async () => {
    const zip = new JSZip();
    const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    zip.file("word/_rels/document.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rList" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="lists/main.xml"/></Relationships>`);
    const level = (n: number, fmt: string, pattern: string) => `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${pattern}"/><w:suff w:val="space"/></w:lvl>`;
    zip.file("word/lists/main.xml", `<w:numbering xmlns:w="${ns}"><w:abstractNum w:abstractNumId="0">${level(0, "decimal", "%1.")}${level(1, "ganada", "%1(%2)")}</w:abstractNum>
      <w:num w:numId="3"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="8"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="7"/></w:lvlOverride></w:num></w:numbering>`);
    zip.file("word/styles.xml", `<w:styles xmlns:w="${ns}"><w:style w:type="paragraph" w:styleId="List"><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr></w:style></w:styles>`);
    const item = (textXml: string, n: number, id?: number) => `<w:p><w:pPr><w:pStyle w:val="List"/><w:numPr><w:ilvl w:val="${n}"/>${id === undefined ? "" : `<w:numId w:val="${id}"/>`}</w:numPr></w:pPr><w:r>${textXml}</w:r></w:p>`;
    zip.file("word/document.xml", `<w:document xmlns:w="${ns}"><w:body>
      ${item("<w:t>2026</w:t>", 0)}${item("<w:t>first</w:t><w:br w:type='page'/><w:t>continued</w:t>", 1)}
      <w:tbl><w:tr><w:tc>${item("<w:t>cell</w:t>", 1)}</w:tc></w:tr></w:tbl>
      ${item("<w:t>restart</w:t>", 0, 8)}${item("<w:t>next</w:t>", 0)}${item("<w:t>child</w:t>", 1)}${item("<w:t>plain</w:t>", 0, 0)}
      </w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const out = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await out.file("Contents/section0.xml")!.async("string");
    const words = [...section.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("");
    expect(words).toBe("1. 20261(가) firstcontinued1(나) cell7. restart2. next2(가) childplain");
  });

  it("keeps a trailing blank page and honors explicit break toggles around embedded textboxes", async () => {
    const zip = new JSZip().file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml">
      <w:body><w:p><w:r><w:t>One</w:t></w:r></w:p>
      <w:p><w:pPr><w:pageBreakBefore w:val='false'/></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>
      <w:p><w:r><w:pict><v:rect style="position:absolute;width:60pt;height:20pt"><v:textbox><w:txbxContent>
      <w:p><w:r><w:t>Box</w:t><w:br w:type="page"/></w:r></w:p></w:txbxContent></v:textbox></v:rect></w:pict>
      <w:br w:type="page"/><w:t>Next</w:t><w:br w:type="page"/></w:r></w:p></w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    expect(result.canvasDocument.pages.map(p => p.elements.flatMap(e => e.textRuns?.map(r => r.text) ?? []).sort()))
      .toEqual([["Box", "One", "Two"], ["Next"], []]);
    const zipOut = await JSZip.loadAsync(result.hwpxBuffer!);
    expect((await zipOut.file("Contents/section0.xml")!.async("string")).match(/pageBreak="1"/g)).toHaveLength(2);
  });

  it("resolves pictures by package part and shares the same bytes across relationship aliases", async () => {
    const zip = new JSZip();
    const ids = ["a", "b", "alias"];
    const targets = ["media/banner.png", "/artwork/banner.png", "/word/media/banner.png"];
    const images = [createTestPng(10, 5), createTestPng(20, 10)];
    zip.file("word/media/banner.png", images[0]);
    zip.file("artwork/banner.png", images[1]);
    zip.file("word/_rels/document.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${ids.map((id, i) =>
      `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${targets[i]}"/>`).join("")}</Relationships>`);
    zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:v="urn:schemas-microsoft-com:vml" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${ids.map(id =>
      `<w:p><w:r><w:pict><v:rect style="position:absolute;width:20pt;height:10pt"><v:imagedata r:id="${id}"/></v:rect></w:pict></w:r></w:p>`).join("")}</w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const refs = result.canvasDocument.pages[0].elements.map(e => e.imageRef!);
    expect(refs[0]).not.toBe(refs[1]);
    expect(refs[0]).toBe(refs[2]);
    for (const [i, ref] of refs.entries()) {
      expect(Buffer.from(result.canvasDocument.resources[ref].data)).toEqual(images[i % 2]);
    }
    const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await hwpx.file("Contents/section0.xml")!.async("string");
    const binaryRefs = [...section.matchAll(/binaryItemIDRef="([^"]+)"/g)].map(m => m[1]);
    expect(binaryRefs).toHaveLength(3);
    for (const [i, ref] of binaryRefs.entries()) {
      expect(await hwpx.file(`BinData/${ref}.png`)!.async("nodebuffer")).toEqual(images[i % 2]);
    }
  });

  it("keeps margin-relative and page-aligned floating pictures on their source page", async () => {
    const docx = await Packer.toBuffer(new Document({ sections: [{ properties: { page: {
      size: { width: 8000, height: 6000 }, margin: { left: 1200, right: 400, top: 500, bottom: 800 },
    } }, children: [new Paragraph({ children: [
      new ImageRun({ data: createTestPng(), type: "png", transformation: { width: 80, height: 40 } }),
    ] })] }] }));
    const zip = await JSZip.loadAsync(docx);
    const xml = await zip.file("word/document.xml")!.async("string");
    const anchor = xml.replace(/<wp:inline\b[^>]*>/, `<wp:anchor behindDoc="1">
      <wp:positionH relativeFrom="page"><wp:align>right</wp:align></wp:positionH>
      <wp:positionV relativeFrom="margin"><wp:posOffset>127000</wp:posOffset></wp:positionV>`)
      .replace("</wp:inline>", "</wp:anchor>");
    zip.file("word/document.xml", anchor.replace("<w:body>", "<w:body><w:p><w:r><w:t>Body text</w:t></w:r></w:p>"));
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const [page] = result.canvasDocument.pages;
    const picture = page.elements.find(e => e.type === "image")!;
    expect(picture.bounds).toEqual({ x: 340, y: 35, width: 60, height: 30 });
    expect(picture.zIndex).toBeLessThan(page.elements.find(e => e.type === "text")!.zIndex);
    expect(result.stats.pageCount).toBe(1);
  });

  it("lays out inline pictures with surrounding formatted text in document order", async () => {
    const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({
      alignment: AlignmentType.RIGHT,
      children: [new TextRun("Left"), new ImageRun({ data: createTestPng(), type: "png", transformation: { width: 40, height: 20 } }),
        new TextRun("Right")],
    })] }] }));
    const zip = await JSZip.loadAsync(docx);
    let xml = await zip.file("word/document.xml")!.async("string");
    // Word allows text, a picture and more text inside one formatted run.
    xml = xml.replace("<w:t xml:space=\"preserve\">Left", "<w:rPr><w:b/></w:rPr><w:t xml:space=\"preserve\">Left")
      .replace(/<\/w:t><\/w:r><w:r><w:drawing>/, "</w:t><w:drawing>")
      .replace(/<\/w:drawing><\/w:r><w:r><w:t/, "</w:drawing><w:t");
    zip.file("word/document.xml", xml);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const page = result.canvasDocument.pages[0];
    expect(page.elements.map(e => e.textRuns?.[0].text ?? e.type)).toEqual(["Left", "image", "Right"]);
    const [left, image, right] = page.elements;
    expect(left.textRuns![0].fontWeight).toBe(700);
    expect(right.textRuns![0].fontWeight).toBe(700);
    expect(left.bounds.y + left.textRuns![0].fontSizePt!).toBeCloseTo(image.bounds.y + image.bounds.height);
    expect(right.bounds.y).toBe(left.bounds.y);
    expect(image.bounds.x).toBeGreaterThanOrEqual(left.bounds.x + left.bounds.width);
    expect(right.bounds.x).toBeGreaterThanOrEqual(image.bounds.x + image.bounds.width);
    expect(right.bounds.x + right.bounds.width).toBeCloseTo(page.bounds.width - 72, 1);
  });

  it("resolves Word default paragraph and character styles through body, table and textbox runs", async () => {
    const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const runs = `<w:r><w:t>Normal</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Accent"/></w:rPr><w:t>Accent</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Accent"/><w:i w:val="0"/><w:u w:val="none"/><w:sz w:val="20"/></w:rPr><w:t>Override</w:t></w:r>`;
    const p = `<w:p>${runs}</w:p>`;
    const zip = new JSZip().file("word/styles.xml", `<w:styles xmlns:w="${ns}">
      <w:style w:type="paragraph" w:default="1" w:styleId="Body"><w:rPr><w:rFonts w:ascii="Georgia"/><w:sz w:val="32"/></w:rPr></w:style>
      <w:style w:type="character" w:styleId="Emphasis"><w:rPr><w:i/></w:rPr></w:style>
      <w:style w:type="character" w:styleId="Accent"><w:basedOn w:val="Emphasis"/><w:rPr><w:u w:val="single"/><w:color w:val="AB2211"/></w:rPr></w:style>
      </w:styles>`).file("word/document.xml", `<w:document xmlns:w="${ns}" xmlns:v="urn:schemas-microsoft-com:vml"><w:body>${p}
      <w:tbl><w:tr><w:tc>${p}</w:tc></w:tr></w:tbl><w:p><w:r><w:pict>
      <v:rect style="position:absolute;width:110pt;height:20pt"><v:textbox><w:txbxContent>${p}</w:txbxContent></v:textbox></v:rect>
      </w:pict></w:r></w:p></w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const elements = result.canvasDocument.pages[0].elements;
    expect(elements).toHaveLength(3);
    for (const e of elements) {
      const r = e.textRuns ?? e.tableData!.cells[0][0].textRuns;
      expect(r.map(t => [t.fontFamily, t.fontSizePt, t.color, !!t.italic, !!t.underline])).toEqual([
        ["Georgia", 16, "#000000", false, false], ["Georgia", 16, "#AB2211", true, true], ["Georgia", 10, "#AB2211", false, false],
      ]);
    }
  });

  it("preserves table-only fonts and independent bold and italic runs in HWPX", async () => {
    const texts = ["regular", "heavy", "slanted", "both"];
    const styles = ["", "<w:b/>", "<w:i/>", "<w:b/><w:i/>"];
    const runs = texts.map((t, i) => `<w:r><w:rPr><w:rFonts w:ascii="Georgia"/>${styles[i]}</w:rPr><w:t>${t}</w:t></w:r>`);
    const docx = new JSZip().file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:tbl><w:tr><w:tc><w:p>${runs.join("")}</w:p></w:tc></w:tr></w:tbl></w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await docx.generateAsync({ type: "nodebuffer" }));
    const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
    const header = await hwpx.file("Contents/header.xml")!.async("string");
    const section = await hwpx.file("Contents/section0.xml")!.async("string");
    const fontId = header.match(/<hh:font id="(\d+)" face="Georgia"/)?.[1];
    expect(fontId).toBeDefined();
    for (const [i, text] of texts.entries()) {
      const id = section.match(new RegExp(`<hp:run charPrIDRef="(\\d+)"><hp:t>${text}</hp:t>`))?.[1];
      const pr = header.match(new RegExp(`<hh:charPr id="${id}"[^>]*>[\\s\\S]*?</hh:charPr>`))?.[0];
      expect(pr).toContain(`latin="${fontId}"`);
      expect(pr!.includes("<hh:bold/>")).toBe(i === 1 || i === 3);
      expect(pr!.includes("<hh:italic/>")).toBe(i === 2 || i === 3);
    }
  });

  it("paginates long Word tables without cutting merged cells or clipping later rows", async () => {
    const zip = new JSZip();
    const rows = Array.from({ length: 7 }, (_, row) => {
      const merge = row === 2 ? '<w:vMerge w:val="restart"/>' : row === 3 ? "<w:vMerge/>" : "";
      return `<w:tr><w:trPr><w:trHeight w:val="600"/></w:trPr>
        <w:tc><w:tcPr>${merge}</w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>Row ${row}</w:t></w:r></w:p></w:tc></w:tr>`;
    });
    zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>Title</w:t></w:r></w:p>
      <w:tbl><w:tblGrid><w:gridCol w:w="1200"/><w:gridCol w:w="1200"/></w:tblGrid>${rows.join("")}</w:tbl>
      <w:p><w:r><w:t>End</w:t></w:r></w:p>
      <w:sectPr><w:pgSz w:w="4000" w:h="2600"/><w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr>
      </w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const pages = result.canvasDocument.pages;
    const elements = pages.flatMap(p => p.elements);
    const tables = elements.flatMap(e => e.tableData ? [e.tableData] : []);
    expect(tables.length).toBeGreaterThan(1);
    for (const e of elements) expect(e.bounds.y + e.bounds.height).toBeLessThanOrEqual(110);
    const merged = tables.flatMap(t => t.cells.flat()).find(c => c.rowSpan === 2)!;
    expect(tables.find(t => t.cells.flat().includes(merged))!.cells[merged.row][1].textRuns[0].text).toBe("Row 2");
    const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
    const xml = await hwpx.file("Contents/section0.xml")!.async("string");
    expect(xml.match(/Row \d+/g)).toEqual(rows.map((_, i) => `Row ${i}`));
    expect(elements[0].textRuns![0].text).toBe("Title");
    expect(elements.at(-1)!.textRuns![0].text).toBe("End");
  });

  it("repeats consecutive Word table headers on continued pages and preserves exact row heights", async () => {
    const rows = ["Heading", "Units", "One", "Two", "Three", "Four", "Five", "Six"];
    const xml = rows.map((s, i) => '<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/>' +
      (i < 2 ? "<w:tblHeader/>" : i === 3 ? '<w:tblHeader w:val="0"/>' : "") +
      '</w:trPr><w:tc><w:p><w:r><w:t>' + s + '</w:t></w:r></w:p></w:tc></w:tr>').join("");
    const zip = new JSZip().file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:tbl><w:tblGrid><w:gridCol w:w="2800"/></w:tblGrid>' + xml + '</w:tbl>' +
      '<w:sectPr><w:pgSz w:w="4400" w:h="2800"/><w:pgMar w:top="400" w:bottom="400" w:left="400" w:right="400"/></w:sectPr></w:body></w:document>');
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({type:"nodebuffer"}));
    const tables = result.canvasDocument.pages.map(p => p.elements[0].tableData!);
    expect(tables.map(t => t.cells.map(row => row[0].textRuns[0].text))).toEqual([
      ["Heading", "Units", "One", "Two", "Three"], ["Heading", "Units", "Four", "Five", "Six"],
    ]);
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/header="1"/g)).toHaveLength(4);
    expect(tables.every(t => t.rowHeightsPt!.every(h => h === 20))).toBe(true);
  });

  it("keeps Word table padding and zero cell overrides, top alignment and automatic black borders", async () => {
    const properties = '<w:tblPr><w:tblCellMar><w:start w:type="dxa" w:w="240"/><w:bottom w:w="80"/></w:tblCellMar>' +
      '<w:tblBorders><w:top w:val="single" w:color="auto" w:sz="4"/></w:tblBorders></w:tblPr>';
    const cell = (props: string) => '<w:tc><w:tcPr>' + props + '</w:tcPr><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc>';
    const table = '<w:tbl>' + properties + '<w:tr>' + cell("") + cell('<w:tcMar><w:left w:type="nil"/><w:right w:w="140"/></w:tcMar>') + '</w:tr></w:tbl>';
    const zip = new JSZip().file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + table + '</w:body></w:document>');
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const [first, second] = result.canvasDocument.pages[0].elements[0].tableData!.cells[0];
    expect(first).toMatchObject({verticalAlign: "top", borderColor: "#000000", innerPaddingPt: {left:12, right:5.4, bottom:4}});
    // The 0.5pt top rule is centered on the grid. Its inner half precedes the text.
    expect(second.innerPaddingPt).toMatchObject({left:0, right:7, top:0.25, bottom:4});
    const xml = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(xml).toContain('<hp:cellMargin left="0" right="700" top="25" bottom="400"/>');
    expect(xml).toContain('repeatHeader="0"');
  });

  it("uses each section's own paper and margins across manual page breaks", async () => {
    const zip = new JSZip();
    const section = (w: number, h: number, margin: number) =>
      `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"/><w:pgMar w:top="${margin}" w:left="${margin}" w:right="${margin}" w:bottom="${margin}"/></w:sectPr>`;
    zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>Portrait 1</w:t><w:br w:type="page"/><w:t>Portrait 2</w:t></w:r></w:p>
      <w:p><w:pPr>${section(8000, 12000, 400)}</w:pPr></w:p>
      <w:p><w:r><w:t>Landscape 1</w:t><w:br w:type="page"/><w:t>Landscape 2</w:t></w:r></w:p>
      ${section(12000, 8000, 900)}</w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    expect(result.canvasDocument.pages.map(p => {
      const e = p.elements[0];
      return [e.textRuns![0].text, p.bounds.width, p.bounds.height, e.bounds.x, e.bounds.y, e.bounds.width];
    })).toEqual([
      ["Portrait 1", 400, 600, 20, 20, 360], ["Portrait 2", 400, 600, 20, 20, 360],
      ["Landscape 1", 600, 400, 45, 45, 510], ["Landscape 2", 600, 400, 45, 45, 510],
    ]);
  });

  it("keeps run text, tabs and literal XML entities intact in the HWPX body", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r>
      <w:t>A</w:t><w:tab/><w:t>B</w:t><w:t/><w:t xml:space="preserve"> &amp;lt; &#xAC00;&#44033; &#x1F600;</w:t>
    </w:r></w:p></w:body></w:document>`);
    const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
    const runs = result.canvasDocument.pages[0].elements[0].textRuns!;
    expect(runs.map(r => [r.text, r.listTabWidthPt])).toEqual([
      ["A", undefined], [" ", 30.4], ["B &lt; 가각 😀", undefined],
    ]);
    const hwpx = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await hwpx.file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:t>.*?<\/hp:t>/g)).toEqual([
      "<hp:t>A</hp:t>", '<hp:t><hp:tab width="3040" leader="0" type="1"/></hp:t>',
      "<hp:t>B &amp;lt; 가각 😀</hp:t>",
    ]);
  });

  it("converts Word-authored flow DOCX (headings, styled runs, merged table, DrawingML image) into editable HWPX", async () => {
    const pngBuf = createTestPng(120, 60);
    const bSpec = { style: BorderStyle.SINGLE, size: 6, color: "CBD5E1" };
    const borders = { top: bSpec, bottom: bSpec, left: bSpec, right: bSpec };

    const doc = new Document({
      sections: [
        {
          properties: {
            page: {
              size: { width: 11906, height: 16838 },
              margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
            },
          },
          children: [
            new Paragraph({
              heading: HeadingLevel.HEADING_1,
              children: [new TextRun({ text: "운영 현황 요약", bold: true, size: 32, font: "맑은 고딕" })],
            }),
            new Paragraph({
              children: [
                new TextRun({ text: "일반 본문 ", size: 20, font: "맑은 고딕" }),
                new TextRun({ text: "강조 텍스트", bold: true, color: "0F766E", size: 20, font: "맑은 고딕" }),
              ],
            }),
            new Table({
              width: { size: 9026, type: WidthType.DXA },
              rows: [
                new TableRow({
                  children: [
                    new TableCell({
                      width: { size: 3000, type: WidthType.DXA },
                      borders,
                      shading: { fill: "1E3A8A", type: ShadingType.CLEAR, color: "auto" },
                      children: [new Paragraph({ children: [new TextRun({ text: "구분", bold: true, color: "FFFFFF" })] })],
                    }),
                    new TableCell({
                      width: { size: 6026, type: WidthType.DXA },
                      columnSpan: 2,
                      borders,
                      shading: { fill: "1E3A8A", type: ShadingType.CLEAR, color: "auto" },
                      children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "세부 지표", bold: true, color: "FFFFFF" })] })],
                    }),
                  ],
                }),
                new TableRow({
                  children: [
                    new TableCell({
                      width: { size: 3000, type: WidthType.DXA },
                      rowSpan: 2,
                      borders,
                      verticalAlign: VerticalAlign.CENTER,
                      children: [new Paragraph({ children: [new TextRun({ text: "핵심 KPI", bold: true })] })],
                    }),
                    new TableCell({
                      width: { size: 3013, type: WidthType.DXA },
                      borders,
                      children: [new Paragraph({ children: [new TextRun({ text: "건수" })] })],
                    }),
                    new TableCell({
                      width: { size: 3013, type: WidthType.DXA },
                      borders,
                      children: [new Paragraph({ children: [new TextRun({ text: "1,240건" })] })],
                    }),
                  ],
                }),
                new TableRow({
                  children: [
                    new TableCell({
                      width: { size: 3013, type: WidthType.DXA },
                      borders,
                      children: [new Paragraph({ children: [new TextRun({ text: "유지율" })] })],
                    }),
                    new TableCell({
                      width: { size: 3013, type: WidthType.DXA },
                      borders,
                      children: [new Paragraph({ children: [new TextRun({ text: "96.4%" })] })],
                    }),
                  ],
                }),
              ],
            }),
            new Paragraph({
              children: [new ImageRun({ data: pngBuf, type: "png", transformation: { width: 160, height: 80 } })],
            }),
          ],
        },
      ],
    });

    const docxBuf = await Packer.toBuffer(doc);
    const res = await new CanvasPipeline().convertDocxToHwpx(docxBuf);

    const irTypes = res.canvasDocument.pages[0].elements.map((e) => e.type);
    expect(irTypes).toContain("text");
    expect(irTypes).toContain("table");
    expect(irTypes).toContain("image");
    expect(res.canvasDocument.diagnostics.warnings.some((w) => w.includes("ChartML"))).toBe(false);

    const tblElem = res.canvasDocument.pages[0].elements.find((e) => e.type === "table")!;
    expect(tblElem.tableData?.rowCount).toBe(3);
    expect(tblElem.tableData?.colCount).toBe(3);
    expect(tblElem.tableData?.cells[0][1].colSpan).toBe(2);
    expect(tblElem.tableData?.cells[1][0].rowSpan).toBe(2);

    const hwpxZip = await JSZip.loadAsync(res.hwpxBuffer!);
    const secXml = (await hwpxZip.file("Contents/section0.xml")?.async("text")) || "";
    expect(secXml).toContain("<hp:tbl ");
    expect(secXml).toContain('<hp:cellSpan colSpan="2" rowSpan="1"/>');
    expect(secXml).toContain('<hp:cellSpan colSpan="1" rowSpan="2"/>');
    expect(secXml).toContain("<hp:pic ");
    expect(secXml).toContain("운영 현황 요약");
    expect(secXml).toContain("핵심 KPI");
    expect(secXml).toContain("96.4%");
    const binKeys = Object.keys(hwpxZip.files).filter((k) => k.startsWith("BinData/") && k !== "BinData/");
    expect(binKeys.length).toBe(1);
  });

  it("handles toggle bold false (<w:b w:val=\"0\"/>), anchor DrawingML images, and flow pagination cleanly", async () => {
    const pngBuf = createTestPng(100, 50);
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:r>
        <w:rPr><w:b w:val="0"/><w:sz w:val="22"/></w:rPr>
        <w:t>Not Bold Text</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:anchor>
            <wp:positionH relativeFrom="page"><wp:posOffset>1270000</wp:posOffset></wp:positionH>
            <wp:positionV relativeFrom="page"><wp:posOffset>2540000</wp:posOffset></wp:positionV>
            <wp:extent cx="1270000" cy="635000"/>
            <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>
          </wp:anchor>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p><w:r><w:br w:type="page"/></w:r><w:r><w:t>Second Page Heading</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;
    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/banner.png"/>
</Relationships>`;

    const zip = new JSZip();
    zip.file("word/document.xml", xml);
    zip.file("word/_rels/document.xml.rels", rels);
    zip.file("word/media/banner.png", pngBuf);
    const buf = await zip.generateAsync({ type: "nodebuffer" });

    const doc = await new DocxCanvasParser().parse(buf);
    expect(doc.pages.length).toBe(2);
    const notBoldRun = doc.pages[0].elements[0].textRuns?.[0];
    expect(notBoldRun?.fontWeight).toBe(400);

    const anchorImg = doc.pages[0].elements.find((e) => e.type === "image");
    expect(anchorImg?.bounds.x).toBeCloseTo(100, 1);
    expect(anchorImg?.bounds.y).toBeCloseTo(200, 1);
    expect(anchorImg?.bounds.width).toBeCloseTo(100, 1);
    expect(anchorImg?.bounds.height).toBeCloseTo(50, 1);
    expect(doc.pages[1].elements.some((e) => e.textRuns?.some((r) => r.text.includes("Second Page Heading")))).toBe(true);
  });

  it("preserves Figma merged-cell tables across Figma -> DOCX -> Canvas IR -> HWPX matching direct Figma -> HWPX", async () => {
    const pngBuf = createTestPng(160, 80);
    const pngDataUrl = `data:image/png;base64,${pngBuf.toString("base64")}`;

    const figmaDoc = {
      figmaNode: {
        id: "700:1",
        name: "Roundtrip Sheet",
        type: "FRAME",
        absoluteBoundingBox: { x: 0, y: 0, width: 794, height: 1123 },
        children: [
          {
            id: "700:2",
            name: "Title",
            type: "TEXT",
            characters: "Figma 라운드트립 제목",
            absoluteBoundingBox: { x: 48, y: 48, width: 320, height: 26 },
            style: { fontFamily: "Inter", fontSize: 18, fontWeight: 700, textAutoResize: "WIDTH_AND_HEIGHT" },
          },
          {
            id: "700:3",
            name: "Hero Image",
            type: "RECTANGLE",
            absoluteBoundingBox: { x: 48, y: 92, width: 200, height: 100 },
            fills: [{ type: "IMAGE", imageRef: "hero_img", scaleMode: "FIT" }],
          },
          {
            id: "700:10",
            name: "Summary Table",
            type: "FRAME",
            absoluteBoundingBox: { x: 48, y: 220, width: 698, height: 120 },
            strokes: [{ type: "SOLID", color: { r: 0.8, g: 0.82, b: 0.85, a: 1 } }],
            strokeWeight: 1,
            children: [
              {
                id: "700:11",
                name: "row0",
                type: "FRAME",
                layoutMode: "HORIZONTAL",
                absoluteBoundingBox: { x: 48, y: 220, width: 698, height: 40 },
                children: [
                  {
                    id: "700:11c1",
                    name: "h1",
                    type: "FRAME",
                    absoluteBoundingBox: { x: 48, y: 220, width: 218, height: 40 },
                    children: [{ id: "700:11c1t", name: "t", type: "TEXT", characters: "항목", absoluteBoundingBox: { x: 56, y: 230, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12, fontWeight: 700 } }],
                  },
                  {
                    id: "700:11c2",
                    name: "h23",
                    type: "FRAME",
                    absoluteBoundingBox: { x: 266, y: 220, width: 480, height: 40 },
                    children: [{ id: "700:11c2t", name: "t", type: "TEXT", characters: "병합 헤더", absoluteBoundingBox: { x: 280, y: 230, width: 120, height: 16 }, style: { fontFamily: "Inter", fontSize: 12, fontWeight: 700 } }],
                  },
                ],
              },
              {
                id: "700:12",
                name: "row1",
                type: "FRAME",
                layoutMode: "HORIZONTAL",
                absoluteBoundingBox: { x: 48, y: 260, width: 698, height: 40 },
                children: [
                  { id: "700:12c1", name: "c1", type: "FRAME", absoluteBoundingBox: { x: 48, y: 260, width: 218, height: 40 }, children: [{ id: "700:12c1t", name: "t", type: "TEXT", characters: "항목A", absoluteBoundingBox: { x: 56, y: 270, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                  { id: "700:12c2", name: "c2", type: "FRAME", absoluteBoundingBox: { x: 266, y: 260, width: 240, height: 40 }, children: [{ id: "700:12c2t", name: "t", type: "TEXT", characters: "값1", absoluteBoundingBox: { x: 274, y: 270, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                  { id: "700:12c3", name: "c3", type: "FRAME", absoluteBoundingBox: { x: 506, y: 260, width: 240, height: 40 }, children: [{ id: "700:12c3t", name: "t", type: "TEXT", characters: "값2", absoluteBoundingBox: { x: 514, y: 270, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                ],
              },
              {
                id: "700:13",
                name: "row2",
                type: "FRAME",
                layoutMode: "HORIZONTAL",
                absoluteBoundingBox: { x: 48, y: 300, width: 698, height: 40 },
                children: [
                  { id: "700:13c1", name: "c1", type: "FRAME", absoluteBoundingBox: { x: 48, y: 300, width: 218, height: 40 }, children: [{ id: "700:13c1t", name: "t", type: "TEXT", characters: "항목B", absoluteBoundingBox: { x: 56, y: 310, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                  { id: "700:13c2", name: "c2", type: "FRAME", absoluteBoundingBox: { x: 266, y: 300, width: 240, height: 40 }, children: [{ id: "700:13c2t", name: "t", type: "TEXT", characters: "값3", absoluteBoundingBox: { x: 274, y: 310, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                  { id: "700:13c3", name: "c3", type: "FRAME", absoluteBoundingBox: { x: 506, y: 300, width: 240, height: 40 }, children: [{ id: "700:13c3t", name: "t", type: "TEXT", characters: "값4", absoluteBoundingBox: { x: 514, y: 310, width: 80, height: 16 }, style: { fontFamily: "Inter", fontSize: 12 } }] },
                ],
              },
            ],
          },
        ],
      },
      imageMap: { hero_img: pngDataUrl },
    };

    const pipeline = new CanvasPipeline();
    const direct = await pipeline.convertFigma(figmaDoc as any, { format: "both" });
    const roundtrip = await pipeline.convertDocxToHwpx(direct.docxBuffer!);

    expect(roundtrip.stats.elementCount).toBe(direct.stats.elementCount);
    const rtTable = roundtrip.canvasDocument.pages[0].elements.find((e) => e.type === "table");
    expect(rtTable).toBeDefined();
    expect(rtTable?.tableData?.rowCount).toBe(3);
    expect(rtTable?.tableData?.colCount).toBe(3);
    expect(rtTable?.tableData?.cells[0][1].colSpan).toBe(2);

    const directSec = (await (await JSZip.loadAsync(direct.hwpxBuffer!)).file("Contents/section0.xml")?.async("text")) || "";
    const rtSec = (await (await JSZip.loadAsync(roundtrip.hwpxBuffer!)).file("Contents/section0.xml")?.async("text")) || "";

    const extractTexts = (xml: string) =>
      Array.from(xml.matchAll(/<hp:t(?:\s[^>]*)?>([\s\S]*?)<\/hp:t>/g)).map((m) => m[1]).filter(Boolean);

    expect(extractTexts(rtSec)).toEqual(extractTexts(directSec));
    expect((rtSec.match(/<hp:tbl\b/g) || []).length).toBe(1);
    expect((rtSec.match(/<hp:pic\b/g) || []).length).toBe(1);
    expect(rtSec).toContain('<hp:cellSpan colSpan="2" rowSpan="1"/>');
  });

  it("preserves exact, atLeast, and proportional auto line spacing across DOCX -> IR -> HWPX and multi-line card roundtrips", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:spacing w:line="315" w:lineRule="exact"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="19"/></w:rPr><w:t>EXACT_1575</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:spacing w:line="320" w:lineRule="atLeast"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>ATLEAST_160</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>AUTO_SINGLE_120</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>AUTO_15X_180</w:t></w:r>
    </w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;
    const zip = new JSZip();
    zip.file("word/document.xml", xml);
    const docxBuf = await zip.generateAsync({ type: "nodebuffer" });

    const res = await new CanvasPipeline().convertDocxToHwpx(docxBuf);
    const runExact = res.canvasDocument.pages[0].elements[0].textRuns![0];
    const runAtLeast = res.canvasDocument.pages[0].elements[1].textRuns![0];
    const runAuto1 = res.canvasDocument.pages[0].elements[2].textRuns![0];
    const runAuto15 = res.canvasDocument.pages[0].elements[3].textRuns![0];

    expect(runExact.lineHeightRule).toBe("exact");
    expect(runExact.lineHeightPt).toBeCloseTo(15.75, 2);
    expect(runAtLeast.lineHeightRule).toBe("atLeast");
    expect(runAtLeast.lineHeightPt).toBeCloseTo(16, 2);
    expect(runAuto1.lineHeightRule).toBe("auto");
    expect(runAuto1.lineHeightPct).toBe(120);
    expect(runAuto15.lineHeightRule).toBe("auto");
    expect(runAuto15.lineHeightPct).toBe(180);

    const hwpxZip = await JSZip.loadAsync(res.hwpxBuffer!);
    const hdrXml = (await hwpxZip.file("Contents/header.xml")?.async("text")) || "";
    expect(hdrXml).not.toContain("AT_LEAST");
    expect(hdrXml).toContain('<hh:lineSpacing type="FIXED" value="3150" unit="HWPUNIT"/>');
    expect(hdrXml).toContain('<hh:lineSpacing type="PERCENT" value="160" unit="PERCENT"/>');
    expect(hdrXml).toContain('<hh:lineSpacing type="PERCENT" value="120" unit="PERCENT"/>');
    expect(hdrXml).toContain('<hh:lineSpacing type="PERCENT" value="180" unit="PERCENT"/>');

    // Verify Figma -> HWPX and Figma -> DOCX -> HWPX both emit FIXED pt*200 for a 3-line summary card body
    const cardFigma = {
      figmaNode: {
        id: "900:1",
        name: "Card Test",
        type: "FRAME",
        absoluteBoundingBox: { x: 0, y: 0, width: 794, height: 1123 },
        children: [
          {
            id: "900:8",
            name: "summary-card",
            type: "RECTANGLE",
            absoluteBoundingBox: { x: 48, y: 100, width: 698, height: 96 },
            fills: [{ type: "SOLID", color: { r: 0.96, g: 0.98, b: 1, a: 1 } }],
          },
          {
            id: "900:9",
            name: "summary-card-body",
            type: "TEXT",
            characters: "첫 번째 요약 문장입니다.\n두 번째 요약 문장입니다.\n세 번째 요약 문장입니다.",
            absoluteBoundingBox: { x: 68, y: 120, width: 640, height: 64 },
            style: {
              fontFamily: "Inter",
              fontSize: 13,
              fontWeight: 400,
              lineHeightPx: 21,
              lineHeightUnit: "PIXELS",
            },
          },
        ],
      },
      imageMap: {},
    };
    const pipeline = new CanvasPipeline();
    const direct = await pipeline.convertFigma(cardFigma as any, { format: "both" });
    const viaDocx = await pipeline.convertDocxToHwpx(direct.docxBuffer!);
    const directHdr = (await (await JSZip.loadAsync(direct.hwpxBuffer!)).file("Contents/header.xml")?.async("text")) || "";
    const rtHdr = (await (await JSZip.loadAsync(viaDocx.hwpxBuffer!)).file("Contents/header.xml")?.async("text")) || "";
    // 21px * 0.75 = 15.75pt -> 15.75 * 200 = 3150 (or within 20 HWPUNIT tolerance for Figma rounding)
    const directFixedVals = Array.from(directHdr.matchAll(/<hh:lineSpacing type="FIXED" value="(\d+)"/g)).map((m) =>
      parseInt(m[1], 10),
    );
    const rtFixedVals = Array.from(rtHdr.matchAll(/<hh:lineSpacing type="FIXED" value="(\d+)"/g)).map((m) =>
      parseInt(m[1], 10),
    );
    expect(directFixedVals.some((v) => v % 2 === 0 && Math.abs(v - 3150) <= 20)).toBe(true);
    expect(rtFixedVals.some((v) => v % 2 === 0 && Math.abs(v - 3150) <= 20)).toBe(true);
  });

  it("splits mid-paragraph <w:br w:type='page'/> across all cases while preserving pageBreakBefore and soft line breaks", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>FIRST</w:t></w:r>
      <w:r><w:br w:type="page"/></w:r>
      <w:r><w:t>SECOND</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>AFTER_HEADER</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>BEFORE</w:t><w:br w:type="page"/><w:t>AFTER</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>MULTI_A</w:t></w:r>
      <w:r><w:br w:type="page"/></w:r>
      <w:r><w:br w:type="page"/></w:r>
      <w:r><w:t>MULTI_B</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pageBreakBefore/></w:pPr>
      <w:r><w:t>NEXT_BY_PBB</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>SOFT_1</w:t><w:br/><w:t>SOFT_2</w:t></w:r>
    </w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;
    const zip = new JSZip();
    zip.file("word/document.xml", xml);
    const buf = await zip.generateAsync({ type: "nodebuffer" });

    const res = await new CanvasPipeline().convertDocxToHwpx(buf);
    const pageTexts = res.canvasDocument.pages.map((p) =>
      p.elements
        .flatMap((e) => e.textRuns || [])
        .map((r) => r.text)
        .join("|"),
    );

    expect(res.canvasDocument.pages.length).toBe(6);
    expect(pageTexts[0]).toBe("FIRST");
    expect(pageTexts[1]).toBe("SECOND|AFTER_HEADER|BEFORE");
    expect(pageTexts[2]).toBe("AFTER|MULTI_A");
    expect(pageTexts[3]).toBe("");
    expect(pageTexts[4]).toBe("MULTI_B");
    expect(pageTexts[5]).toBe("NEXT_BY_PBB|SOFT_1\nSOFT_2");

    // Verify no newline was injected by <w:br w:type="page"/>
    for (const p of res.canvasDocument.pages.slice(0, 5)) {
      for (const el of p.elements) {
        for (const r of el.textRuns || []) {
          expect(r.text).not.toContain("\n");
        }
      }
    }

    const hwpxZip = await JSZip.loadAsync(res.hwpxBuffer!);
    const secXml = (await hwpxZip.file("Contents/section0.xml")?.async("text")) || "";
    expect((secXml.match(/pageBreak="1"/g) || []).length).toBe(5);
    expect(secXml).toContain("FIRST");
    expect(secXml).toContain("SECOND");
    expect(secXml).toContain("MULTI_A");
    expect(secXml).toContain("MULTI_B");
    expect(secXml).toContain("NEXT_BY_PBB");
  });

  it("preserves surrounding flow text and non-duplicated VML shapes in mixed paragraphs (inline, absolute, pure, empty)", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:v="urn:schemas-microsoft-com:vml">
  <w:body>
    <w:p>
      <w:r><w:t>LEFT</w:t></w:r>
      <w:r>
        <w:pict>
          <v:rect style="width:90pt;height:24pt" fillcolor="#e0f2fe" strokecolor="#0284c7" strokeweight="1pt">
            <v:textbox><w:txbxContent><w:p><w:r><w:t>INSIDE</w:t></w:r></w:p></w:txbxContent></v:textbox>
          </v:rect>
        </w:pict>
      </w:r>
      <w:r><w:t>RIGHT</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>ABS_LEFT</w:t></w:r>
      <w:r>
        <w:pict>
          <v:rect style="position:absolute;margin-left:320pt;margin-top:160pt;width:110pt;height:28pt" fillcolor="#fef3c7" strokecolor="#d97706" strokeweight="1pt">
            <v:textbox><w:txbxContent><w:p><w:r><w:t>ABS_INSIDE</w:t></w:r></w:p></w:txbxContent></v:textbox>
          </v:rect>
        </w:pict>
      </w:r>
      <w:r><w:t>ABS_RIGHT</w:t></w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:pict>
          <v:rect style="position:absolute;margin-left:72pt;margin-top:240pt;width:120pt;height:30pt" fillcolor="#f1f5f9">
            <v:textbox><w:txbxContent><w:p><w:r><w:t>PURE_BOX</w:t></w:r></w:p></w:txbxContent></v:textbox>
          </v:rect>
        </w:pict>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:pict>
          <v:rect style="position:absolute;margin-left:72pt;margin-top:300pt;width:120pt;height:20pt" fillcolor="#e2e8f0" strokecolor="#64748b"/>
        </w:pict>
      </w:r>
    </w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;
    const zip = new JSZip();
    zip.file("word/document.xml", xml);
    const buf = await zip.generateAsync({ type: "nodebuffer" });

    const res = await new CanvasPipeline().convertDocxToHwpx(buf);
    const elements = res.canvasDocument.pages[0].elements;
    const allIrTexts = elements.flatMap((e) => (e.textRuns || []).map((r) => r.text));
    const countToken = (list: string[], token: string) => {
      const re = new RegExp(`\\b${token}\\b`, "g");
      return list.reduce((acc, s) => acc + (s.match(re) || []).length, 0);
    };

    const counts = Object.fromEntries(
      ["LEFT", "INSIDE", "RIGHT", "ABS_LEFT", "ABS_INSIDE", "ABS_RIGHT", "PURE_BOX"].map((t) => [
        t,
        countToken(allIrTexts, t),
      ]),
    );
    expect(counts).toEqual({
      LEFT: 1,
      INSIDE: 1,
      RIGHT: 1,
      ABS_LEFT: 1,
      ABS_INSIDE: 1,
      ABS_RIGHT: 1,
      PURE_BOX: 1,
    });

    // Inline chunks should advance horizontally across LEFT -> INSIDE -> RIGHT
    const leftEl = elements.find((e) => (e.textRuns || []).some((r) => r.text === "LEFT"))!;
    const insideEl = elements.find((e) => (e.textRuns || []).some((r) => r.text === "INSIDE"))!;
    const rightEl = elements.find((e) => (e.textRuns || []).some((r) => r.text === "RIGHT"))!;
    expect(leftEl.bounds.x).toBeLessThan(insideEl.bounds.x);
    expect(insideEl.bounds.x).toBeLessThan(rightEl.bounds.x);

    // The empty VML rectangle should survive once at its original position.
    const emptyCards = elements.filter((e) => e.type === "card" && !e.textRuns?.length);
    expect(emptyCards.map((e) => e.bounds)).toEqual([{ x: 72, y: 300, width: 120, height: 20 }]);

    const hwpxZip = await JSZip.loadAsync(res.hwpxBuffer!);
    const secXml = (await hwpxZip.file("Contents/section0.xml")?.async("text")) || "";
    const hwpxTexts = Array.from(secXml.matchAll(/<hp:t(?:\s[^>]*)?>([\s\S]*?)<\/hp:t>/g)).map((m) => m[1]);
    const hwpxCounts = Object.fromEntries(
      ["LEFT", "INSIDE", "RIGHT", "ABS_LEFT", "ABS_INSIDE", "ABS_RIGHT", "PURE_BOX"].map((t) => [
        t,
        countToken(hwpxTexts, t),
      ]),
    );
    expect(hwpxCounts).toEqual({
      LEFT: 1,
      INSIDE: 1,
      RIGHT: 1,
      ABS_LEFT: 1,
      ABS_INSIDE: 1,
      ABS_RIGHT: 1,
      PURE_BOX: 1,
    });
  });
});
