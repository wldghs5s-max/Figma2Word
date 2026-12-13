import JSZip from "jszip";
import { expect, it } from "vitest";
import type { FigmaNode } from "../src/parser/types.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { createBusinessDataTableFixture } from "./fixtures/generalization/figmaFixtures.js";

const box = { x: 650, y: -70, width: 240, height: 80 };
const paint = { type: "SOLID", color: { r: .25, g: .5, b: .75 }, visible: true };
const text: FigmaNode = {
  id: "title", type: "TEXT", name: "Title", characters: "점검\nReport", style: { fontSize: 16 },
  absoluteBoundingBox: box, fills: [paint],
};

async function roundtrip(node: FigmaNode) {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma(node, { format: "both" });
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  const word = await (await JSZip.loadAsync(direct.docxBuffer!)).file("word/document.xml")!.async("string");
  const section = async (buffer: Buffer) => (await JSZip.loadAsync(buffer)).file("Contents/section0.xml")!.async("string");
  return {
    page: direct.canvasDocument.pages[0], via: via.canvasDocument.pages[0], word,
    sections: await Promise.all([section(direct.hwpxBuffer!), section(via.hwpxBuffer!)]),
  };
}

it("renders a selected text node once, using its fill as ink on a neutral page", async () => {
  const { page, via, word, sections } = await roundtrip(text);
  expect(page.backgroundColor).toBeUndefined();
  expect(page.frameId).toBe(text.id);
  expect(page.bounds).toEqual({ x: 0, y: 0, width: 180, height: 60 });
  expect(page.elements).toHaveLength(1);
  expect(page.elements[0]).toMatchObject({ id: "title", type: "text", bounds: page.bounds, textRuns: [{ color: "#4080BF" }] });
  expect(via.elements).toHaveLength(1);
  for (const xml of [word, ...sections]) expect(xml.match(/점검|Report/g)).toEqual(["점검", "Report"]);
});

it.each([["RECTANGLE", "card"], ["ELLIPSE", "oval"]])("keeps a standalone %s editable", async (type, expected) => {
  const shape = { id: "shape", name: "Shape", type, absoluteBoundingBox: box, fills: [paint] };
  const { page, via } = await roundtrip(shape);
  expect(page.elements).toHaveLength(1);
  expect(page.elements[0]).toMatchObject({ type: expected, bounds: page.bounds, style: { fillColor: "#4080BF" } });
  expect(page.backgroundColor).toBeUndefined();
  expect(via.elements).toHaveLength(1);
});

it.each([[240, 0], [0, 80], [240, 80]])("preserves the endpoints of a selected %i by %i line", async (width, height) => {
  const { page, via, word, sections } = await roundtrip({
    id: "rule", type: "LINE", name: "Rule", absoluteBoundingBox: { ...box, width, height }, strokes: [paint], strokeWeight: 2,
  });
  for (const p of [page, via]) {
    expect(p.bounds.width).toBeGreaterThan(0);
    expect(p.bounds.height).toBeGreaterThan(0);
    expect(p.elements).toHaveLength(1);
    expect(p.elements[0]).toMatchObject({ type: "line", bounds: { width: width * .75, height: height * .75 } });
  }
  expect(word).toContain("<v:line ");
  for (const xml of sections) {
    if (width && height) {
      expect(xml.match(/<hp:line\b/g)).toHaveLength(1);
    } else {
      // Solid axis-aligned dividers are stored as filled strips.
      expect(xml.match(/<hp:rect\b/g)).toHaveLength(1);
      expect(xml).toContain('horzOffset="0"');
      expect(xml).toContain('vertOffset="0"');
      expect(xml).toContain('width="' + (width || 2) * 75 + '"');
      expect(xml).toContain('height="' + (height || 2) * 75 + '"');
    }
  }
});

it.each(["FRAME", "INSTANCE", "TABLE"])("keeps a standalone %s grid editable", async type => {
  const container = { ...createBusinessDataTableFixture().children![0], type };
  const { page, via, sections } = await roundtrip(container);
  for (const p of [page, via]) {
    const tables = p.elements.filter(e => e.tableData);
    expect(tables).toHaveLength(1);
    expect(tables[0].tableData!.cells.flat()).toHaveLength(15);
    expect(tables[0].bounds).toEqual({ x: 0, y: 0, width: 525, height: 120 });
  }
  for (const xml of sections) expect(xml.match(/<hp:tbl\b/g)).toHaveLength(1);
});

it("retains the existing page background without a duplicate when a frame contains text", async () => {
  const { page } = await roundtrip({ id: "screen", type: "FRAME", name: "Screen", absoluteBoundingBox: box,
    fills: [paint], children: [{ ...text, fills: [] }] });
  expect(page.backgroundColor).toBe("#4080BF");
  expect(page.elements.map(e => e.id)).toEqual(["title"]);
});

it("keeps a selected frame's local image behind its label exactly once", async () => {
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma({
    id: "banner", type: "FRAME", name: "Banner", absoluteBoundingBox: box,
    fills: [{ type: "IMAGE", imageRef: "asset" }], children: [text],
  }, { format: "both", imageMap: { asset: "data:image/png;base64," + pixel } });
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  for (const result of [direct, via]) {
    expect(result.canvasDocument.pages[0].elements.map(e => e.type)).toEqual(["image", "text"]);
    const zip = await JSZip.loadAsync(result.hwpxBuffer!);
    const section = await zip.file("Contents/section0.xml")!.async("string");
    expect(section.match(/<hp:pic\b/g)).toHaveLength(1);
    expect(section.match(/점검/g)).toHaveLength(1);
  }
});

it("uses a vertical strip for a legacy divider rotated from a flat box", async () => {
  const { page, via } = await roundtrip({ id: "rule", type: "LINE", name: "Rule",
    absoluteBoundingBox: { ...box, height: 0 }, rotation: -Math.PI / 2, strokes: [paint], strokeWeight: 2 });
  for (const p of [page, via]) {
    expect(p.bounds).toMatchObject({ width: 1.5, height: 180 });
    expect(p.elements[0].bounds).toEqual({ x: .75, y: 0, width: 0, height: 180 });
  }
});

it("keeps the original name and id through repeated XML exports without decoding literal entities", async () => {
  const name = `검토 & <상태> "a" 'b' &amp; &#x26;`;
  const id = "layer&A&amp;B";
  const { page, via, sections } = await roundtrip({ ...text, name, id });
  for (const doc of [page, via]) expect(doc.elements[0]).toMatchObject({ name, id });
  const names = sections.map(xml => xml.match(/<hp:drawText [^>]*name="([^"]*)"/)?.[1]);
  expect(names).toEqual(Array(2).fill("검토 &amp; &lt;상태&gt; &quot;a&quot; &apos;b&apos; &amp;amp; &amp;#x26;"));
});

it("recovers the table title and id before grouping its cells", async () => {
  const node = { ...createBusinessDataTableFixture().children![0], name: "품목 & 가격 <가>", id: "id&x" };
  const { page, via } = await roundtrip(node);
  for (const doc of [page, via]) {
    const table = doc.elements.find(e => e.type === "table")!;
    expect(table).toMatchObject({ name: node.name, id: node.id });
    expect(table.tableData!.cells.flat()).toHaveLength(15);
  }
});
