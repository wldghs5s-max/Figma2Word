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

it.each([
  ["CENTER", 0, [66, 90, 114]],
  ["MAX", 8, [110, 142, 174]],
  ["SPACE_BETWEEN", 8, [6, 90, 174]],
] as const)("keeps the %s column aligned when the middle label has coordinates", (primaryAxisAlignItems, itemSpacing, expected) => {
  const fixed = { ...labels[1], absoluteBoundingBox: { x: -42, y: 15 + expected[1], width: 216, height: 24 } };
  const column = boxes({ layoutMode: "VERTICAL", primaryAxisAlignItems, itemSpacing,
    children: [labels[0], fixed, labels[2]] });
  expect(column.map(b => b.y)).toEqual(expected);
});

function centeredFrame(id: string, sizing: Partial<FigmaNode>): FigmaNode {
  return { id, type: "FRAME", name: id, layoutMode: "VERTICAL", primaryAxisAlignItems: "CENTER", ...sizing,
    children: [{ ...labels[0], id: id + "-text", characters: id }] };
}

function contentFrame(mode: "HORIZONTAL" | "VERTICAL"): FigmaNode {
  const fixed = (label: FigmaNode, x: number, y: number): FigmaNode => ({
    ...label, layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED", size: { x, y },
  });
  return {
    id: "content", name: "Content", type: "FRAME", layoutMode: mode,
    layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG", size: { x: 3, y: 3 },
    paddingLeft: 4, paddingRight: 6, paddingTop: 3, paddingBottom: 7, itemSpacing: 5,
    children: [fixed(labels[0], 30, 20), { ...fixed(labels[2], 300, 400), visible: false }, fixed(labels[1], 60, 32)],
  };
}

const badge: FigmaNode = {
  ...labels[2], id: "badge", layoutPositioning: "ABSOLUTE",
  absoluteBoundingBox: { x: 78, y: 99, width: 50, height: 30 },
};

function cards(secondWidth = 111): FigmaNode[] {
  return labels.map((label, i) => ({ ...label, layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED",
    size: { x: [100, secondWidth, 38][i], y: [24, 36, 29][i] } }));
}

it.each([110.75, 111, 111.25])("wraps a %spx card only when it crosses the padded edge", width => {
  const [a, b, c] = cards(width);
  const items = boxes({ layoutMode: "HORIZONTAL", layoutWrap: "WRAP", itemSpacing: 5, counterAxisSpacing: 7,
    children: [a, { ...b, id: "hidden", visible: false }, b, c] });
  expect(items.map(item => [item.x, item.y])).toEqual(width > 111
    ? [[8, 6], [8, 37], [13 + width, 37]]
    : [[8, 6], [113, 6], [8, 49]]);
});

it("aligns each wrapped row independently and leaves an absolute badge in place", () => {
  const [a, b, c] = cards();
  const row = boxes({ layoutMode: "HORIZONTAL", layoutWrap: "WRAP", itemSpacing: 5, counterAxisSpacing: 7,
    primaryAxisAlignItems: "CENTER", counterAxisAlignItems: "CENTER", children: [a, badge, b, c] });
  expect(row.map(item => [item.x, item.y])).toEqual([[8, 12], [128, 84], [113, 6], [97, 49]]);
});

it("includes every wrapped row in a content-sized frame before placing the next sibling", () => {
  const frame: FigmaNode = { ...contentFrame("HORIZONTAL"), layoutWrap: "WRAP", counterAxisSpacing: 7,
    layoutSizingHorizontal: "FIXED", size: { x: 226, y: 3 }, children: cards() };
  const row = boxes({ layoutMode: "VERTICAL", itemSpacing: 5, children: [frame, { ...labels[0], id: "tail" }] });
  expect(row.map(item => item.y)).toEqual([9, 9, 52, 93]);
});

