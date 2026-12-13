import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import type { FigmaNode, FigmaTypeStyle } from "../src/parser/types.js";
import { createMobileTableFixture } from "./fixtures/generalization/figmaFixtures.js";

it.each([
  ["안내 café".normalize("NFD"), 55, undefined],
  ["한🙋🏽", 22, "91"],
  ["한1️⃣", 22, "91"],
] as const)("fits the editable Figma text %s using its displayed characters", async (characters, width, scale) => {
  const input: FigmaNode = { id: "t", type: "TEXT", name: "Label", characters,
    style: { fontFamily: "Inter", fontSize: 12, lineHeightPx: 18, textAutoResize: "NONE" },
    absoluteBoundingBox: { x: 0, y: 0, width, height: 18 } };
  const result = await new CanvasPipeline().convertFigma(input, { format: "both", scalePolicy: "1:1" });
  const xml = await (await JSZip.loadAsync(result.docxBuffer!)).file("word/document.xml")!.async("string");
  expect(xml).toContain(characters);
  expect(xml.match(/<w:w w:val="(\d+)"/)?.[1]).toBe(scale);
});

it("counts joined symbols once at the 80-character Word wrapping threshold", async () => {
  for (const size of [79, 80]) {
    const characters = "가".repeat(size - 1) + "👩‍👩‍👧‍👦";
    const input: FigmaNode = { id: "t", type: "TEXT", name: "Long", characters,
      style: { fontFamily: "Inter", fontSize: 12, lineHeightPx: 18, textAutoResize: "HEIGHT" },
      absoluteBoundingBox: { x: 0, y: 0, width: 1200, height: 18 } };
    const result = await new CanvasPipeline().convertFigma(input, { format: "both", scalePolicy: "1:1" });
    const xml = await (await JSZip.loadAsync(result.docxBuffer!)).file("word/document.xml")!.async("string");
    expect(xml).toContain(characters);
    expect(xml).toContain("mso-wrap-style:" + (size === 79 ? "none" : "square"));
  }
});

function sample(style: FigmaTypeStyle, table: boolean) {
  const input: FigmaNode = table ? createMobileTableFixture() : {
    type: "TEXT", id: "label", name: "Label", absoluteBoundingBox: { x: 30, y: 20, width: 240, height: 40 },
  };
  const fillText = (node: FigmaNode) => {
    if (node.type === "TEXT") {
      node.characters = "라벨 Ab";
      node.style = { fontFamily: "Inter", fontSize: 12, ...style };
    }
    node.children?.forEach(fillText);
  };
  fillText(input);
  return input;
}

async function appliedStyles(buffer: Buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const header = await zip.file("Contents/header.xml")!.async("string");
  const section = await zip.file("Contents/section0.xml")!.async("string");
  const paragraphs = new Map([...header.matchAll(/<hh:paraPr id="(\d+)"[\s\S]*?<hh:lineSpacing type="(\w+)" value="(\d+)"/g)]
    .map(m => [m[1], m[2] + " " + m[3]]));
  const chars = new Map([...header.matchAll(/<hh:charPr id="(\d+)" height="(\d+)"[\s\S]*?<hh:fontRef hangul="(\d+)" latin="(\d+)"/g)]
    .map(m => [m[1], { size: Number(m[2]), hangul: m[3], latin: m[4] }]));
  const face = (lang: string, id: string) => header.split('<hh:fontface lang="' + lang + '"')[1]
    .split("</hh:fontface>")[0].split('<hh:font id="' + id + '" face="')[1].split('"')[0];
  return [...section.matchAll(/<hp:p\b[^>]*paraPrIDRef="(\d+)"[^>]*>\s*<hp:run charPrIDRef="(\d+)">\s*<hp:t>라벨 Ab<\/hp:t>/g)]
    .map(m => {
      const char = chars.get(m[2])!;
      return { line: paragraphs.get(m[1]), size: char.size, latin: face("LATIN", char.latin), hangul: face("HANGUL", char.hangul) };
    });
}

async function render(style: FigmaTypeStyle, table: boolean) {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma(sample(style, table), { format: "both" });
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  return { docx: direct.docxBuffer!, direct: await appliedStyles(direct.hwpxBuffer!), via: await appliedStyles(via.hwpxBuffer!) };
}

it.each([true, false])("uses the Word single-line equivalent for automatic Figma spacing (table=%s)", async table => {
  for (const style of [{}, { lineHeightUnit: "INTRINSIC_%", lineHeightPx: 40 }, { lineHeightPx: 0 }]) {
    const { direct, via } = await render(style, table);
    const expected = Array(table ? 9 : 1).fill("PERCENT 120");
    expect(via.map(p => p.line)).toEqual(expected);
    expect(direct.map(p => p.line)).toEqual(expected);
  }
});

