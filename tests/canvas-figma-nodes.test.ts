import JSZip from "jszip";
import { expect, it } from "vitest";
import type { FigmaNode } from "../src/parser/types.js";
import { FigmaCanvasParser } from "../src/canvas/parser/figmaCanvasParser.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { filterFigmaNodeByFrames } from "../src/pipeline/index.js";

function label(id: string, x: number): FigmaNode {
  return {
    id, name: "Label " + id, type: "TEXT", characters: "Page " + id,
    absoluteBoundingBox: { x, y: 0, width: 400, height: 100 }, style: { fontSize: 14 },
  };
}

const first: FigmaNode = {
  id: "2:1", name: "First", type: "FRAME", absoluteBoundingBox: { x: 500, y: 0, width: 400, height: 600 },
  children: [label("2:2", 500)],
};
const nodes = { "2:1": { document: first }, "1:1": label("1:1", 10), "3:1": { document: label("3:1", 0) } };

it("exports each nodes entry in response order with its own page and editable text", async () => {
  const pipe = new CanvasPipeline();
  const direct = await pipe.convertFigma({ name: "Packet", nodes }, { format: "both", scalePolicy: "css-96dpi" });
  expect(direct.canvasDocument.title).toBe("Packet");
  expect(direct.canvasDocument.pages.map(p => [p.pageNumber, p.frameId, p.bounds.height]))
    .toEqual([[1, "2:1", 450], [2, "1:1", 75], [3, "3:1", 75]]);
  const via = await pipe.convertDocxToHwpx(direct.docxBuffer!);
  expect(via.stats.pageCount).toBe(3);
  for (const result of [direct, via]) {
    const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
    expect(section.match(/Page \d:\d/g)).toEqual(["Page 2:2", "Page 1:1", "Page 3:1"]);
    expect(section.match(/pageBreak="1"/g)).toHaveLength(2);
  }
});

it("skips missing entries without dropping later nodes and reports the skipped count", () => {
  const result = new FigmaCanvasParser().parse({ nodes: { "8:1": null, ...nodes, "9:1": { document: null } } });
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1", "1:1", "3:1"]);
  expect(result.diagnostics.warnings).toContainEqual(expect.stringMatching(/2 invalid/i));
});

it("applies selectedFrameIds to nodes before emitting pages", () => {
  const result = new FigmaCanvasParser({ selectedFrameIds: ["3:1", "1:1"] }).parse({ nodes });
  expect(result.pages.map(p => p.frameId)).toEqual(["1:1", "3:1"]);
  expect(result.title).toBe("Label 1:1");
});

it("does not substitute an unrelated document for an empty selection", () => {
  expect(() => new FigmaCanvasParser({ selectedFrameIds: ["missing"] }).parse({ nodes })).toThrow(/selected/i);
  expect(() => new FigmaCanvasParser().parse({ nodes: { "8:1": null } })).toThrow(/Invalid Figma JSON/);
});

it("keeps existing single-document precedence when a snapshot also contains nodes", () => {
  const result = new FigmaCanvasParser().parse({ document: first, nodes });
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1"]);
});

it("retains an explicitly selected frame inside a returned canvas without exporting its siblings", () => {
  const other = { ...first, id: "5:1", children: [label("5:2", 500)] };
  const canvas = { id: "0:1", type: "CANVAS", name: "Sheet", children: [first, other] };
  const result = new FigmaCanvasParser({ selectedFrameIds: ["5:1"] })
    .parse({ nodes: { "0:1": { document: canvas }, "3:1": nodes["3:1"] } });
  expect(result.pages.map(p => p.frameId)).toEqual(["5:1"]);
});

const short = { ...first, absoluteBoundingBox: { ...first.absoluteBoundingBox!, height: 140 } };
const loose = label("4:2", 0);
const sheet: FigmaNode = { id: "0:1", type: "CANVAS", name: "Sheet", children: [short, loose] };

it("keeps auto grouping only for implicit selections", () => {
  const auto = new FigmaCanvasParser().parse(sheet);
  expect(auto.pages.map(p => p.frameId)).toEqual(["0:1"]);
  expect(JSON.stringify(auto.pages)).toContain("Page 4:2");
  const result = new FigmaCanvasParser({ selectedFrameIds: ["2:1"] }).parse(sheet);
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1"]);
  expect(JSON.stringify(result.pages)).not.toContain("Page 4:2");
});