it.each([false, true])("measures a wrapping frame at the width assigned by its column (nested %s)", nested => {
  const grid: FigmaNode = { ...contentFrame("HORIZONTAL"), paddingLeft: 0, paddingRight: 0,
    layoutWrap: "WRAP", counterAxisSpacing: 7, layoutSizingHorizontal: "FILL", children: cards() };
  const child: FigmaNode = nested ? { ...grid, id: "stack", layoutMode: "VERTICAL", layoutWrap: "NO_WRAP",
    paddingTop: 0, paddingBottom: 0, children: [grid] } : grid;
  const measure = (width: number) => boxes({ layoutMode: "VERTICAL", itemSpacing: 5,
    absoluteBoundingBox: { x: 0, y: 0, width, height: 360 },
    children: [child, { ...labels[0], id: "tail" }] }).at(-1)?.y;
  expect(measure(236)).toBe(93);
  expect(measure(300)).toBe(57);
});

it.each([1, 2])("reserves fixed siblings and gaps before measuring %i growing columns", count => {
  const grid: FigmaNode = { ...contentFrame("HORIZONTAL"), layoutWrap: "WRAP", counterAxisSpacing: 7,
    layoutSizingHorizontal: "FILL", children: cards() };
  const side: FigmaNode = { ...cards()[0], id: "side", size: { x: 40, y: 30 } };
  const row: FigmaNode = { ...contentFrame("HORIZONTAL"), id: "row", layoutSizingHorizontal: "FILL",
    children: [side, ...Array.from({ length: count }, (_, i) => ({ ...grid, id: "col" + i }))] };
  const tail = (width: number) => boxes({ layoutMode: "VERTICAL", itemSpacing: 6,
    absoluteBoundingBox: { x: 0, y: 0, width: 20 + 10 + 40 + count * (5 + width), height: 160 },
    children: [row, { ...labels[0], id: "tail" }] }).at(-1)?.y;
  // The first two cards fit at exactly 216px plus the grid's padding.
  expect(tail(226)).toBe(6 + 10 + 10 + 72 + 6);
  expect(tail(225.75)).toBe(6 + 10 + 10 + 67 + 6);
  expect(tail(269)).toBe(6 + 10 + 10 + 36 + 6);
});

