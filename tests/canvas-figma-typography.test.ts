import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import type { FigmaNode, FigmaTypeStyle } from "../src/parser/types.js";
import { createMobileTableFixture } from "./fixtures/generalization/figmaFixtures.js";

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