it("keeps short frames separate and in reading order, skipping unknown IDs", () => {
  const left = { ...short, id: "3:1", absoluteBoundingBox: { ...short.absoluteBoundingBox, x: 0 }, children: [loose] };
  const result = new FigmaCanvasParser({ selectedFrameIds: ["2:1", "missing", "3:1"] })
    .parse({ figmaNode: { ...sheet, children: [short, left] } });
  expect(result.pages.map(p => p.frameId)).toEqual(["3:1", "2:1"]);
});

it.each(["GROUP", "SECTION", "FRAME"])("finds selected descendants inside a %s", type => {
  const wrapper = { id: "0:2", type, name: "Wrapper", children: [loose, first] };
  const document = { ...sheet, children: [wrapper] };
  for (const input of [{ document }, { nodes: { "0:1": { document } } }, wrapper]) {
    const result = new FigmaCanvasParser({ selectedFrameIds: ["2:1"] }).parse(input);
    expect(result.pages.map(p => p.frameId)).toEqual(["2:1"]);
    expect(JSON.stringify(result.pages)).not.toContain("Page 4:2");
  }
});

it("does not export a selection twice through a page and an individual entry", () => {
  const result = new FigmaCanvasParser({ selectedFrameIds: ["2:1", "alias"] })
    .parse({ nodes: { "0:1": { document: { ...sheet, children: [first] } }, "2:1": first, alias: loose } });
  expect(result.pages.map(p => p.frameId)).toEqual(["2:1", "4:2"]);
});

it("rejects empty, hidden and unmatched selections across input forms", () => {
  expect(() => new FigmaCanvasParser({ selectedFrameIds: [] }).parse(first)).toThrow(/selected/i);
  const parser = new FigmaCanvasParser({ selectedFrameIds: ["2:1"] });
  for (const input of [loose, { figmaNode: loose }, { document: { ...sheet, visible: false } },
    { nodes: { "2:1": { ...first, visible: false } } }]) {
    expect(() => parser.parse(input)).toThrow(/selected/i);
  }
});

it("filters unselected direct frames alongside canvases in the web input", () => {
  const document: FigmaNode = { id: "0:0", name: "File", type: "DOCUMENT", children: [sheet, loose] };
  const filtered = filterFigmaNodeByFrames(document, ["2:1"]) as FigmaNode;
  expect(filtered.children?.map(child => child.id)).toEqual(["0:1"]);
  expect(filtered.children?.[0].children).toEqual([short]);
  expect(document.children).toEqual([sheet, loose]);
});

const nested = { ...first, children: [{ ...short, id: "nested", type: "GROUP", children: first.children }] };

it.each([true, false])("keeps the selected ancestor in its response position (child first = %s)", childFirst => {
  const child = { document: label("2:2", 500) };
  const parent = { document: nested };
  const sibling = label("8:1", 0);
  const entries = childFirst
    ? { "2:2": child, "8:1": sibling, alias: parent }
    : { alias: parent, "8:1": sibling, "2:2": child };
  const result = new FigmaCanvasParser({ selectedFrameIds: ["alias", "8:1", "2:2"] }).parse({ nodes: entries });
  expect(result.pages.map(p => p.frameId)).toEqual(childFirst ? ["8:1", "2:1"] : ["2:1", "8:1"]);
  expect(result.title).toBe(childFirst ? sibling.name : nested.name);
  expect(result.pages.flatMap(p => p.elements).filter(e => e.id === "2:2")).toHaveLength(1);
});

it("preserves independent node exports and an explicitly selected child without a selected parent", () => {
  const input = { nodes: { "2:2": label("2:2", 500), "2:1": nested } };
  expect(new FigmaCanvasParser().parse(input).pages.map(p => p.frameId)).toEqual(["2:2", "2:1"]);
  const child = new FigmaCanvasParser({ selectedFrameIds: ["2:2"] }).parse(input);
  expect(child.pages.map(p => p.frameId)).toEqual(["2:2"]);
});
