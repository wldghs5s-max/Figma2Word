import { expect, it } from "vitest";
import { FigmaCanvasParser } from "../src/canvas/parser/figmaCanvasParser.js";
import type { FigmaNode } from "../src/parser/types.js";

const red = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO4JMLFdUkEAAdVAeHWj0ZhAAAAAElFTkSuQmCC";
const blue = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgSDlxgiEFAAfXAlmhWIyUAAAAAElFTkSuQmCC";
const box = { x: 0, y: 0, width: 240, height: 120 };
function picture(imageRef = "asset", url?: string) {
  return {
    document: { id: "photo", name: "Local", type: "RECTANGLE", absoluteBoundingBox: box,
      fills: [{ type: "IMAGE", imageRef }] },
    imageMap: url ? { [imageRef]: url } : undefined,
  };
}

it("uses each input's own images when local references collide or disappear", () => {
  const parser = new FigmaCanvasParser();
  const first = parser.parse(picture("asset", red));
  for (const input of [picture("asset", blue), picture()]) {
    const fresh = new FigmaCanvasParser().parse(input);
    expect(fresh.resources).not.toEqual(first.resources);
    expect(parser.parse(input).resources).toEqual(fresh.resources);
  }
  expect(first.resources).toEqual(new FigmaCanvasParser().parse(picture("asset", red)).resources);
});

it("discards the image map from an unsuccessful parse", () => {
  const parser = new FigmaCanvasParser();
  expect(() => parser.parse({ nodes: {}, imageMap: { asset: red } })).toThrow();
  expect(parser.parse(picture()).resources).toEqual(new FigmaCanvasParser().parse(picture()).resources);
});

it("keeps the constructor override on every parse", () => {
  const parser = new FigmaCanvasParser({ imageMap: { asset: red } });
  const expected = new FigmaCanvasParser().parse(picture("asset", red));
  for (const input of [picture("asset", blue), picture()]) {
    expect(parser.parse(input).resources).toEqual(expected.resources);
  }
});

it.each(["constructor", "toString", "__proto__"])("looks up only own image references for %s", ref => {
  for (const color of [undefined, blue]) {
    const expected = new FigmaCanvasParser().parse(picture("asset", color));
    expect(new FigmaCanvasParser().parse(picture(ref, color)).resources).toEqual(expected.resources);
  }
});

it.each(["HORIZONTAL", "VERTICAL"])("recomputes %s bounds without writing into shared input nodes", layoutMode => {
  const label = Object.freeze({ id: "text", type: "TEXT", name: "Title", characters: "Title" });
  const frame: FigmaNode = { id: "frame", type: "FRAME", name: "Frame", layoutMode,
    absoluteBoundingBox: box, children: [{ id: "group", type: "GROUP", name: "Group", children: [label] }] };
  const parser = new FigmaCanvasParser({ scalePolicy: "css-96dpi" });
  for (const width of [240, 360]) {
    const doc = parser.parse({ ...frame, absoluteBoundingBox: { ...box, width } });
    expect(doc.pages[0].elements.find(e => e.id === "text")?.bounds.width).toBe(width * .75);
    expect(frame.children![0]).not.toHaveProperty("absoluteBoundingBox");
  }
});