it.each([true, false])("resolves the Korean fallback without replacing the Latin typeface (table=%s)", async table => {
  for (const family of ["Inter", "Pretendard"]) {
    const { direct, via } = await render({ fontFamily: family }, table);
    const expected = { latin: family, hangul: family === "Inter" ? "맑은 고딕" : family };
    for (const path of [via, direct]) {
      expect(path).toHaveLength(table ? 9 : 1);
      for (const value of path) expect(value).toMatchObject(expected);
    }
  }
});

it.each([11, 13])("keeps hundredths of a point for a %i px font in direct HWPX", async fontSize => {
  const { direct } = await render({ fontSize }, false);
  expect(direct.map(p => p.size)).toEqual([fontSize * 75]);
});

async function reimport(docx: Buffer, edit: (xml: string) => string) {
  const zip = await JSZip.loadAsync(docx);
  const xml = await zip.file("word/document.xml")!.async("string");
  const modified = edit(xml);
  expect(modified).not.toEqual(xml);
  zip.file("word/document.xml", modified);
  const result = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  return appliedStyles(result.hwpxBuffer!);
}

it.each([true, false])("keeps authored fixed spacing while Word protects tight glyphs (table=%s)", async table => {
  for (const [lineHeightPx, expected] of [[12, 1800], [25.125, 3768]]) {
    const { docx, direct, via } = await render({ fontSize: 16, lineHeightPx }, table);
    const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
    if (lineHeightPx === 12) expect(xml).toContain('w:line="180" w:lineRule="atLeast"');
    else if (!table) expect(xml).toContain('w:line="377" w:lineRule="exact"');
    expect(direct.map(p => p.line)).toEqual(Array(table ? 9 : 1).fill("FIXED " + expected));
    expect(via.map(p => p.line)).toEqual(direct.map(p => p.line));
  }
});

it.each([true, false])("honors edited and removed Word spacing (table=%s)", async table => {
  const { docx } = await render({ fontSize: 16, lineHeightPx: 12 }, table);
  const before = 'w:line="180" w:lineRule="atLeast"';
  for (const [replacement, expected] of [
    ['w:line="360" w:lineRule="atLeast"', "PERCENT 150"],
    ['w:line="360" w:lineRule="exact"', "FIXED 3600"],
    ['w:line="180" w:lineRule="auto"', "PERCENT 90"],
    ["", "PERCENT 120"],
  ]) {
    const values = await reimport(docx, xml => xml.replaceAll(before, replacement));
    expect(values.map(p => p.line)).toEqual(Array(table ? 9 : 1).fill(expected));
  }
});

it.each([true, false])("keeps fixed spacing in saved shapes only while the export hint survives (table=%s)", async table => {
  const { docx, direct } = await render({ fontSize: 16, lineHeightPx: 12 }, table);
  const saved = await reimport(docx, xml => {
    let id = 1024;
    return xml.replace(/ o:title="[^"]*"/g, "").replace(/<v:rect /g, () => '<v:rect o:spid="_x0000_s' + (++id) + '" ');
  });
  expect(saved.map(p => p.line)).toEqual(direct.map(p => p.line));
  const unmarked = await reimport(docx, xml => xml.replace(/_lhm900/g, ""));
  expect(unmarked.map(p => p.line)).toEqual(Array(table ? 9 : 1).fill("PERCENT 120"));
});

it("ignores an old Figma line height when the author splits the paragraph", async () => {
  const { docx } = await render({ fontSize: 16, lineHeightPx: 12 }, false);
  const split = await reimport(docx, xml => xml.replace(/(<w:txbxContent>\s*)(<w:p>[\s\S]*?<\/w:p>)/, "$1$2$2"));
  expect(split.map(p => p.line)).toEqual(["PERCENT 120", "PERCENT 120"]);
});