it("wraps text inside a shared row at its assigned width before placing the next label", () => {
  const fill: FigmaNode = { ...labels[0], characters: "가나다라마바사아자", size: { x: 5, y: 3 },
    layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" };
  const row: FigmaNode = { ...contentFrame("HORIZONTAL"), layoutSizingHorizontal: "FILL",
    children: [fill, { ...fill, id: "right", characters: "끝" }] };
  const items = boxes({ layoutMode: "VERTICAL", children: [row, labels[1]] });
  expect(items.map(b => [b.width, b.height, b.y])).toEqual([[100.5, 44, 9], [100.5, 24, 9], [216, 24, 60]]);
});

it("respects an explicit fill width on a single-label AUTO frame", () => {
  const text: FigmaNode = { ...labels[0], characters: "가나다라마바사아자차",
    layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" };
  const frame: FigmaNode = { ...contentFrame("VERTICAL"), primaryAxisSizingMode: "AUTO",
    layoutSizingHorizontal: "FILL", children: [text] };
  const items = boxes({ layoutMode: "VERTICAL", children: [frame, labels[1]] });
  expect(items.map(b => [b.width, b.height, b.y])).toEqual([[206, 24, 9], [216, 24, 40]]);
});

it("does not expand a small content-sized frame before aligning its child", () => {
  const tiny: FigmaNode = { ...labels[0], size: { x: 12, y: 12 },
    layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" };
  const frame: FigmaNode = { ...contentFrame("HORIZONTAL"), primaryAxisAlignItems: "MAX",
    counterAxisAlignItems: "MAX", children: [tiny] };
  expect(boxes({ layoutMode: "VERTICAL", children: [frame] })).toEqual([{ x: 12, y: 9, width: 12, height: 12 }]);
});

it.each(["HORIZONTAL", "VERTICAL"] as const)("keeps a floating label outside %s spacing", layoutMode => {
  const fixed: FigmaNode = { ...labels[0], size: { x: 40, y: 32 },
    layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" };
  const tail: FigmaNode = { ...labels[1], layoutSizingHorizontal: "FILL", layoutSizingVertical: "FILL" };
  const [a, b] = boxes({ layoutMode, itemSpacing: 8, children: [fixed, tail] });
  expect(boxes({ layoutMode, itemSpacing: 8, children: [fixed, badge, tail] }))
    .toEqual([a, { x: 128, y: 84, width: 50, height: 30 }, b]);
});

it("excludes floating children from a nested content height and the single-text fallback", () => {
  const hug = contentFrame("VERTICAL");
  const auto: FigmaNode = { ...hug, primaryAxisSizingMode: "AUTO", layoutSizingVertical: undefined,
    layoutSizingHorizontal: "FIXED", size: { x: 216, y: 3 }, children: [labels[0]] };
  for (const child of [hug, auto]) {
    const column = (frame: FigmaNode) => boxes({ layoutMode: "VERTICAL", children: [frame, labels[1]] });
    expect(column({ ...child, children: [badge, ...child.children!] }).at(-1)).toEqual(column(child).at(-1));
  }
});

it("measures children even when the only frame is floating", () => {
  const overlay: FigmaNode = { ...badge, type: "FRAME", characters: undefined, layoutMode: "HORIZONTAL",
    children: [labels[1]] };
  expect(boxes({ layoutMode: "VERTICAL", children: [overlay] })).toEqual([{ x: 128, y: 84, width: 50, height: 30 }]);
});

it.each([
  ["HORIZONTAL", 105, 42],
  ["VERTICAL", 70, 67],
] as const)("measures the visible content of a %s frame before aligning it in a column", (mode, width, height) => {
  const column = boxes({ layoutMode: "VERTICAL", counterAxisAlignItems: "MAX", itemSpacing: 5,
    children: [contentFrame(mode), labels[2]] });
  expect(column.map(b => b.y)).toEqual([9, mode === "HORIZONTAL" ? 9 : 34, 6 + height + 5]);
  expect(column[0].x).toBe(8 + 216 - width + 4);
});

it.each([
  ["HORIZONTAL", 105, 42],
  ["VERTICAL", 70, 67],
] as const)("reserves a %s frame's content width before assigning fill space", (mode, width, height) => {
  const row = boxes({ layoutMode: "HORIZONTAL", counterAxisAlignItems: "MAX", itemSpacing: 5,
    children: [contentFrame(mode), { ...labels[2], layoutSizingHorizontal: "FILL" }] });
  expect(row[2]).toEqual({ x: 8 + width + 5, width: 216 - width - 5, height: 192, y: 6 });
  expect(row[0].y).toBe(6 + 192 - height + 3);
});

it("measures nested content from the wrapped text outwards", () => {
  const narrow: FigmaNode = { ...labels[0], characters: "가나다라마바사아자", size: { x: 56, y: 1 },
    layoutSizingHorizontal: "FIXED", layoutSizingVertical: "HUG" };
  const inner = { ...contentFrame("VERTICAL"), children: [narrow] };
  const outer = { ...contentFrame("VERTICAL"), id: "outer", children: [inner] };
  const column = boxes({ layoutMode: "VERTICAL", counterAxisAlignItems: "CENTER", children: [outer, labels[2]] });
  expect(column[0]).toEqual({ x: 86, y: 12, width: 56, height: 64 });
  expect(column[1].y).toBe(90);
});

it("divides vertical fill space independently above and below a fixed sibling", () => {
  const fixed = { ...labels[1], absoluteBoundingBox: { x: -42, y: 125, width: 216, height: 24 } };
  const column = boxes({ layoutMode: "VERTICAL", itemSpacing: 4, children: [
    centeredFrame("One", { layoutSizingVertical: "FILL" }),
    { ...labels[0], id: "hidden", visible: false },
    centeredFrame("Two", { layoutGrow: 1 }), fixed,
    centeredFrame("Three", { layoutSizingVertical: "FILL" }),
  ] });
  expect(column.map(b => [b.y, b.height])).toEqual([[6, 48], [58, 48], [110, 24], [138, 60]]);
});

it("reserves natural text and explicit frame heights before dividing the rest", () => {
  const column = boxes({ layoutMode: "VERTICAL", itemSpacing: 3, children: [
    labels[0], centeredFrame("Fixed", { size: { x: 216, y: 42 }, layoutSizingVertical: "FIXED" }),
    centeredFrame("One", { layoutSizingVertical: "FILL" }), centeredFrame("Two", { layoutSizingVertical: "FILL" }),
  ] });
  expect(column.map(b => [b.y, b.height])).toEqual([[6, 24], [33, 42], [78, 58.5], [139.5, 58.5]]);
});

it.each([0, 8, 6.5])("fills each gap around a fixed sibling independently with %s px spacing", itemSpacing => {
  const fixed = { ...labels[1], absoluteBoundingBox: { x: 10, y: 21, width: 40, height: 192 } };
  const row = boxes({ layoutMode: "HORIZONTAL", primaryAxisAlignItems: "CENTER", itemSpacing,
    children: [labels[0], fixed, labels[2]] });
  expect(row.map(b => [b.x, b.width])).toEqual([
    [8, 52 - itemSpacing], [60, 40], [100 + itemSpacing, 124 - itemSpacing],
  ]);
});

it.each([
  ["MIN", [8, 58, 128]],
  ["CENTER", [36, 86, 156]],
  ["MAX", [64, 114, 184]],
  ["SPACE_BETWEEN", [8, 86, 184]],
] as const)("uses declared widths for %s alignment when horizontal coordinates are missing", (primaryAxisAlignItems, starts) => {
  const children: FigmaNode[] = labels.map((label, i) => ({
    ...label, layoutSizingHorizontal: "FIXED", size: { x: [40, 60, 40][i], y: 192 },
  }));
  const row = boxes({ layoutMode: "HORIZONTAL", primaryAxisAlignItems, children, itemSpacing: 10 });
  expect(row.map(b => b.x)).toEqual(starts);
  expect(row.map(b => b.width)).toEqual([40, 60, 40]);
});

it("reserves fixed widths in each interval and disregards stale widths of growing frames", () => {
  const fixed = { ...labels[1], absoluteBoundingBox: { x: 78, y: 21, width: 28, height: 192 } };
  const fill = (id: string) => centeredFrame(id, { layoutSizingHorizontal: "FILL", size: { x: 12, y: 192 } });
  const row = boxes({ layoutMode: "HORIZONTAL", itemSpacing: 4, children: [
    centeredFrame("First", { layoutSizingHorizontal: "FIXED", size: { x: 40, y: 192 } }),
    fill("Second"), fixed, fill("Third"),
  ] });
  expect(row.map(b => [b.x, b.width])).toEqual([[8, 40], [52, 72], [128, 28], [160, 64]]);
});

it.each([
  ["MIN", 8, 6], ["CENTER", 76, 78], ["MAX", 144, 150],
] as const)("aligns fixed cross-axis sizes at %s without moving anchored children", (counterAxisAlignItems, x, y) => {
  const child: FigmaNode = { ...labels[0], size: { x: 80, y: 48 },
    layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" };
  const anchor = { ...child, id: "anchor", characters: "K",
    absoluteBoundingBox: { x: 42, y: 86, width: 86, height: 50 } };
  for (const layoutMode of ["VERTICAL", "HORIZONTAL"]) {
    const [inferred, fixed] = boxes({ layoutMode, counterAxisAlignItems, children: [child, anchor] });
    expect(inferred).toEqual({ x: layoutMode === "VERTICAL" ? x : 8, y: layoutMode === "HORIZONTAL" ? y : 6,
      width: 80, height: 48 });
    expect(fixed).toEqual({ x: 92, y: 71, width: 86, height: 50 });
  }
});

it("measures vertical text wrapping at the fixed width before positioning the next label", () => {
  const narrow: FigmaNode = { ...labels[0], characters: "가나다라마바사아자", size: { x: 56, y: 1 },
    layoutSizingHorizontal: "FIXED", layoutSizingVertical: "HUG" };
  const column = boxes({ layoutMode: "VERTICAL", itemSpacing: 5, children: [narrow, labels[1]] });
  expect(column.map(b => [b.width, b.height, b.y])).toEqual([[56, 64, 6], [216, 24, 75]]);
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

it.each(["신청등록".normalize("NFD"), "시\u11AB처\u11BC드\u11BC로\u11A8"])(
  "measures four Korean syllables at an exact edge without changing %s", characters => {
    const text: FigmaNode = { ...labels[0], characters, layoutSizingHorizontal: "FIXED",
      layoutSizingVertical: "HUG", size: { x: 56, y: 1 } };
    const frame: FigmaNode = { type: "FRAME", name: "Stack", id: "sheet", layoutMode: "VERTICAL",
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 55 }, itemSpacing: 4, children: [text, labels[1]] };
    const elements = new FigmaCanvasParser({ scalePolicy: "1:1" }).parse(frame).pages[0].elements;
    expect(elements.map(e => [e.bounds.y, e.bounds.height])).toEqual([[0, 24], [28, 24]]);
    expect(elements[0].textRuns!.map(r => r.text).join("")).toBe(characters);
  },
);

it("estimates an AUTO frame's width by syllables and leaves standalone jamo alone", () => {
  const width = (characters: string) => {
    const frame: FigmaNode = { id: "box", name: "Box", type: "FRAME", layoutMode: "VERTICAL",
      primaryAxisSizingMode: "AUTO", children: [{ ...labels[0], characters, layoutSizingHorizontal: "FILL" }] };
    return boxes({ layoutMode: "VERTICAL", children: [frame] })[0].width;
  };
  expect(width("신청등록결과확인".normalize("NFD"))).toBe(102);
  for (const text of ["ㄱㅏㄴㄷㅏㄹㅏㅁ", "\u1113\u119E\u11EB".repeat(3), "\u11A8".repeat(8)]) {
    expect(width(text)).toBe(Math.round(text.length * 14 * .8 + 12));
  }
});

it.each([
  ["VERTICAL", "신청등록결과확인", undefined, undefined, 44],
  ["HORIZONTAL", "검토\n등록\n완료", undefined, undefined, 64],
  ["VERTICAL", "확인요청서류제출", 42, undefined, 64],
  ["VERTICAL", "제목", undefined, 35, 35],
] as const)("reserves the full height of an AUTO frame around %s text %s", (layoutMode, characters, width, height, expected) => {
  const label: FigmaNode = { ...labels[0], characters, size: { x: width ?? 1, y: height ?? 1 },
    layoutSizingHorizontal: width ? "FIXED" : "FILL", layoutSizingVertical: height ? "FIXED" : "HUG" };
  const frame: FigmaNode = { id: "box", name: "Box", type: "FRAME", layoutMode, primaryAxisSizingMode: "AUTO",
    paddingTop: 3, paddingBottom: 7, paddingLeft: 4, paddingRight: 6, children: [label] };
  const [text, next] = boxes({ layoutMode: "VERTICAL", itemSpacing: 6, children: [frame, labels[1]] });
  expect(text.height).toBe(expected);
  expect(next.y).toBe(text.y + text.height + 7 + 6);
});

it.each([
  ["résumé".normalize("NFD"), "résumé", 47],
  ["사전신청👩‍💼접수", "사전신청가접수", 98],
  ["사전신청🇰🇷접수", "사전신청가접수", 98],
] as const)("measures %s once in fixed and auto-sized frames", (characters, reference, width) => {
  const layout = (text: string, auto: boolean) => {
    const label: FigmaNode = { ...labels[0], characters: text, size: { x: width, y: 1 },
      layoutSizingHorizontal: auto ? "FILL" : "FIXED", layoutSizingVertical: "HUG" };
    const frame: FigmaNode = { id: "frame", name: "Label", type: "FRAME", layoutMode: "VERTICAL",
      primaryAxisSizingMode: "AUTO", children: [label] };
    return boxes({ layoutMode: "VERTICAL", children: [auto ? frame : label, labels[1]] });
  };
  for (const auto of [false, true]) expect(layout(characters, auto)).toEqual(layout(reference, auto));
  expect(layout(characters, false)[0].height).toBe(24);
});
