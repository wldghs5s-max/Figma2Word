import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { FigmaCanvasParser } from "../src/canvas/parser/figmaCanvasParser.js";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { DocxCanvasRenderer } from "../src/canvas/renderer/docxCanvasRenderer.js";
import { HwpxCanvasRenderer } from "../src/canvas/renderer/hwpxCanvasRenderer.js";
import { CanvasDocument } from "../src/canvas/types.js";
import * as fs from "fs";
import * as path from "path";

describe("Phase 46 Final Fixes: Table Cell z-index Isolation & Gradient Fill Support", () => {
  it("isolates table cell z-index to table logical layer z and prevents overlay collisions", async () => {
    const doc: CanvasDocument = {
      version: "1.0",
      title: "Table z-index Isolation Test",
      pageSize: { widthPt: 595, heightPt: 842 },
      pages: [
        {
          pageNumber: 1,
          bounds: { x: 0, y: 0, width: 595, height: 842 },
          elements: [
            {
              id: "tbl_1",
              name: "DataTable",
              type: "table",
              bounds: { x: 50, y: 100, width: 400, height: 120 },
              zIndex: 10,
              style: {
                fillColor: "#FFFFFF",
                strokeColor: "#D0D5DD",
                strokeWidth: 1,
              },
              tableData: {
                rowCount: 2,
                colCount: 3,
                colWidthsPt: [120, 140, 140],
                rowHeightsPt: [60, 60],
                cells: [
                  [
                    { row: 0, col: 0, widthPt: 120, heightPt: 60, textRuns: [{ text: "H1" }] },
                    { row: 0, col: 1, widthPt: 140, heightPt: 60, textRuns: [{ text: "H2" }] },
                    { row: 0, col: 2, widthPt: 140, heightPt: 60, textRuns: [{ text: "H3" }] },
                  ],
                  [
                    { row: 1, col: 0, widthPt: 120, heightPt: 60, textRuns: [{ text: "D1" }] },
                    { row: 1, col: 1, widthPt: 140, heightPt: 60, textRuns: [{ text: "D2" }] },
                    { row: 1, col: 2, widthPt: 140, heightPt: 60, textRuns: [{ text: "D3" }] },
                  ],
                ],
              },
            },
            {
              id: "overlay_card_1",
              name: "PopupOverlay",
              type: "card",
              bounds: { x: 100, y: 120, width: 250, height: 150 },
              zIndex: 11,
              style: {
                fillColor: "#FFFFFF",
                strokeColor: "#2563EB",
                strokeWidth: 2,
              },
              textRuns: [{ text: "Popup Content" }],
            },
            {
              id: "overlay_btn_1",
              name: "CloseButton",
              type: "card",
              bounds: { x: 300, y: 130, width: 40, height: 25 },
              zIndex: 12,
              style: {
                fillColor: "#EF4444",
              },
              textRuns: [{ text: "X" }],
            },
          ],
        },
      ],
    };

    const renderer = new DocxCanvasRenderer();
    const docxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(docxBuf);
    const xml = await zip.file("word/document.xml")!.async("string");

    // Geometric intersection verification:
    // Table: [50, 100, 400, 120] -> X: 50~450, Y: 100~220
    // Popup: [100, 120, 250, 150] -> X: 100~350, Y: 120~270
    // Intersection: X: 100~350, Y: 120~220 (Area: 250 x 100 = 25,000 pt^2)
    const tableBounds = doc.pages[0].elements[0].bounds;
    const popupBounds = doc.pages[0].elements[1].bounds;
    const intersectsX = Math.max(tableBounds.x, popupBounds.x) < Math.min(tableBounds.x + tableBounds.width, popupBounds.x + popupBounds.width);
    const intersectsY = Math.max(tableBounds.y, popupBounds.y) < Math.min(tableBounds.y + tableBounds.height, popupBounds.y + popupBounds.height);
    expect(intersectsX && intersectsY).toBe(true);

    // Tag-level exact parsing: extract each VML shape opening tag individually
    // This ensures alt and z-index are evaluated on the exact same XML element tag.
    const shapeTags = xml.match(/<v:(?:shape|rect|roundrect|oval|line|polyline)[^>]+>/g) || [];
    expect(shapeTags.length).toBeGreaterThanOrEqual(8); // 6 table cells + 2 overlay shapes

    const tagZMap = new Map<string, number>();
    for (const tag of shapeTags) {
      const altMatch = tag.match(/alt="([^"]+)"/);
      const zMatch = tag.match(/z-index:(-?\d+)/);
      if (altMatch && zMatch) {
        tagZMap.set(altMatch[1], parseInt(zMatch[1], 10));
      }
    }

    // Exact tag-level z-index assertions
    expect(tagZMap.get("overlay_card_1")).toBe(11);
    expect(tagZMap.get("overlay_btn_1")).toBe(12);

    // Negative assertions: swapping z-indices or elevating cells fails
    expect(tagZMap.get("overlay_card_1")).not.toBe(12);
    expect(tagZMap.get("overlay_btn_1")).not.toBe(11);

    // Negative verification helper: asserting order fails if z-indices are swapped
    const validateZOrdering = (map: Map<string, number>) => {
      const cardZ = map.get("overlay_card_1")!;
      const btnZ = map.get("overlay_btn_1")!;
      if (cardZ >= btnZ) {
        throw new Error(`Inverted overlay z-index: card(${cardZ}) >= btn(${btnZ})`);
      }
      for (let r = 0; r < 2; r++) {
        for (let c = 0; c < 3; c++) {
          const cellZ = map.get(`tbl_1_c_${r}_${c}`)!;
          if (cellZ >= cardZ) {
            throw new Error(`Table cell collision: cell(${cellZ}) >= card(${cardZ})`);
          }
        }
      }
      return true;
    };

    expect(validateZOrdering(tagZMap)).toBe(true);

    // Mutated map (swapped overlay z-indices) must fail
    const swappedMap = new Map(tagZMap);
    swappedMap.set("overlay_card_1", 12);
    swappedMap.set("overlay_btn_1", 11);
    expect(() => validateZOrdering(swappedMap)).toThrow(/Inverted overlay z-index/);

    // Mutated map (elevated table cell) must fail
    const elevatedCellMap = new Map(tagZMap);
    elevatedCellMap.set("tbl_1_c_0_0", 11);
    expect(() => validateZOrdering(elevatedCellMap)).toThrow(/Table cell collision/);

    // Verify all 6 table cells stay strictly at z-index 10
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 3; c++) {
        expect(tagZMap.get(`tbl_1_c_${r}_${c}`)).toBe(10);
      }
    }
  });

  it("extracts and preserves GRADIENT_LINEAR in Canvas IR", () => {
    const rawFigmaTree = {
      id: "root_frame",
      name: "PageFrame",
      type: "FRAME",
      absoluteBoundingBox: { x: 0, y: 0, width: 800, height: 600 },
      children: [
        {
          id: "gradient_box_1",
          name: "HeroBanner",
          type: "RECTANGLE",
          absoluteBoundingBox: { x: 50, y: 50, width: 600, height: 200 },
          fills: [
            {
              type: "GRADIENT_LINEAR",
              visible: true,
              gradientHandlePositions: [
                { x: 0, y: 0.5 },
                { x: 1, y: 0.5 },
                { x: 0, y: 1 },
              ],
              gradientStops: [
                { color: { r: 0.05, g: 0.65, b: 0.91, a: 1 }, position: 0 },
                { color: { r: 0.08, g: 0.72, b: 0.65, a: 1 }, position: 0.55 },
                { color: { r: 0.96, g: 0.98, b: 1, a: 1 }, position: 1 },
              ],
            },
          ],
        },
      ],
    };

    const parser = new FigmaCanvasParser({ scalePolicy: "1:1" });
    const doc = parser.parse(rawFigmaTree as any);

    expect(doc.pages[0].elements.length).toBe(1);
    const elem = doc.pages[0].elements[0];
    expect(elem.style.gradient).toBeDefined();
    expect(elem.style.gradient!.type).toBe("linear");
    expect(elem.style.gradient!.angle).toBe(270);
    expect(elem.style.gradient!.stops.length).toBe(3);
    expect(elem.style.gradient!.stops[0].color).toBe("#0DA6E8");
    expect(elem.style.gradient!.stops[1].color).toBe("#14B8A6");
    expect(elem.style.gradient!.stops[2].color).toBe("#F5FAFF");

    // Fallback solid fill is populated
    expect(elem.style.fillColor).toBe("#0DA6E8");
    expect(elem.style.fillOpacity).toBe(1);
  });

  it("renders gradient fills in DOCX VML with <v:fill type='gradient'>", async () => {
    const doc: CanvasDocument = {
      version: "1.0",
      title: "Gradient DOCX Test",
      pageSize: { widthPt: 600, heightPt: 300 },
      pages: [
        {
          pageNumber: 1,
          bounds: { x: 0, y: 0, width: 600, height: 300 },
          elements: [
            {
              id: "grad_rect",
              name: "GradRect",
              type: "card",
              bounds: { x: 50, y: 50, width: 500, height: 150 },
              zIndex: 1,
              style: {
                gradient: {
                  type: "linear",
                  angle: 270,
                  stops: [
                    { color: "#0EA5E9", opacity: 1, position: 0 },
                    { color: "#14B8A6", opacity: 1, position: 0.55 },
                    { color: "#F4FAFF", opacity: 1, position: 1 },
                  ],
                },
                fillColor: "#0EA5E9",
                fillOpacity: 1,
                cornerRadius: 12,
              },
            },
          ],
        },
      ],
    };

    const renderer = new DocxCanvasRenderer();
    const docxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(docxBuf);
    const xml = await zip.file("word/document.xml")!.async("string");

    expect(xml).toContain('<v:fill type="gradient" angle="270" color="#0EA5E9" color2="#F4FAFF"');
    expect(xml).toContain('colors="0% #0EA5E9; 55% #14B8A6; 100% #F4FAFF"');
    expect(xml).toContain('filled="t"');
  });

  it("preserves two-color linear brushes in direct and DOCX-derived HWPX, with solid fallback for translucent stops", async () => {
    const doc: CanvasDocument = {
      version: "1.0",
      title: "Gradient HWPX Fallback Test",
      pageSize: { widthPt: 600, heightPt: 300 },
      pages: [
        {
          pageNumber: 1,
          bounds: { x: 0, y: 0, width: 600, height: 300 },
          elements: [
            {
              id: "grad_rect",
              name: "GradRect",
              type: "card",
              bounds: { x: 50, y: 50, width: 500, height: 150 },
              zIndex: 1,
              style: {
                gradient: {
                  type: "linear",
                  angle: 270,
                  stops: [
                    { color: "#0EA5E9", opacity: 1, position: 0 },
                    { color: "#F4FAFF", opacity: 1, position: 1 },
                  ],
                },
                fillColor: "#0EA5E9",
              },
            },
          ],
        },
      ],
    };

    const renderer = new HwpxCanvasRenderer();
    const hwpxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(hwpxBuf);
    const sectionXml = await zip.file("Contents/section0.xml")!.async("string");

    const brush = sectionXml.match(/<hc:gradation\b[^>]*>[\s\S]*?<\/hc:gradation>/)?.[0];
    expect(brush).toContain('type="LINEAR" angle="90" centerX="0" centerY="50"');
    expect(brush).toContain('<hc:color value="#0EA5E9"/><hc:color value="#F4FAFF"/>');
    const result = await new CanvasPipeline().convertDocxToHwpx(await new DocxCanvasRenderer().renderToBuffer(doc));
    const viaDocx = await JSZip.loadAsync(result.hwpxBuffer!);
    expect(await viaDocx.file("Contents/section0.xml")!.async("string")).toContain(brush!);

    doc.pages[0].elements[0].style.gradient!.stops.splice(1, 0, { color: "#008855", position: 0.5, opacity: 0.4 });
    const fallback = await JSZip.loadAsync(await renderer.renderToBuffer(doc));
    const fallbackXml = await fallback.file("Contents/section0.xml")!.async("string");
    expect(fallbackXml).toContain('<hc:fillBrush><hc:winBrush faceColor="#0EA5E9"');
    expect(fallbackXml).not.toContain("<hc:gradation");
  });

  it("verifies live Home frame node 1154:7735 preserves gradient in Canvas IR and renders in DOCX", async () => {
    const framePath = path.resolve("debug/phase46_3/frames/frame_1154_7666.json");
    if (!fs.existsSync(framePath)) return;

    const raw = JSON.parse(fs.readFileSync(framePath, "utf8"));
    const parser = new FigmaCanvasParser({ scalePolicy: "fit-a4" });
    const doc = parser.parse(raw);

    const bannerElem = doc.pages[0].elements.find(
      (e) => e.sourceNodeId === "1154:7735" || e.id === "1154:7735"
    );
    expect(bannerElem).toBeDefined();
    expect(bannerElem!.style.gradient).toBeDefined();
    expect(bannerElem!.style.gradient!.stops.length).toBe(3);

    const renderer = new DocxCanvasRenderer();
    const docxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(docxBuf);
    const xml = await zip.file("word/document.xml")!.async("string");

    expect(xml).toContain('<v:fill type="gradient" angle="270" color="#0EA5E9" color2="#F4FBFF"');
  });

  it("verifies live Contract Management frame 1154:4490 has zero collisions between table cells and subsequent pagination", async () => {
    const framePath = path.resolve("debug/phase46_3/frames/frame_1154_4490.json");
    if (!fs.existsSync(framePath)) return;

    const raw = JSON.parse(fs.readFileSync(framePath, "utf8"));
    const parser = new FigmaCanvasParser({ scalePolicy: "fit-a4" });
    const doc = parser.parse(raw);

    const renderer = new DocxCanvasRenderer();
    const docxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(docxBuf);
    const xml = await zip.file("word/document.xml")!.async("string");

    // Extract table cells and following elements
    const tableCells = [...xml.matchAll(/alt="1154:4530_c_\d+_\d+"[^>]*style="[^"]*z-index:(\d+)/g)];
    expect(tableCells.length).toBeGreaterThan(0);
    const tableCellZ = parseInt(tableCells[0][1], 10);

    // All table cells have the exact table z-index
    for (const cell of tableCells) {
      expect(parseInt(cell[1], 10)).toBe(tableCellZ);
    }

    // Following elements (pagination buttons) must have z-index > tableCellZ
    const paginationMatches = [...xml.matchAll(/alt="1154:469\d[^"]*"[^>]*style="[^"]*z-index:(\d+)/g)];
    expect(paginationMatches.length).toBeGreaterThan(0);
    for (const pm of paginationMatches) {
      expect(parseInt(pm[1], 10)).toBeGreaterThan(tableCellZ);
    }

    // Comprehensive shared z-index metric: distinct z-indices shared between table cells and external elements
    const shapeTags = xml.match(/<v:(?:shape|rect|roundrect|oval|line|polyline)[^>]+>/g) || [];
    const tableCellZs = new Set<number>();
    const externalZs = new Set<number>();

    for (const tag of shapeTags) {
      const altMatch = tag.match(/alt="([^"]+)"/);
      const zMatch = tag.match(/z-index:(-?\d+)/);
      if (!zMatch) continue;
      const z = parseInt(zMatch[1], 10);
      const alt = altMatch ? altMatch[1] : "";
      if (alt.includes("_c_")) {
        tableCellZs.add(z);
      } else {
        externalZs.add(z);
      }
    }

    const sharedZs = [...tableCellZs].filter((z) => externalZs.has(z));
    // Baseline was 27 collisions; patched is strictly 0
    expect(sharedZs.length).toBe(0);
  });

  it("verifies live Customer Detail frame 1154:3082 has zero shared z-indices between table cells and external elements", async () => {
    const framePath = path.resolve("debug/phase46_3/frames/frame_1154_3082.json");
    if (!fs.existsSync(framePath)) return;

    const raw = JSON.parse(fs.readFileSync(framePath, "utf8"));
    const parser = new FigmaCanvasParser({ scalePolicy: "fit-a4" });
    const doc = parser.parse(raw);

    const renderer = new DocxCanvasRenderer();
    const docxBuf = await renderer.renderToBuffer(doc);
    const zip = await JSZip.loadAsync(docxBuf);
    const xml = await zip.file("word/document.xml")!.async("string");

    const shapeTags = xml.match(/<v:(?:shape|rect|roundrect|oval|line|polyline)[^>]+>/g) || [];
    const tableCellZs = new Set<number>();
    const externalZs = new Set<number>();

    for (const tag of shapeTags) {
      const altMatch = tag.match(/alt="([^"]+)"/);
      const zMatch = tag.match(/z-index:(-?\d+)/);
      if (!zMatch) continue;
      const z = parseInt(zMatch[1], 10);
      const alt = altMatch ? altMatch[1] : "";
      if (alt.includes("_c_")) {
        tableCellZs.add(z);
      } else {
        externalZs.add(z);
      }
    }

    const sharedZs = [...tableCellZs].filter((z) => externalZs.has(z));
    // Baseline was 16 collisions; patched is strictly 0
    expect(sharedZs.length).toBe(0);
  });
});
