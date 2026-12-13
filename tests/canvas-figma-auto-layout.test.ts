import { expect, it } from "vitest";
import { FigmaCanvasParser } from "../src/canvas/parser/figmaCanvasParser.js";
import type { FigmaNode } from "../src/parser/types.js";

const labels: FigmaNode[] = ["A", "B", "C"].map(id => ({
  id, type: "TEXT", name: id, characters: id, style: { fontSize: 14, lineHeightPx: 20 },
}));
function boxes(options: Partial<FigmaNode>) {
  const frame: FigmaNode = {
    id: "sheet", type: "FRAME", name: "Auto", children: labels,
    absoluteBoundingBox: { x: -50, y: 15, width: 236, height: 212 },
    paddingLeft: 8, paddingRight: 12, paddingTop: 6, paddingBottom: 14, itemSpacing: 0,
    ...options,
  };
  return new FigmaCanvasParser({ scalePolicy: "1:1" }).parse(frame)
    .pages[0].elements.map(element => element.bounds);
}

it.each(["MIN", "CENTER", "MAX"] as const)("fills the inner row at %s without inventing a gap", primaryAxisAlignItems => {
  expect(boxes({ layoutMode: "HORIZONTAL", primaryAxisAlignItems }))
    .toEqual([8, 80, 152].map(x => ({ x, y: 6, width: 72, height: 192 })));
});

it("shares narrow rows without clipping the last label", () => {
  const row = boxes({ layoutMode: "HORIZONTAL", itemSpacing: 3,
    absoluteBoundingBox: { x: 0, y: 0, width: 116, height: 72 } });
  expect(row.map(b => [b.x, b.width])).toEqual([[8, 30], [41, 30], [74, 30]]);
});

it.each([
  ["MIN", 0, [6, 30, 54]],
  ["CENTER", 0, [66, 90, 114]],
  ["MAX", 8, [110, 142, 174]],
  ["SPACE_BETWEEN", 8, [6, 90, 174]],
] as const)("measures the column before applying %s", (primaryAxisAlignItems, itemSpacing, expected) => {
  const column = boxes({ layoutMode: "VERTICAL", primaryAxisAlignItems, itemSpacing,
    children: [labels[0], { ...labels[1], id: "hidden", visible: false }, ...labels.slice(1)] });
  expect(column.map(b => b.y)).toEqual(expected);
});

it("positions nested text after centering the parent and respects fixed child coordinates", () => {
  const group: FigmaNode = { id: "sub", type: "GROUP", name: "Group", children: [labels[0]],
    paddingTop: 3, primaryAxisSizingMode: "AUTO" } as FigmaNode;
  const centered = boxes({ layoutMode: "VERTICAL", primaryAxisAlignItems: "CENTER", children: [group] });
  expect(centered[0].y).toBe(6 + (192 - 27) / 2 + 3);
  const fixed = { ...labels[0], absoluteBoundingBox: { x: -42, y: 21, width: 100, height: 24 } };
  const mixed = boxes({ layoutMode: "VERTICAL", primaryAxisAlignItems: "MAX", children: [fixed, labels[1]] });
  expect(mixed.map(b => b.y)).toEqual([6, 30]);
});

it.each([0, 8, 6.5])("fills each gap around a fixed sibling independently with %s px spacing", itemSpacing => {
  const fixed = { ...labels[1], absoluteBoundingBox: { x: 10, y: 21, width: 40, height: 192 } };
  const row = boxes({ layoutMode: "HORIZONTAL", primaryAxisAlignItems: "CENTER", itemSpacing,
    children: [labels[0], fixed, labels[2]] });
  expect(row.map(b => [b.x, b.width])).toEqual([
    [8, 52 - itemSpacing], [60, 40], [100 + itemSpacing, 124 - itemSpacing],
  ]);
});

it("ignores hidden anchors and divides only the interval up to the next fixed item", () => {
  const fixed = (id: string, x: number) => ({ ...labels[0], id, name: id, characters: id,
    absoluteBoundingBox: { x: x - 50, y: 21, width: 20, height: 192 } });
  const row = boxes({ layoutMode: "HORIZONTAL", itemSpacing: 4, children: [
    fixed("First", 8), labels[0], { ...fixed("Hidden", 60), visible: false },
    labels[1], fixed("Second", 120), labels[2],
  ] });
  expect(row.map(b => [b.x, b.width])).toEqual([[8, 20], [32, 40], [76, 40], [120, 20], [144, 80]]);
});