it.each([true, false])("keeps the Figma type size when unedited but adopts the live Word size (table=%s)", async table => {
  const { docx, direct, via } = await render({ fontSize: 13, lineHeightPx: 14 }, table);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const values = Array(table ? 9 : 1).fill(975);
  expect(direct.map(c => c.size)).toEqual(values);
  expect(via.map(c => c.size)).toEqual(values);
  expect(xml).toContain('<w:sz w:val="20"');
  const edited = await reimport(docx, xml => xml.replace(/(<w:sz(?:Cs)?\b[^>]*w:val=")20"/g, (_, prefix) => prefix + '33"'));
  expect(edited.map(c => c.size)).toEqual(values.map(() => 1650));
  for (const edit of [
    (xml: string) => xml.replace(/ f2w:sizePt="[^"]*"/g, ""),
    (xml: string) => xml.replace(/ f2w:sizePt="[^"]*"/g, ' f2w:sizePt="900"'),
    (xml: string) => xml.replace(/ xmlns:f2w="[^"]*"/g, ' xmlns:f2w="urn:another-producer"'),
  ]) {
    const fallback = await reimport(docx, edit);
    expect(fallback.map(c => c.size)).toEqual(values.map(() => 1000));
  }
});

it("distinguishes adjacent sizes even across half-point rounding thresholds", async () => {
  const pipeline = new CanvasPipeline();
  const node = sample({}, false);
  node.characters = "ABCD";
  node.characterStyleOverrides = [1, 2, 3, 4];
  node.styleOverrideTable = {
    1: { fontSize: 8.249 }, 2: { fontSize: 8.25 }, 3: { fontSize: 8.36 }, 4: { fontSize: 8.5 },
  };
  const direct = await pipeline.convertFigma(node, { format: "both", scalePolicy: "1:1" });
  const docx = await JSZip.loadAsync(direct.docxBuffer!);
  const xml = await docx.file("word/document.xml")!.async("string");
  const sizes = (await pipeline.convertDocxToHwpx(direct.docxBuffer!)).canvasDocument.pages[0]
    .elements[0].textRuns!.map(r => Math.round(r.fontSizePt! * 100));
  expect([...xml.matchAll(/<w:sz w:val="(\d+)"/g)].map(m => +m[1])).toEqual([16, 17, 17, 17]);
  expect(sizes).toEqual([825, 825, 836, 850]);
  expect(xml.match(/f2w:sizePt=/g)).toHaveLength(3);
});

it.each([false, true])("keeps fractional sizes and fixed spacing on repeated Word exports (table=%s)", async table => {
  for (const lineHeightPx of [11.3125, 21.125]) {
    const { docx, direct } = await render({ fontSize: 13, lineHeightPx }, table);
    const xml = async (bytes: Buffer) => (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    const originalRule = (await xml(docx)).match(/w:line="\d+" w:lineRule="\w+"/)![0];
    let bytes = docx;
    for (let pass = 0; pass < 3; pass++) {
      const result = await new CanvasPipeline().convertDocxToHwpx(bytes);
      expect(await appliedStyles(result.hwpxBuffer!)).toEqual(direct);
      bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
      const word = await xml(bytes);
      expect(word).toContain(originalRule);
      expect(word).toContain('f2w:sizePt="9.75"');
    }
  }
});

it("retains automatic Word fitting separately from an edited or deleted width", async () => {
  const pipe = new CanvasPipeline();
  const input = sample({ fontSize: 10 }, false);
  input.characters = "안녕하세요";
  input.absoluteBoundingBox = { x: 0, y: 0, width: 45, height: 14 };
  const source = await pipe.convertFigma(input, { format: "docx", scalePolicy: "1:1" });
  const pkg = await JSZip.loadAsync(source.docxBuffer!);
  const xml = await pkg.file("word/document.xml")!.async("string");
  const automatic = xml.match(/<w:w\b[^>]*f2w:fitPct="\d+"[^>]*\/>/)![0];
  for (const mode of ["automatic", "edited", "removed"]) {
    const tag = mode === "automatic" ? automatic : mode === "edited" ? automatic.replace(/w:val="\d+"/, 'w:val="75"') : "";
    pkg.file("word/document.xml", xml.replace(automatic, tag));
    const result = await pipe.convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
    expect(result.canvasDocument.pages[0].elements[0].textRuns![0].textScalePct).toBe(mode === "edited" ? 75 : undefined);
    const bytes = await new DocxCanvasRenderer().renderToBuffer(result.canvasDocument);
    const word = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
    expect(word.match(/<w:w\b[^>]*\/>/)?.[0] ?? "").toBe(mode === "edited" ? '<w:w w:val="75"/>' : tag);
  }
});

it("leaves sizes exactly representable by Word free of extra markup", async () => {
  const { docx, direct, via } = await render({ fontSize: 12 }, false);
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  expect(xml).not.toContain("f2w:");
  expect(via).toEqual(direct);
});

it("distinguishes automatic Word fallback fitting from a user-edited text scale", async () => {
  const pipe = new CanvasPipeline();
  const input = sample({ fontSize: 10 }, false);
  input.characters = "안녕하세요";
  input.absoluteBoundingBox = { x: 0, y: 0, width: 45, height: 14 };
  const source = await pipe.convertFigma(input, { format: "docx", scalePolicy: "1:1" });
  const pkg = await JSZip.loadAsync(source.docxBuffer!);
  const xml = await pkg.file("word/document.xml")!.async("string");
  expect(xml).toMatch(/<w:w w:val="\d+"/);
  const read = async (bytes: Buffer) => (await pipe.convertDocxToHwpx(bytes)).canvasDocument
    .pages[0].elements[0].textRuns![0].textScalePct;
  expect(await read(source.docxBuffer!)).toBeUndefined();
  pkg.file("word/document.xml", xml.replace(/<w:w w:val="\d+"/, '<w:w w:val="75"'));
  expect(await read(await pkg.generateAsync({ type: "nodebuffer" }))).toBe(75);
});
