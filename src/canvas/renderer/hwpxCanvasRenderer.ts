import JSZip from "jszip";
import { writeXmlPart } from "./xmlPart.js";
import { wordAutoWidths } from "./wordAutoGrid.js";
import { lineEndpoints } from "../geometry/lineGeometry.js";
import { strokePathBounds } from "../geometry/strokePathBounds.js";
import { imageDimensions, imageFormat } from "../utils/imageMetadata.js";
import { wordShapeParagraphs, wordContentWidth } from "../utils/wordParagraph.js";
import { expandHangulRatios, hangulFont, resolveEastAsiaFont, scriptFontRuns } from "../utils/scriptFonts.js";
import {
  CanvasDocument,
  CanvasPage,
  CanvasElement,
  CanvasTextRun,
  CanvasResource,
  CanvasShadow,
  CanvasTableData,
  CanvasTableCell,
  CanvasCellLineBox,
  CanvasCellBorders,
  CanvasParagraphIndent,
  ptToMm,
  CanvasBounds,
  CanvasGradient,
  canvasRotationDegrees,
  ptToHwpu,
} from "../types.js";
import { SvgPath } from "../geometry/svgPathParser.js";
import { multiStopTexture } from "./gradientTexture.js";
import { CalibriFallback } from "./calibriFallback.js";
import { renderPageRuns, textFontSize } from "./inlineParagraphs.js";

type BinaryItem = { binId: string; ext: string; mimeType: string };
type GradientBrush = (gradient: CanvasGradient, alpha: number) => string | undefined;

function tabFormat(run: CanvasTextRun) {
  const index = run.tabStopPt !== undefined ? run.wordTabStopsPt?.indexOf(run.tabStopPt) : undefined;
  return run.wordPositionTab ?? (index !== undefined && index >= 0 ? run.wordTabFormats?.[index] : undefined);
}

// Viewer 13 recalculates explicit tabs from paragraph stops even if the
// inline hp:tab has a measured width. Stops use half-HWPUNITs like indents.
function tabItems(tabs: CanvasTextRun[], indent?: CanvasParagraphIndent) {
  const stops = new Map<number, string>();
  const inset = (indent?.leftPt ?? 0) + Math.max(0, -(indent?.firstLinePt ?? 0));
  for (const run of tabs) {
    if (run.tabStopPt === undefined || run.tabStopPt <= 0) continue;
    const format = tabFormat(run);
    const pos = ptToHwpu(run.tabStopPt + inset) * 2;
    const type = { left: "LEFT", right: "RIGHT", center: "CENTER", decimal: "DECIMAL" }[format?.alignment ?? "left"];
    const leader = format?.leader ? { underscore: "SOLID", heavy: "SOLID", hyphen: "DASH", dot: "DOT", middleDot: "DOT" }[format.leader] : "NONE";
    stops.set(pos, `<hh:tabItem pos="${pos}" type="${type}" leader="${leader}"/>`);
  }
  return [...stops].sort(([a], [b]) => a - b).map(([, xml]) => xml).join("");
}

function inlineTabXml(run: CanvasTextRun, widthPt: number) {
  // hp:tab stores the gap to the following text, not the ruler coordinate.
  const format = tabFormat(run);
  const type = { left: 1, right: 2, center: 3, decimal: 4 }[format?.alignment ?? "left"];
  // Word's heavy underline and raised dots have no exact match here.
  // Use solid and dotted fills while keeping the original values for DOCX.
  const leader = format?.leader ? { underscore: 1, heavy: 1, hyphen: 2, dot: 3, middleDot: 3 }[format.leader] : 0;
  return `<hp:tab width="${ptToHwpu(widthPt)}" leader="${leader}" type="${type}"/>`;
}

/** A blank paragraph has just one mark, so its percentage line height is
 * known without guessing the metrics or wraps of any text. */
function cellLineHeight(cell: CanvasTableCell, index: number) {
  const layout = cell.paragraphLayouts?.[index];
  if (layout?.autoLines) return layout.autoLines.heightPt;
  if (!layout || cell.paragraphs?.[index]?.length !== 0) return layout?.lineHeightPt;
  const size = layout.fontSizePt ?? 10;
  if (layout.lineHeightRule === "auto" && layout.lineHeightPct) return size * layout.lineHeightPct / 100;
  if (layout.lineHeightRule === "atLeast" && layout.lineHeightPt) return Math.max(size * 1.2, layout.lineHeightPt);
  return layout.lineHeightPt;
}

/** Hancom advances from the previous baseline. Word positions each baseline
 * inside its own line. A single line can absorb a negative gap, but changing
 * a wrapped paragraph's line height would move all its internal lines.
 * Keep the exact heights on either side of an empty mark as well. */
function cellSpacing(cell: CanvasTableCell, offsets: (number | undefined)[], index: number) {
  const layouts = cell.paragraphLayouts;
  const layout = layouts?.[index];
  const offset = offsets[index];
  const before = layout?.spaceBeforePt ?? 0;
  const height = layout?.lineHeightPt;
  const previous = offsets[index - 1];
  const carry = previous === undefined ? undefined : layouts?.[index - 1]?.autoLines?.metrics?.nextBeforePt;
  // A measured picture group ends at the line box boundary even if the
  // next paragraph has no font metrics. Retain the fallback for clipped rows.
  if (offset === undefined) return { before: layout?.autoLines?.metrics ? before : before + (carry ?? 0), height };
  const boundary = before + offset + (carry ?? -(previous ?? offset));
  const next = offsets[index + 1];
  const gap = next === undefined ? 0 : (layouts?.[index + 1]?.spaceBeforePt ?? 0) + next - offset;
  const keepHeight = (i: number) => layouts?.[i]?.wrappedLines || layouts?.[i]?.autoLines ||
    cell.paragraphs?.[i]?.length === 0 || cell.paragraphs?.[i + 1]?.length === 0;
  return {
    before: keepHeight(index - 1) ? boundary : Math.max(0, boundary),
    height: !height || keepHeight(index) ? height : height + Math.min(0, gap),
  };
}

/** Hancom aligns the bottom of the last glyph or picture. Word aligns the
 * entire line, including the descent below the picture baseline. */
function cellTrailingSpace(cell: CanvasTableCell, heightPt: number, offsets: (number | undefined)[]): number {
  if (cell.verticalAlign !== "center" && cell.verticalAlign !== "bottom") return 0;
  const layouts = cell.paragraphLayouts;
  const last = layouts?.at(-1);
  if (!layouts || !last) return 0;
  const offset = last.autoLines && !last.autoLines.metrics ? 0 : offsets.at(-1);
  if (offset === undefined) return 0;
  const lastHeight = cellLineHeight(cell, layouts.length - 1);
  if (!lastHeight) return 0;
  const runs = cell.paragraphs?.at(-1) ?? cell.textRuns;
  const finalBox = last.wrappedLines?.boxes?.at(-1);
  const tallest = finalBox?.heightPt ?? runs.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? r.fontSizePt ?? 10),
    runs.length ? 0 : last.fontSizePt ?? 10);
  // Word retains the extra percentage spacing below the last line. Hancom
  // applies it only between lines. Reserve it once, even after hard breaks.
  const descent = last.autoLines ? last.autoLines.metrics?.lastTrailingPt ?? (lastHeight - 1.2 * tallest)
    : !finalBox && runs.some(r => r.inlinePicture) ? lastHeight * 0.2 : lastHeight - offset - tallest;
  // Don't enlarge a tight row or estimate the height of unmeasured lines.
  let room = heightPt - (cell.innerPaddingPt?.top ?? 0) - (cell.innerPaddingPt?.bottom ?? 0);
  for (const [index, layout] of layouts.entries()) {
    const height = cellLineHeight(cell, index);
    if (!height || (offsets[index] === undefined && !layout.autoLines)) return 0;
    const lines = layout.wrappedLines?.count ?? layout.autoLines?.count ?? 1;
    room -= layout.spaceBeforePt + (layout.autoLines?.metrics?.totalHeightPt ?? height * lines) + layout.spaceAfterPt;
  }
  // Allow the same one-twip tolerance as the first-line fit test.
  if (last.autoLines?.metrics && room >= -0.05) return Math.max(0, descent);
  return Math.max(0, Math.min(descent, room + lastHeight - offset - tallest));
}

// Subtracting the line offset can leave an exact half unit just below
// the boundary (e.g. 0.125pt + 1.4pt). Round the completed margin once.
function cellMarginUnits(pt: number): number {
  return Math.round(pt * 100 + 1e-8);
}

/** The local geometry stays unrotated. Hancom sizes the display box after applying the matrix. */
function shapeRotation({ w, h, rotation = 0 }: { w: number; h: number; rotation?: number }) {
  const angle = ((rotation % 360) + 360) % 360;
  const radians = angle * Math.PI / 180;
  const cos = Number(Math.cos(radians).toFixed(10));
  const sin = Number(Math.sin(radians).toFixed(10));
  const cx = w / 2, cy = h / 2;
  const dx = Math.round(cx - cx * cos + cy * sin);
  const dy = Math.round(cy - cx * sin - cy * cos);
  return {
    width: Math.round(w * Math.abs(cos) + h * Math.abs(sin)),
    height: Math.round(h * Math.abs(cos) + w * Math.abs(sin)),
    xml: `<hp:rotationInfo angle="${Math.round(angle) % 360}" centerX="${Math.round(cx)}" centerY="${Math.round(cy)}" rotateimage="1"/>
  <hp:renderingInfo>
    <hc:transMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>
    <hc:scaMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>
    <hc:rotMatrix e1="${cos}" e2="${-sin}" e3="${dx}" e4="${sin}" e5="${cos}" e6="${dy}"/>
  </hp:renderingInfo>`,
  };
}

export interface HwpxCanvasRendererOptions {
  creator?: string;
}

function escapeXml(str: string): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

function cleanHex(color?: string, fallback: string = "000000"): string {
  if (!color) return fallback;
  return color.replace("#", "").trim().toUpperCase();
}

function linearBrushXml(gradient: CanvasGradient | undefined, alpha: number): string | undefined {
  if (gradient?.type !== "linear" || gradient.stops.length !== 2) return;
  const [start, end] = gradient.stops;
  if (start.position !== 0 || end.position !== 1 || (start.opacity ?? 1) !== 1 || (end.opacity ?? 1) !== 1) return;
  if (![start, end].every(stop => /^#?[0-9a-f]{6}$/i.test(stop.color))) return;
  const vmlAngle = gradient.angle ?? 270;
  const screenAngle = (270 - vmlAngle) * Math.PI / 180;
  const angle = ((Math.round(360 - vmlAngle) % 180) + 180) % 180;
  // Hancom mirrors the ramp about its center. Start it at the edge facing away from the direction of travel.
  const startEdge = (direction: number) => Math.abs(direction) < 1e-8 ? 50 : direction > 0 ? 0 : 100;
  const centerX = startEdge(Math.cos(screenAngle));
  const centerY = startEdge(Math.sin(screenAngle));
  return `<hc:fillBrush><hc:gradation type="LINEAR" angle="${angle}" centerX="${centerX}" centerY="${centerY}" step="50" colorNum="2" stepCenter="50" alpha="${alpha}"><hc:color value="#${cleanHex(start.color)}"/><hc:color value="#${cleanHex(end.color)}"/></hc:gradation></hc:fillBrush>`;
}

interface CharacterStyles {
  id(run: CanvasTextRun, offsetPct?: number): number;
  calibri: CalibriFallback;
}

// Character offsets move glyphs but not the picture itself. Use the tallest
// picture-bearing line as the reference, even when the first line is plain.
function referenceHeight(boxes: CanvasCellLineBox[]) {
  const withPicture = boxes.filter(box => box.hasPicture);
  return (withPicture.length ? withPicture : boxes).reduce((h, box) => Math.max(h, box.heightPt), 0);
}

/** Fixed spacing advances the top of each Hancom line. Keep the same Word
 * baseline when the tallest item changes, without adding a hard break. */
function* lineSpans(runs: CanvasTextRun[], mixed: boolean, boxes?: CanvasCellLineBox[]): Generator<{ run: CanvasTextRun; offset: number }> {
  const base = mixed ? 20 : 0;
  // Measured single automatic lines in Viewer lift the glyphs by about
  // 15% of the image height. Compact spacing already lowers them relative
  // to the image. Convert the remaining shift to each font's own units.
  const auto = mixed && runs.find(r => r.lineHeightRule === "auto");
  // A manual line has its own baseline. A picture on the preceding
  // line must not lower the glyphs of a text-only line.
  if (auto && !boxes && runs.some(r => /[\r\n]/.test(r.text))) {
    let line: CanvasTextRun[] = [];
    for (const run of runs) {
      for (const [i, text] of run.text.split(/\r\n?|\n/).entries()) {
        if (i) {
          yield* lineSpans(line, line.some(r => r.inlinePicture));
          line = [];
          yield { run: { ...run, inlinePicture: undefined, text: "\n" }, offset: 0 };
        }
        if (text || (!i && run.inlinePicture)) line.push({ ...run, text, inlinePicture: i ? undefined : run.inlinePicture });
      }
    }
    yield* lineSpans(line, line.some(r => r.inlinePicture));
    return;
  }
  const picturePt = auto ? runs.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0) : 0;
  const compact = auto ? Math.max(0, 120 - (auto.lineHeightPct ?? 120)) : 0;
  const reference = boxes && referenceHeight(boxes);
  let position = 0, line = 0;
  for (const run of scriptFontRuns(runs)) {
    if (!boxes?.length || !reference || run.inlinePicture || !run.text) {
      const shift = Math.round(15 * picturePt / (run.fontSizePt || 10) - compact);
      const offset = auto ? Math.max(0, Math.min(100, shift)) : base;
      yield { run, offset: run.inlinePicture ? 0 : offset };
      position += run.text.length + (run.inlinePicture ? 1 : 0);
      continue;
    }
    const start = position, end = start + run.text.length;
    const size = run.fontSizePt || 10;
    while (position < end) {
      while (boxes[line + 1]?.start <= position) line++;
      const height = boxes[line].heightPt;
      while (boxes[line + 1]?.heightPt === height && boxes[line + 1].start < end) line++;
      const next = Math.min(end, boxes[line + 1]?.start ?? end);
      const shift = (reference - height) * (mixed ? 1 : 0.8);
      const offset = Math.max(-100, Math.min(100, base + Math.round(shift * 100 / size)));
      const text = run.text.slice(position - start, next - start);
      yield { run: { ...run, text, listTabWidthPt: next === end ? run.listTabWidthPt : undefined }, offset };
      position = next;
    }
  }
}

/** Hancom steps every fixed line from the first one. Reserve the same
 * descent for the whole paragraph, even when its first picture wraps
 * onto a later line. A uniform font size keeps plain lines in place. */
function wrappedPictureLeading(
  runs: CanvasTextRun[], leading: number | undefined,
  spacing: Pick<CanvasTextRun, "lineHeightRule" | "lineHeightPt"> | undefined
) {
  const height = spacing?.lineHeightPt;
  if (leading === undefined || !height || spacing.lineHeightRule !== "exact") return;
  let size = 0, picture = false;
  for (const run of runs) {
    if (run.inlinePicture) {
      if (run.inlinePicture.heightPt > height) return;
      picture = true;
    } else if (run.text.trim()) {
      const em = run.fontSizePt ?? 10;
      if (size && em !== size) return;
      size = em;
    }
  }
  if (picture && size && size <= height * 0.8) return Math.min(leading, height * 0.8 - size);
}

interface CharPrKey {
  offsetPct: number;
  useKerning: boolean;
  fontId: number;
  eastAsiaId: number;
  highAnsiId: number;
  fontSizePt: number;
  colorHex: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  letterSpacingPct: number;
  textRatio: number;
  hangulRatio: number;
}


interface CharPrEntry {
  id: number;
  key: CharPrKey;
}

/** A break or paragraph mark may supply the style of an empty line.
 * Only the final runs tell us which styles were actually needed. Preserve
 * Normal (0) and registration order when closing gaps in the ID table. */
function compactCharacterStyles(section: string, entries: CharPrEntry[]) {
  if (entries.length < 2) return { section, entries };
  const ref = /(<hp:run\b[^>]*?\scharPrIDRef=")(\d+)"/g;
  const used = new Set([0]);
  for (const match of section.matchAll(ref)) used.add(Number(match[2]));
  if (used.size === entries.length) return { section, entries };

  const ids: number[] = [];
  const retained = entries.filter(entry => used.has(entry.id)).map((entry, id) => {
    ids[entry.id] = id;
    return { id, key: entry.key };
  });
  const xml = section.replace(ref, (_, prefix, value) => prefix + ids[Number(value)] + '"');
  return { section: xml, entries: retained };
}

export interface BorderFillEntry {
  id: number;
  faceColor: string;
  alpha: number;
  leftBorder: { type: string; width: string; color: string };
  rightBorder: { type: string; width: string; color: string };
  topBorder: { type: string; width: string; color: string };
  bottomBorder: { type: string; width: string; color: string };
}

interface BorderFillParams {
  backgroundColor?: string;
  fillOpacity?: number;
  borderColor?: string;
  borderWidthPt?: number;
  borderStyle?: "NONE" | "SOLID" | "DASH";
  borders?: CanvasCellBorders;
}

const borderWidthsMm = [0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 1, 1.5, 2, 3, 4, 5];
function tableEdge(edge: CanvasCellBorders["top"]) {
  const mm = ptToMm(edge.widthPt);
  const width = borderWidthsMm.reduce((a, b) => Math.abs(mm - b) < Math.abs(mm - a) ? b : a);
  const type = ["NONE", "DASH", "DOT", "DOUBLE_SLIM", "SOLID"].includes(edge.style) ? edge.style : "SOLID";
  return { type: mm > 0 ? type : "NONE", color: "#" + cleanHex(edge.color),
    width: (Number.isInteger(width) ? width.toFixed(1) : String(width)) + " mm" };
}

type ParagraphId = (
  align?: CanvasTableCell["align"], lineHeightPt?: number, lineHeightRule?: CanvasTextRun["lineHeightRule"],
  lineHeightPct?: number, fontSizePt?: number, beforePt?: number, afterPt?: number,
  indent?: CanvasParagraphIndent, continuation?: boolean, auto?: { gapPt?: number; breakBeforePicture?: boolean; breakHangulWords?: boolean },
  tabs?: CanvasTextRun[]
) => number;

interface ParaPrEntry {
  tabs?: string;
  breakHangulWords?: boolean;
  left?: number;
  right?: number;
  intent?: number;
  before?: number;
  after?: number;
  id: number;
  horizontal: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFY";
  spacingType: "PERCENT" | "FIXED" | "BETWEEN_LINES";
  spacingValue: number;
  spacingUnit: "PERCENT" | "HWPUNIT";
}

/**
 * Build polygon points in HWPU for an ellipse clipped by a rectangle boundary,
 * preserving original curvature and center.
 */
export function buildClippedEllipseHwpxPoints(
  origBounds: CanvasBounds,
  clipBounds: CanvasBounds
): { x: number; y: number }[] {
  const minX = Math.max(origBounds.x, clipBounds.x);
  const minY = Math.max(origBounds.y, clipBounds.y);
  const maxX = Math.min(origBounds.x + origBounds.width, clipBounds.x + clipBounds.width);
  const maxY = Math.min(origBounds.y + origBounds.height, clipBounds.y + clipBounds.height);

  const cx = origBounds.x + origBounds.width / 2;
  const cy = origBounds.y + origBounds.height / 2;
  const rx = origBounds.width / 2;
  const ry = origBounds.height / 2;

  const angles: number[] = [];
  const N = 72;
  for (let i = 0; i < N; i++) {
    angles.push((i * 2 * Math.PI) / N);
  }

  function checkX(boundaryX: number) {
    if (rx <= 0) return;
    const dx = (boundaryX - cx) / rx;
    if (Math.abs(dx) <= 1) {
      const dy = Math.sqrt(Math.max(0, 1 - dx * dx));
      for (const sign of [-1, 1]) {
        const y = cy + sign * ry * dy;
        if (y >= minY - 1e-4 && y <= maxY + 1e-4) {
          let a = Math.atan2((y - cy) / (ry || 1), dx);
          if (a < 0) a += 2 * Math.PI;
          angles.push(a);
        }
      }
    }
  }

  function checkY(boundaryY: number) {
    if (ry <= 0) return;
    const dy = (boundaryY - cy) / ry;
    if (Math.abs(dy) <= 1) {
      const dx = Math.sqrt(Math.max(0, 1 - dy * dy));
      for (const sign of [-1, 1]) {
        const x = cx + sign * rx * dx;
        if (x >= minX - 1e-4 && x <= maxX + 1e-4) {
          let a = Math.atan2(dy, (x - cx) / (rx || 1));
          if (a < 0) a += 2 * Math.PI;
          angles.push(a);
        }
      }
    }
  }

  checkX(minX);
  checkX(maxX);
  checkY(minY);
  checkY(maxY);

  angles.sort((a, b) => a - b);

  const points: { x: number; y: number }[] = [];
  for (const theta of angles) {
    const rawX = cx + rx * Math.cos(theta);
    const rawY = cy + ry * Math.sin(theta);
    const clampedX = Math.min(maxX, Math.max(minX, rawX));
    const clampedY = Math.min(maxY, Math.max(minY, rawY));

    const hx = ptToHwpu(clampedX - minX);
    const hy = ptToHwpu(clampedY - minY);

    if (
      points.length === 0 ||
      points[points.length - 1].x !== hx ||
      points[points.length - 1].y !== hy
    ) {
      points.push({ x: hx, y: hy });
    }
  }

  if (
    points.length > 1 &&
    points[0].x === points[points.length - 1].x &&
    points[0].y === points[points.length - 1].y
  ) {
    points.pop();
  }

  // Remove collinear intermediate points along box edges
  const simplified: { x: number; y: number }[] = [];
  const maxHx = ptToHwpu(maxX - minX);
  const maxHy = ptToHwpu(maxY - minY);
  for (let i = 0; i < points.length; i++) {
    if (simplified.length >= 2) {
      const prev2 = simplified[simplified.length - 2];
      const prev1 = simplified[simplified.length - 1];
      const curr = points[i];
      const onEdgeX =
        (prev2.x === 0 && prev1.x === 0 && curr.x === 0) ||
        (prev2.x === maxHx && prev1.x === maxHx && curr.x === maxHx);
      const onEdgeY =
        (prev2.y === 0 && prev1.y === 0 && curr.y === 0) ||
        (prev2.y === maxHy && prev1.y === maxHy && curr.y === maxHy);
      if (onEdgeX || onEdgeY) {
        simplified[simplified.length - 1] = curr;
        continue;
      }
    }
    simplified.push(points[i]);
  }

  return simplified;
}

/**
 * Sutherland-Hodgman Polygon Clipping against local rectangle [0, 0, w, h] in HWPU
 */
export function clipHwpxPolygon(
  points: { x: number; y: number }[],
  w: number,
  h: number
): { x: number; y: number }[] {
  let output = points;

  function clipEdge(
    pts: { x: number; y: number }[],
    isInside: (p: { x: number; y: number }) => boolean,
    intersect: (p1: { x: number; y: number }, p2: { x: number; y: number }) => { x: number; y: number }
  ): { x: number; y: number }[] {
    if (pts.length === 0) return [];
    const result: { x: number; y: number }[] = [];
    let s = pts[pts.length - 1];

    for (const p of pts) {
      if (isInside(p)) {
        if (isInside(s)) {
          result.push(p);
        } else {
          result.push(intersect(s, p));
          result.push(p);
        }
      } else if (isInside(s)) {
        result.push(intersect(s, p));
      }
      s = p;
    }
    return result;
  }

  // Clip against x >= 0 (Left)
  output = clipEdge(output, (p) => p.x >= 0, (p1, p2) => ({
    x: 0,
    y: Math.round(p1.y + ((0 - p1.x) * (p2.y - p1.y)) / (p2.x - p1.x || 1e-9)),
  }));

  // Clip against x <= w (Right)
  output = clipEdge(output, (p) => p.x <= w, (p1, p2) => ({
    x: w,
    y: Math.round(p1.y + ((w - p1.x) * (p2.y - p1.y)) / (p2.x - p1.x || 1e-9)),
  }));

  // Clip against y >= 0 (Top)
  output = clipEdge(output, (p) => p.y >= 0, (p1, p2) => ({
    x: Math.round(p1.x + ((0 - p1.y) * (p2.x - p1.x)) / (p2.y - p1.y || 1e-9)),
    y: 0,
  }));

  // Clip against y <= h (Bottom)
  output = clipEdge(output, (p) => p.y <= h, (p1, p2) => ({
    x: Math.round(p1.x + ((h - p1.y) * (p2.x - p1.x)) / (p2.y - p1.y || 1e-9)),
    y: h,
  }));

  return output.map((p) => ({
    x: Math.max(0, Math.min(w, p.x)),
    y: Math.max(0, Math.min(h, p.y)),
  }));
}

/**
 * Cohen-Sutherland line clipping against local rectangle [0, 0, w, h] in HWPU
 */
export function clipHwpxLineSegment(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  w: number,
  h: number
): [{ x: number; y: number }, { x: number; y: number }] | null {
  const INSIDE = 0;
  const LEFT = 1;
  const RIGHT = 2;
  const BOTTOM = 4;
  const TOP = 8;

  function computeCode(x: number, y: number): number {
    let code = INSIDE;
    if (x < 0) code |= LEFT;
    else if (x > w) code |= RIGHT;
    if (y < 0) code |= TOP;
    else if (y > h) code |= BOTTOM;
    return code;
  }

  let x0 = p0.x;
  let y0 = p0.y;
  let x1 = p1.x;
  let y1 = p1.y;
  let code0 = computeCode(x0, y0);
  let code1 = computeCode(x1, y1);

  while (true) {
    if ((code0 | code1) === 0) {
      return [{ x: Math.round(x0), y: Math.round(y0) }, { x: Math.round(x1), y: Math.round(y1) }];
    } else if ((code0 & code1) !== 0) {
      return null;
    } else {
      const outcode = code0 !== 0 ? code0 : code1;
      let x = 0;
      let y = 0;

      if ((outcode & TOP) !== 0) {
        x = x0 + ((x1 - x0) * (0 - y0)) / (y1 - y0 || 1e-9);
        y = 0;
      } else if ((outcode & BOTTOM) !== 0) {
        x = x0 + ((x1 - x0) * (h - y0)) / (y1 - y0 || 1e-9);
        y = h;
      } else if ((outcode & RIGHT) !== 0) {
        y = y0 + ((y1 - y0) * (w - x0)) / (x1 - x0 || 1e-9);
        x = w;
      } else if ((outcode & LEFT) !== 0) {
        y = y0 + ((y1 - y0) * (0 - x0)) / (x1 - x0 || 1e-9);
        x = 0;
      }

      if (outcode === code0) {
        x0 = x;
        y0 = y;
        code0 = computeCode(x0, y0);
      } else {
        x1 = x;
        y1 = y;
        code1 = computeCode(x1, y1);
      }
    }
  }
}

export class HwpxCanvasRenderer {
  private creator: string;

  constructor(options?: HwpxCanvasRendererOptions) {
    this.creator = options?.creator || "Figma2Word Canvas Engine";
  }

  public async buildZip(doc: CanvasDocument): Promise<JSZip> {
    const zip = new JSZip();

    // 1. mimetype (MUST be first entry, STORED uncompressed, 19 bytes)
    zip.file("mimetype", "application/hwp+zip", {
      compression: "STORE",
    });

    // 2. version.xml & settings.xml
    writeXmlPart(zip, "version.xml", this.buildVersionXml());
    writeXmlPart(zip, "settings.xml", this.buildSettingsXml());

    // 3. META-INF/container.xml
    writeXmlPart(zip, "META-INF/container.xml", this.buildContainerXml());

    // 4. BinData/
    const imageBinMap = new Map<string, { binId: string; ext: string; mimeType: string }>();
    let binCounter = 1;

    for (const [resId, res] of Object.entries(doc.resources || {})) {
      const binId = `BIN${binCounter.toString().padStart(4, "0")}`;
      const { ext, mimeType } = imageFormat(res.data, res.mimeType, res.name);
      const binFileName = `${binId}.${ext}`;
      imageBinMap.set(resId, { binId, ext, mimeType });
      zip.file(`BinData/${binFileName}`, res.data);
      binCounter++;
    }

    const textures = new Map<string, BinaryItem>();
    const gradientBrush: GradientBrush = (gradient, alpha) => {
      const native = linearBrushXml(gradient, alpha);
      if (native || gradient.type !== "linear" || gradient.stops.length < 3) return native;
      // Hancom Viewer can display a two-colour brush, but renders a three-colour native brush black.
      const key = JSON.stringify(gradient);
      let item = textures.get(key);
      if (!item) {
        const png = multiStopTexture(gradient);
        if (!png) return;
        item = { binId: "BIN" + String(binCounter++).padStart(4, "0"), ext: "png", mimeType: "image/png" };
        textures.set(key, item);
        zip.file("BinData/" + item.binId + ".png", png);
      }
      return `<hc:fillBrush><hc:imgBrush mode="TOTAL"><hc:img binaryItemIDRef="${item.binId}" bright="0" contrast="0" effect="REAL_PIC" alpha="${alpha}"/></hc:imgBrush></hc:fillBrush>`;
    };

    // 6. Dynamic Font Registry (7 OWPML languages)
    const fontRegistry = new Map<string, number>();
    fontRegistry.set("맑은 고딕", 0); // Default fallback at index 0

    // Dynamic style registries
    const charPrRegistry = new Map<string, number>(); // serializedKey -> id
    const charPrList: CharPrEntry[] = [];

    const registerFont = (name: string) => {
      const face = hangulFont(name)?.face ?? name;
      const id = fontRegistry.get(face) ?? fontRegistry.size;
      fontRegistry.set(face, id);
      return id;
    };
    const getCharPrId = (run: CanvasTextRun, offsetPct = 0): number => {
      // Normal and empty anchors refer to character style zero. Keep
      // picture-specific and line-specific formatting on separate styles.
      if (!charPrList.length && run.inlinePicture) {
        getCharPrId({ text: "" });
      } else if (!charPrList.length && (run.textScalePct ?? run.hwpxHangulRatioPct ?? 100) !== 100) {
        getCharPrId({ ...run, textScalePct: undefined, hwpxHangulRatioPct: undefined }, offsetPct);
      }
      const font = run.fontFamily?.trim() || "맑은 고딕";
      const fontId = registerFont(font);
      const eastAsiaId = registerFont(run.eastAsiaFontFamily?.trim() || font);
      const highAnsiId = registerFont(run.highAnsiFontFamily?.trim() || font);
      const fontSizePt = ptToHwpu(run.fontSizePt || 10) / 100;
      const letterSpacingPct =
        run.letterSpacingPt !== undefined && fontSizePt > 0
          ? Math.max(-50, Math.min(50, Math.round((run.letterSpacingPt / fontSizePt) * 100)))
          : 0;
      const textRatio = Math.min(200, Math.max(50, run.textScalePct ?? 100));
      const key: CharPrKey = {
        offsetPct,
        useKerning: run.kerningMinPt === undefined || (run.kerningMinPt > 0 && fontSizePt >= run.kerningMinPt),
        fontId, eastAsiaId, highAnsiId,
        fontSizePt,
        colorHex: cleanHex(run.color, "000000"),
        bold: (run.fontWeight || 400) >= 600,
        italic: !!run.italic,
        underline: !!run.underline,
        strike: !!run.strike,
        letterSpacingPct,
        textRatio,
        hangulRatio: run.textScalePct === undefined ? run.hwpxHangulRatioPct ?? 100 : textRatio,
      };
      const serialized = `${fontId}_${eastAsiaId}_${highAnsiId}_${key.fontSizePt}_${key.colorHex}_${key.bold}_${key.italic}_${key.underline}_${key.strike}_${key.letterSpacingPct}_${key.offsetPct}_${key.useKerning}_${key.textRatio}_${key.hangulRatio}`;
      if (charPrRegistry.has(serialized)) {
        return charPrRegistry.get(serialized)!;
      }
      const newId = charPrList.length;
      charPrRegistry.set(serialized, newId);
      charPrList.push({ id: newId, key });
      return newId;
    };

    const paraPrList: ParaPrEntry[] = [
      { id: 0, horizontal: "LEFT", spacingType: "PERCENT", spacingValue: 160, spacingUnit: "PERCENT" },
      { id: 1, horizontal: "CENTER", spacingType: "PERCENT", spacingValue: 160, spacingUnit: "PERCENT" },
      { id: 2, horizontal: "RIGHT", spacingType: "PERCENT", spacingValue: 160, spacingUnit: "PERCENT" },
      { id: 3, horizontal: "JUSTIFY", spacingType: "PERCENT", spacingValue: 160, spacingUnit: "PERCENT" },
    ];
    const paraPrRegistry = new Map<string, number>([
      ["LEFT_PERCENT_160", 0],
      ["CENTER_PERCENT_160", 1],
      ["RIGHT_PERCENT_160", 2],
      ["JUSTIFY_PERCENT_160", 3],
    ]);

    const getParaPrId: ParagraphId = (
      align, lineHeightPt, lineHeightRule, lineHeightPct, fontSizePt = 10, beforePt = 0, afterPt = 0, indent, continuation, auto, tabRuns
    ) => {
      const gapPt = auto?.gapPt;
      // In Hancom Viewer 13, KEEP_WORD for non-Latin text allows a Korean
      // word to split between syllables, including before an inline picture.
      const breakHangulWords = auto?.breakHangulWords || auto?.breakBeforePicture;
      const horizontal = align === "center" ? "CENTER" : align === "right" ? "RIGHT" : align === "justify" ? "JUSTIFY" : "LEFT";
      // Viewer 13 reads paragraph space, fixed height and line gaps in half-HWPUNITs.
      // Use even values to avoid baseline jumps with fractional point sizes.
      // A signed paragraph margin adjusts only the boundary after a soft wrap.
      const before = ptToHwpu(beforePt) * 2;
      const after = Math.max(0, ptToHwpu(afterPt) * 2);
      let spacingType: ParaPrEntry["spacingType"] = "PERCENT";
      let spacingValue = 160;
      if (lineHeightRule === "auto" && gapPt && gapPt > 0) {
        spacingType = "BETWEEN_LINES";
        spacingValue = ptToHwpu(gapPt) * 2;
      } else if (lineHeightRule === "auto") {
        if (lineHeightPct && lineHeightPct > 0) spacingValue = Math.max(1, Math.round(lineHeightPct));
      } else if (lineHeightPt && lineHeightPt > 0) {
        if (lineHeightRule === "atLeast") {
          spacingValue = Math.max(120, Math.round(lineHeightPt / Math.max(1, fontSizePt) * 100));
        } else {
          spacingType = "FIXED";
          spacingValue = Math.max(200, ptToHwpu(lineHeightPt) * 2);
        }
      }
      // HWPX paragraph distances use half-HWPUNITs. Only the first hard line carries the signed indent.
      const firstLine = indent?.firstLinePt ?? 0;
      const left = ptToHwpu((indent?.leftPt ?? 0) + (continuation ? Math.max(0, -firstLine) : 0)) * 2;
      const right = ptToHwpu(indent?.rightPt ?? 0) * 2;
      const intent = continuation ? 0 : ptToHwpu(firstLine) * 2;
      const key = `${horizontal}_${spacingType}_${spacingValue}` + (before || after ? `_${before}_${after}` : "") +
        (left || right || intent ? `_ind_${left}_${right}_${intent}` : "") + (breakHangulWords ? "_hangul" : "");
      const tabs = tabRuns?.length ? tabItems(tabRuns, indent) : "";
      const prior = paraPrRegistry.get(key + tabs);
      if (prior !== undefined) return prior;
      const id = paraPrList.length;
      paraPrRegistry.set(key + tabs, id);
      paraPrList.push({ id, horizontal, spacingType, spacingValue, before, after, left, right, intent, breakHangulWords, tabs,
        spacingUnit: spacingType === "PERCENT" ? "PERCENT" : "HWPUNIT" });
      return id;
    };

    // Dynamic borderFill registry
    const borderFillList: BorderFillEntry[] = [
      {
        id: 1,
        faceColor: "none",
        alpha: 0,
        leftBorder: { type: "NONE", width: "0.1 mm", color: "#000000" },
        rightBorder: { type: "NONE", width: "0.1 mm", color: "#000000" },
        topBorder: { type: "NONE", width: "0.1 mm", color: "#000000" },
        bottomBorder: { type: "NONE", width: "0.1 mm", color: "#000000" },
      },
    ];
    const borderFillRegistry = new Map<string, number>();
    borderFillRegistry.set("none_0_NONE_0.1 mm_#000000", 1);

    const mapBorderWidth = (pt?: number): string => {
      if (pt === undefined || pt <= 0) return "0.1 mm";
      if (pt <= 0.5) return "0.12 mm";
      if (pt <= 1.0) return "0.2 mm";
      if (pt <= 1.5) return "0.3 mm";
      if (pt <= 2.0) return "0.5 mm";
      if (pt <= 3.0) return "0.7 mm";
      return "1.0 mm";
    };

    const getBorderFillId = (params: BorderFillParams): number => {
      const hasFill = !!params.backgroundColor;
      const faceColor = hasFill ? `#${cleanHex(params.backgroundColor)}` : "none";
      const alpha = hasFill ? Math.max(0, Math.min(255, Math.round((1 - (params.fillOpacity ?? 1)) * 255))) : 0;

      const defaultBorderColor = params.borderColor ? `#${cleanHex(params.borderColor)}` : "#000000";
      const defaultType =
        params.borderColor && (params.borderWidthPt === undefined || params.borderWidthPt > 0)
          ? params.borderStyle || "SOLID"
          : "NONE";
      const defaultWidth = mapBorderWidth(params.borderWidthPt);

      const borderSide = {
        type: defaultType,
        width: defaultWidth,
        color: defaultBorderColor,
      };

      const edges = params.borders;
      const sides = {
        leftBorder: edges ? tableEdge(edges.left) : borderSide,
        rightBorder: edges ? tableEdge(edges.right) : borderSide,
        topBorder: edges ? tableEdge(edges.top) : borderSide,
        bottomBorder: edges ? tableEdge(edges.bottom) : borderSide,
      };
      const key = edges ? JSON.stringify([faceColor, alpha, sides]) :
        `${faceColor}_${alpha}_${borderSide.type}_${borderSide.width}_${borderSide.color}`;
      if (borderFillRegistry.has(key)) {
        return borderFillRegistry.get(key)!;
      }
      const newId = borderFillList.length + 1;
      borderFillRegistry.set(key, newId);
      borderFillList.push({
        id: newId,
        faceColor,
        alpha,
        ...sides,
      });
      return newId;
    };

    // 7. Contents/section0.xml (builds shapes & populates charPrRegistry / paraPrRegistry / borderFillRegistry)
    const characters = { id: getCharPrId, calibri: new CalibriFallback() };
    const section0Xml = this.buildSection0Xml(doc, imageBinMap, gradientBrush, characters, getParaPrId, getBorderFillId);
    const compact = compactCharacterStyles(section0Xml, charPrList);
    writeXmlPart(zip, "Contents/section0.xml", compact.section);

    // 8. Contents/header.xml (outputs registered fontfaces, charPr, paraPr & borderFill styles)
    writeXmlPart(zip, "Contents/header.xml", this.buildHeaderXml(compact.entries, fontRegistry, paraPrList, borderFillList, characters.calibri.enabled));
    const binaries = [...imageBinMap.values(), ...textures.values()];
    writeXmlPart(zip, "META-INF/manifest.xml", this.buildManifestXml(binaries));
    writeXmlPart(zip, "Contents/content.hpf", this.buildContentHpf(doc, binaries));

    return zip;
  }

  public async renderToUint8Array(doc: CanvasDocument): Promise<Uint8Array> {
    const zip = await this.buildZip(doc);
    return await zip.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
  }

  public async renderToBlob(doc: CanvasDocument): Promise<Blob> {
    const uint8 = await this.renderToUint8Array(doc);
    return new Blob([uint8 as any], {
      type: "application/hwp+zip",
    });
  }

  public async renderToBuffer(doc: CanvasDocument): Promise<Buffer> {
    const uint8 = await this.renderToUint8Array(doc);
    return Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  }

  private buildVersionXml(): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="1" micro="0" buildNumber="1" os="1" xmlVersion="1.2" application="Hancom Office Hangul" appVersion="10, 0, 0, 7888 WIN32LEWindows_8"/>`.trim();
  }

  private buildSettingsXml(): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<ha:HWPApplicationSetting xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app">
  <ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/>
</ha:HWPApplicationSetting>`.trim();
  }

  private buildContainerXml(): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles>
    <rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>
  </rootfiles>
</container>`.trim();
  }

  private buildManifestXml(
    binaries: BinaryItem[]
  ): string {
    let items = `  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/hwp+zip"/>
  <manifest:file-entry manifest:full-path="Contents/content.hpf" manifest:media-type="application/hwpml-package+xml"/>
  <manifest:file-entry manifest:full-path="Contents/header.xml" manifest:media-type="application/xml"/>
  <manifest:file-entry manifest:full-path="Contents/section0.xml" manifest:media-type="application/xml"/>
  <manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="application/xml"/>`;

    for (const { binId, ext, mimeType } of binaries) {
      items += `\n  <manifest:file-entry manifest:full-path="BinData/${binId}.${ext}" manifest:media-type="${mimeType}"/>`;
    }

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
${items}
</manifest:manifest>`.trim();
  }

  private buildContentHpf(
    doc: CanvasDocument,
    binaries: BinaryItem[]
  ): string {
    let binItems = "";
    for (const { binId, ext, mimeType } of binaries) {
      binItems += `\n    <opf:item id="${binId}" href="BinData/${binId}.${ext}" media-type="${mimeType}" isEmbeded="1"/>`;
    }

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" version="1.2" unique-identifier="bookid">
  <opf:metadata>
    <opf:title>${escapeXml(doc.title)}</opf:title>
    <opf:language>ko</opf:language>
  </opf:metadata>
  <opf:manifest>
    <opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>
    <opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>${binItems}
  </opf:manifest>
  <opf:spine>
    <opf:itemref idref="header"/>
    <opf:itemref idref="section0"/>
  </opf:spine>
</opf:package>`.trim();
  }

  private buildHeaderXml(
    charPrList: CharPrEntry[],
    fontRegistry: Map<string, number>,
    paraPrList: ParaPrEntry[],
    borderFillList: BorderFillEntry[],
    substituteCalibri: boolean,
    secCnt: number = 1
  ): string {
    const borderFillEntries = borderFillList
      .map(
        (b) => `      <hh:borderFill id="${b.id}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/>
        <hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="${b.leftBorder.type}" width="${b.leftBorder.width}" color="${b.leftBorder.color}"/>
        <hh:rightBorder type="${b.rightBorder.type}" width="${b.rightBorder.width}" color="${b.rightBorder.color}"/>
        <hh:topBorder type="${b.topBorder.type}" width="${b.topBorder.width}" color="${b.topBorder.color}"/>
        <hh:bottomBorder type="${b.bottomBorder.type}" width="${b.bottomBorder.width}" color="${b.bottomBorder.color}"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="${b.faceColor}" hatchColor="#999999" alpha="${b.alpha}"/></hc:fillBrush>
      </hh:borderFill>`
      )
      .join("\n");
    let charPrEntries = "";
    for (const { id, key } of charPrList) {
      const heightHwpu = Math.round(key.fontSizePt * 100);
      const emphasisXml = (key.italic ? "<hh:italic/>" : "") + (key.bold ? "<hh:bold/>" : "");
      const ls = key.letterSpacingPct || 0;
      const offset = key.offsetPct;
      const underlineXml = key.underline
        ? `\n      <hh:underline type="BOTTOM" shape="SOLID" color="#${key.colorHex}"/>`
        : "";
      const strikeXml = key.strike
        ? `\n      <hh:strikeout shape="CONTINUOUS" color="#${key.colorHex}"/>`
        : "";
      charPrEntries += `\n    <hh:charPr id="${id}" height="${heightHwpu}" textColor="#${key.colorHex}" shadeColor="none" useFontSpace="1" useKerning="${key.useKerning ? 1 : 0}" symMark="NONE" borderFillIDRef="1">
      <hh:fontRef hangul="${key.eastAsiaId}" latin="${key.fontId}" hanja="${key.eastAsiaId}" japanese="${key.eastAsiaId}" other="${key.highAnsiId}" symbol="${key.highAnsiId}" user="${key.fontId}"/>
      <hh:ratio hangul="${key.hangulRatio}" latin="${key.textRatio}" hanja="${key.textRatio}" japanese="${key.textRatio}" other="${key.textRatio}" symbol="${key.textRatio}" user="${key.textRatio}"/>
      <hh:spacing hangul="${ls}" latin="${ls}" hanja="${ls}" japanese="${ls}" other="${ls}" symbol="${ls}" user="${ls}"/>
      <hh:relSz hangul="100" latin="100" hanja="100" japanese="100" other="100" symbol="100" user="100"/>
      <hh:offset hangul="${offset}" latin="${offset}" hanja="${offset}" japanese="${offset}" other="${offset}" symbol="${offset}" user="${offset}"/>${emphasisXml}${underlineXml}${strikeXml}
    </hh:charPr>`;
    }

    if (charPrList.length === 0) {
      charPrEntries = `\n    <hh:charPr id="0" height="1000" textColor="#000000" shadeColor="none" useFontSpace="1" useKerning="1" symMark="NONE" borderFillIDRef="1">
      <hh:fontRef hangul="0" latin="0" hanja="0" japanese="0" other="0" symbol="0" user="0"/>
      <hh:ratio hangul="100" latin="100" hanja="100" japanese="100" other="100" symbol="100" user="100"/>
      <hh:spacing hangul="0" latin="0" hanja="0" japanese="0" other="0" symbol="0" user="0"/>
      <hh:relSz hangul="100" latin="100" hanja="100" japanese="100" other="100" symbol="100" user="100"/>
      <hh:offset hangul="0" latin="0" hanja="0" japanese="0" other="0" symbol="0" user="0"/>
      <hh:underline type="NONE" shape="SOLID" color="#000000"/>
      <hh:strikeout shape="NONE" color="#000000"/>
    </hh:charPr>`;
    }

    const rulers = ['<hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/>'];
    if (paraPrList.some(p => (p.intent ?? 0) < 0)) rulers.push('<hh:tabPr id="1" autoTabLeft="1" autoTabRight="0"/>');
    const ids = new Map<string, number>();
    const rulerIds = paraPrList.map(p => {
      const auto = (p.intent ?? 0) < 0 ? 1 : 0;
      if (!p.tabs) return auto;
      const key = auto + p.tabs;
      if (!ids.has(key)) {
        ids.set(key, rulers.length);
        rulers.push(`<hh:tabPr id="${rulers.length}" autoTabLeft="${auto}" autoTabRight="0">${p.tabs}</hh:tabPr>`);
      }
      return ids.get(key)!;
    });
    const tabProperties = rulers.length > 1
      ? `<hh:tabProperties itemCnt="${rulers.length}">${rulers.join("")}</hh:tabProperties>
    ` : "";
    // Viewer otherwise takes the final Korean word onto the next line
    // with its picture. Keep the fitted word in place without a hard break.
    const paraPrEntries = paraPrList
      .map(
        (p) => `      <hh:paraPr id="${p.id}" tabPrIDRef="${rulerIds[p.id]}" condense="0" fontLineHeight="0" snapToGrid="0" suppressLineNumbers="0" checked="0">
        <hh:align horizontal="${p.horizontal}" vertical="BASELINE"/>
        <hh:heading type="NONE" idRef="0" level="0"/>
        <hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="${p.breakHangulWords ? "KEEP_WORD" : "BREAK_WORD"}" widowOrphan="0" keepWithNext="0" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/>
        <hh:autoSpacing eAsianEng="0" eAsianNum="0"/>
        <hh:margin><hc:intent value="${p.intent ?? 0}" unit="HWPUNIT"/><hc:left value="${p.left ?? 0}" unit="HWPUNIT"/><hc:right value="${p.right ?? 0}" unit="HWPUNIT"/><hc:prev value="${p.before ?? 0}" unit="HWPUNIT"/><hc:next value="${p.after ?? 0}" unit="HWPUNIT"/></hh:margin>
        <hh:lineSpacing type="${p.spacingType}" value="${p.spacingValue}" unit="${p.spacingUnit}"/>
        <hh:border borderFillIDRef="1" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" connect="0" ignoreMargin="0"/>
      </hh:paraPr>`
      )
      .join("\n");

    const langs = ["HANGUL", "LATIN", "HANJA", "JAPANESE", "OTHER", "SYMBOL", "USER"];
    const fontCnt = fontRegistry.size;
    const fontXmlEntries = (latin: boolean) => Array.from(fontRegistry.entries())
      .map(([face, id]) => {
        const font = `<hh:font id="${id}" face="${escapeXml(face)}" type="TTF" isEmbedded="0"`;
        if (latin && /^calibri$/i.test(face)) {
          return font + '><hh:substFont face="Gill Sans" type="TTF" isEmbedded="0"/></hh:font>';
        }
        return font + "/>";
      })
      .join("\n        ");

    const primaryFonts = fontXmlEntries(false);
    const latinFonts = substituteCalibri ? fontXmlEntries(true) : primaryFonts;
    const fontfaceBlocks = langs
      .map(
        (lang) => `<hh:fontface lang="${lang}" fontCnt="${fontCnt}">
        ${lang === "LATIN" ? latinFonts : primaryFonts}
      </hh:fontface>`
      )
      .join("\n      ");

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hh:head xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core" version="1.2" secCnt="${secCnt}">
  <hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/>
  <hh:refList>
    <hh:fontfaces itemCnt="7">
      ${fontfaceBlocks}
    </hh:fontfaces>
    <hh:borderFills itemCnt="${borderFillList.length}">
${borderFillEntries}
    </hh:borderFills>
    <hh:charProperties itemCnt="${Math.max(1, charPrList.length)}">${charPrEntries}
    </hh:charProperties>
    ${tabProperties}<hh:paraProperties itemCnt="${paraPrList.length}">
${paraPrEntries}
    </hh:paraProperties>
    <hh:styles itemCnt="1">
      <hh:style id="0" type="PARA" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" nextStyleIDRef="0"/>
    </hh:styles>
  </hh:refList>
</hh:head>`.trim();
  }

  private buildSection0Xml(
    doc: CanvasDocument,
    imageBinMap: Map<string, { binId: string; ext: string; mimeType: string }>,
    gradientBrush: GradientBrush,
    characters: CharacterStyles,
    getParaPrId: ParagraphId,
    getBorderFillId: (params: BorderFillParams) => number
  ): string {
    const pageParas: string[] = [];
    // Resolve the same script slots as DOCX without turning a substituted
    // face into an explicit Word override used by glyph width estimation.
    const figmaCharacters: CharacterStyles = {
      calibri: characters.calibri,
      id: (run, offset) => characters.id({
        ...run, eastAsiaFontFamily: run.eastAsiaFontFamily || resolveEastAsiaFont(run.fontFamily).eastAsia,
      }, offset),
    };
    let globalShapeId = 1;
    const nextId = () => globalShapeId++;

    for (let pIdx = 0; pIdx < doc.pages.length; pIdx++) {
      const page = doc.pages[pIdx];
      const pageBreakAttr = pIdx === 0 ? ' pageBreak="0"' : ' pageBreak="1"';

      // Dynamic page size and orientation (per page)
      const pageWidthPt = page.bounds.width || doc.pageSize.widthPt || 595.28;
      const pageHeightPt = page.bounds.height || doc.pageSize.heightPt || 841.89;
      const isLandscape = pageWidthPt > pageHeightPt;
      // In KS X 6101 (OWPML): WIDELY = Portrait (세로), NARROWLY = Landscape (가로)
      const landscapeAttr = isLandscape ? "NARROWLY" : "WIDELY";
      // OWPML paper dimensions are strictly defined in portrait-base coordinates (width <= height)
      const baseWidthPt = isLandscape ? Math.min(pageWidthPt, pageHeightPt) : pageWidthPt;
      const baseHeightPt = isLandscape ? Math.max(pageWidthPt, pageHeightPt) : pageHeightPt;
      const widthHwpu = Math.round(baseWidthPt * 100);
      const heightHwpu = Math.round(baseHeightPt * 100);

      const shapesXml: string[] = [];

      // 1. Full-page background rect if specified
      if (page.backgroundColor) {
        const bgW = ptToHwpu(pageWidthPt);
        const bgH = ptToHwpu(pageHeightPt);
        const bgId = nextId();
        const bgRect = this.renderRectXml({
          id: bgId,
          zOrder: 0,
          x: 0,
          y: 0,
          w: bgW,
          h: bgH,
          fillColorHex: cleanHex(page.backgroundColor),
          lineColorHex: "000000",
          lineWidth: "0",
          lineStyle: "NONE",
          ratio: 0,
        });
        shapesXml.push(`<hp:run>${bgRect}</hp:run>`);
      }

      // 2. Render all elements
      const bodyTables = new Set<CanvasTableData>();
      for (const block of page.wordBody?.tables ?? []) {
        const e = page.elements[block.index];
        if (e?.id === block.id && e.tableData && !e.rotation &&
            e.bounds.x === block.bounds.x && e.bounds.y === block.bounds.y &&
            e.bounds.width === block.bounds.width && e.bounds.height === block.bounds.height) {
          bodyTables.add(e.tableData);
        }
      }
      const elements = renderPageRuns(page.elements, elem => {
        const rendered = this.renderElement(
          nextId,
          elem,
          imageBinMap,
          gradientBrush,
          elem.sourceNodeId ? figmaCharacters : characters,
          getParaPrId,
          getBorderFillId,
          doc.resources,
          !!elem.tableData && bodyTables.has(elem.tableData)
        );
        return rendered.map(shape => `<hp:run>${shape}</hp:run>`);
      });

      // Section properties in hp:run inside the first hp:p (or on page orientation/dimension change)
      const prevPage = pIdx > 0 ? doc.pages[pIdx - 1] : undefined;
      const prevWidthPt = prevPage ? (prevPage.bounds.width || doc.pageSize.widthPt) : undefined;
      const prevHeightPt = prevPage ? (prevPage.bounds.height || doc.pageSize.heightPt) : undefined;
      const orientationChanged =
        prevWidthPt !== undefined &&
        (Math.abs(prevWidthPt - pageWidthPt) > 1 || Math.abs(prevHeightPt! - pageHeightPt) > 1);

      const secPrRunXml =
        pIdx === 0 || orientationChanged
          ? `<hp:run charPrIDRef="0">
      <hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="1" memoShapeIDRef="0" textVerticalWidthHead="0" masterPageCnt="0">
        <hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/>
        <hp:startNum pageStartsOn="BOTH" page="${pIdx + 1}" pic="1" tbl="1" equation="1"/>
        <hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="NONE" fill="NONE" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/>
        <hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/>
        <hp:pagePr landscape="${landscapeAttr}" width="${widthHwpu}" height="${heightHwpu}" gutterType="LEFT_ONLY">
          <hp:margin header="0" footer="0" gutter="0" left="0" right="0" top="0" bottom="0"/>
        </hp:pagePr>
        <hp:footNotePr>
          <hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>
          <hp:noteLine length="-1" type="SOLID" width="0.12 mm" color="#000000"/>
          <hp:noteSpacing betweenNotes="283" belowLine="567" aboveLine="850"/>
          <hp:numbering type="CONTINUOUS" newNum="1"/>
          <hp:placement place="EACH_COLUMN" beneathText="0"/>
        </hp:footNotePr>
        <hp:endNotePr>
          <hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>
          <hp:noteLine length="-1" type="SOLID" width="0.12 mm" color="#000000"/>
          <hp:noteSpacing betweenNotes="0" belowLine="567" aboveLine="850"/>
          <hp:numbering type="CONTINUOUS" newNum="1"/>
          <hp:placement place="END_OF_DOCUMENT" beneathText="0"/>
        </hp:endNotePr>
        <hp:pageBorderFill type="BOTH" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER">
          <hp:offset left="0" right="0" top="0" bottom="0"/>
        </hp:pageBorderFill>
      </hp:secPr>
      <hp:ctrl>
        <hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCnt="1" sameSz="1" sameGap="0"/>
      </hp:ctrl>
    </hp:run>`
          : "";

      const allRuns = [secPrRunXml, ...shapesXml, ...elements].filter(Boolean);
      pageParas.push(`<hp:p id="${pIdx}" paraPrIDRef="0" styleIDRef="0"${pageBreakAttr} columnBreak="0" merged="0">
  ${allRuns.join("\n  ")}
</hp:p>`);
    }

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"
        xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core">
  ${pageParas.join("\n  ")}
</hs:sec>`.trim();
  }

  private renderElement(
    nextId: () => number,
    elem: CanvasElement,
    imageBinMap: Map<string, { binId: string; ext: string; mimeType: string }>,
    gradientBrush: GradientBrush,
    characters: CharacterStyles,
    getParaPrId: ParagraphId,
    getBorderFillId: (params: BorderFillParams) => number,
    resources?: Record<string, CanvasResource>,
    bodyTable = false
  ): string[] {
    const pathBounds = strokePathBounds(elem);
    const xHwpu = ptToHwpu(pathBounds.x);
    const yHwpu = ptToHwpu(pathBounds.y);
    const wHwpu = Math.max(100, ptToHwpu(pathBounds.width));
    const hHwpu = Math.max(100, ptToHwpu(pathBounds.height));
    const zOrder = elem.zIndex;
    const rotation = canvasRotationDegrees(elem);

    const renderPicture = (picture: NonNullable<CanvasTextRun["inlinePicture"]>): string => {
      const image = imageBinMap.get(picture.imageRef);
      if (!image) return "";
      const w = Math.max(1, ptToHwpu(picture.widthPt));
      const h = Math.max(1, ptToHwpu(picture.heightPt));
      const size = imageDimensions(resources?.[picture.imageRef]?.data);
      const dimW = size.width ? size.width * 75 : w;
      const dimH = size.height ? size.height * 75 : h;
      const crop = picture.crop;
      return this.renderPicXml({
        id: nextId(), inline: true, zOrder: 0, x: 0, y: 0, w, h, dimW, dimH, binId: image.binId,
        clipLeft: dimW * (crop?.left ?? 0), clipRight: dimW * (1 - (crop?.right ?? 0)),
        clipTop: dimH * (crop?.top ?? 0), clipBottom: dimH * (1 - (crop?.bottom ?? 0)),
      });
    };

    // 0. Native KS X 6101 / OWPML Table (<hp:tbl>)
    if (elem.type === "table" && elem.tableData) {
      return [
        this.renderTableXml({
          id: nextId(),
          zOrder,
          x: xHwpu,
          y: yHwpu,
          w: wHwpu,
          h: hHwpu,
          tableData: elem.tableData,
          autoWidths: wordAutoWidths(elem.tableData, wHwpu, bodyTable),
          renderPicture,
          nextId,
          characters,
          getParaPrId,
          getBorderFillId,
        }),
      ];
    }

    // 1. Image with FILL Cover Crop, Explicit CROP, or FIT Letterbox
    if (elem.type === "image" && elem.imageRef) {
      const binEntry = imageBinMap.get(elem.imageRef);
      if (binEntry) {
        const binId = binEntry.binId;
        const res = resources?.[elem.imageRef];
        const { width: imgW, height: imgH } = imageDimensions(res?.data);

        let picX = xHwpu;
        let picY = yHwpu;
        let picW = wHwpu;
        let picH = hHwpu;
        let dimW = imgW > 0 ? Math.round(imgW * 75) : wHwpu;
        let dimH = imgH > 0 ? Math.round(imgH * 75) : hHwpu;
        let clipLeft = 0;
        let clipRight = dimW;
        let clipTop = 0;
        let clipBottom = dimH;

        const crop = elem.imageCrop;
        if (crop && (crop.top || crop.bottom || crop.left || crop.right)) {
          clipLeft = dimW * crop.left;
          clipRight = dimW * (1 - crop.right);
          clipTop = dimH * crop.top;
          clipBottom = dimH * (1 - crop.bottom);
        } else if (elem.imageScaleMode === "FIT" && imgW > 0 && imgH > 0) {
          const arImg = imgW / imgH;
          const arBox = wHwpu / hHwpu;
          if (arImg > arBox * 1.01) {
            picH = Math.max(100, Math.round(wHwpu / arImg));
            picY = Math.round(yHwpu + (hHwpu - picH) / 2);
          } else if (arImg < arBox * 0.99) {
            picW = Math.max(100, Math.round(hHwpu * arImg));
            picX = Math.round(xHwpu + (wHwpu - picW) / 2);
          }
          clipLeft = 0;
          clipRight = dimW;
          clipTop = 0;
          clipBottom = dimH;
        } else if (elem.imageScaleMode !== "STRETCH" && imgW > 0 && imgH > 0) {
          const arImg = imgW / imgH;
          const arBox = wHwpu / hHwpu;

          if (arImg > arBox * 1.01) {
            const visW = dimH * arBox;
            const cropX = (dimW - visW) / 2.0;
            clipLeft = Math.round(cropX);
            clipRight = Math.round(dimW - cropX);
            clipTop = 0;
            clipBottom = dimH;
          } else if (arImg < arBox * 0.99) {
            const visH = dimW / arBox;
            const cropY = (dimH - visH) / 2.0;
            clipLeft = 0;
            clipRight = dimW;
            clipTop = Math.round(cropY);
            clipBottom = Math.round(dimH - cropY);
          } else {
            clipLeft = 0;
            clipRight = dimW;
            clipTop = 0;
            clipBottom = dimH;
          }
        }

        if (elem.clipBounds && elem.originalBounds) {
          const orig = elem.originalBounds;
          if (orig.width > 0 && orig.height > 0) {
            const clipLeftFrac = Math.max(0, Math.min(0.95, (elem.bounds.x - orig.x) / orig.width));
            const clipRightFrac = Math.max(0, Math.min(0.95, ((orig.x + orig.width) - (elem.bounds.x + elem.bounds.width)) / orig.width));
            const clipTopFrac = Math.max(0, Math.min(0.95, (elem.bounds.y - orig.y) / orig.height));
            const clipBottomFrac = Math.max(0, Math.min(0.95, ((orig.y + orig.height) - (elem.bounds.y + elem.bounds.height)) / orig.height));

            const curSpanX = clipRight - clipLeft;
            const curSpanY = clipBottom - clipTop;
            clipLeft += Math.round(curSpanX * clipLeftFrac);
            clipRight -= Math.round(curSpanX * clipRightFrac);
            clipTop += Math.round(curSpanY * clipTopFrac);
            clipBottom -= Math.round(curSpanY * clipBottomFrac);
          }
        }

        const picId = nextId();
        return [
          this.renderPicXml({
            id: picId,
            rotation,
            zOrder,
            x: picX,
            y: picY,
            w: picW,
            h: picH,
            binId,
            clipLeft,
            clipRight,
            clipTop,
            clipBottom,
            dimW,
            dimH,
            shadow: elem.style?.shadow,
            strokeColorHex: elem.style?.strokeColor,
            strokeWidth: elem.style?.strokeWidth ? String(ptToHwpu(elem.style.strokeWidth)) : "0",
            strokeStyle: elem.style?.strokeDashed ? "DASH" : (elem.style?.strokeWidth ? "SOLID" : "NONE"),
          }),
        ];
      }
    }

    // 2. Line (Canonical representation: thin filled rect for H/V dividers matching authentic Hancom, or native hp:line)
    if (elem.type === "line") {
      const { x1, y1, x2, y2 } = lineEndpoints(elem);
      const isHorizontal = y1 === y2;
      const isVertical = x1 === x2;
      const isSolid = !elem.style.strokeDashed;

      // Authentic Hancom standard: 100% of horizontal/vertical dividers are serialized as thin filled rectangles
      if ((isHorizontal || isVertical) && isSolid) {
        const rectId = nextId();
        const strokeColor = cleanHex(elem.style.strokeColor, "000000");
        const strokeWidthPt = elem.style.strokeWidth || 1;
        const strokeHwpu = Math.max(75, Math.round(strokeWidthPt * 100));

        const lineW = isHorizontal ? wHwpu : strokeHwpu;
        const lineH = isHorizontal ? strokeHwpu : hHwpu;
        // Endpoints locate the centre of a stroke. Legacy border rectangles
        // already store the top-left of the strip and have no lineDirection.
        const half = elem.lineDirection ? Math.round(strokeHwpu / 2) : 0;

        return [
          this.renderRectXml({
            id: rectId,
            zOrder,
            x: isVertical ? xHwpu - half : xHwpu,
            y: isHorizontal ? yHwpu - half : yHwpu,
            w: lineW,
            h: lineH,
            fillColorHex: strokeColor,
            lineColorHex: "000000",
            lineWidth: "0",
            lineStyle: "NONE",
            ratio: 0,
          }),
        ];
      }

      // Otherwise render as native KS X 6101 / OWPML <hp:line> with valid startPt/endPt and isReverseHV="0"
      const lineId = nextId();
      const strokeColor = cleanHex(elem.style.strokeColor, "000000");
      const strokeW = String(Math.max(1, ptToHwpu(elem.style.strokeWidth || 1)));
      const strokeStyle = elem.style.strokeDashed ? "DASH" : "SOLID";
      const lineShapeW = Math.max(1, ptToHwpu(Math.abs(x2 - x1)));
      const lineShapeH = Math.max(1, ptToHwpu(Math.abs(y2 - y1)));
      return [
        this.renderLineXml({
          id: lineId,
          zOrder,
          x: xHwpu,
          y: yHwpu,
          w: lineShapeW,
          h: lineShapeH,
          startPt: { x: ptToHwpu(x1), y: ptToHwpu(y1) },
          endPt: { x: ptToHwpu(x2), y: ptToHwpu(y2) },
          colorHex: strokeColor,
          width: strokeW,
          style: strokeStyle,
          endCap: "FLAT",
        }),
      ];
    }

    // Common text & style calculation
    const isText = elem.type === "text" || (elem.textRuns && elem.textRuns.length > 0);
    const effectiveFillColor =
      elem.style.fillColor && elem.style.fillColor !== "none"
        ? elem.style.fillColor
        : elem.style.gradient && elem.style.gradient.stops.length > 0
          ? elem.style.gradient.stops[0].color
          : undefined;
    const hasFill = !!effectiveFillColor;
    const strokeWidth = elem.style.strokeWidth ?? 0;
    const hasStroke = !!elem.style.strokeColor && strokeWidth > 0;

    const lineStyle = hasStroke ? (elem.style.strokeDashed ? "DASH" : "SOLID") : "NONE";
    const lineColor = hasStroke ? cleanHex(elem.style.strokeColor, "000000") : "000000";
    const lineWidth = hasStroke ? String(Math.max(1, ptToHwpu(strokeWidth))) : "0";

    const elemOpacity = typeof elem.opacity === "number" ? elem.opacity : 1.0;
    const fillAlpha = (elem.style.fillOpacity ?? 1.0) * elemOpacity;
    const alphaVal = Math.max(0, Math.min(255, Math.round((1 - fillAlpha) * 255)));

    const fillBrushXml = hasFill
      ? (elem.style.gradient && gradientBrush(elem.style.gradient, alphaVal)) ??
        `<hc:fillBrush><hc:winBrush faceColor="#${cleanHex(effectiveFillColor)}" hatchColor="#999999" alpha="${alphaVal}"/></hc:fillBrush>`
      : `<hc:fillBrush/>`;

    const shapeW = wHwpu;
    const shapeH = hHwpu;

    let drawTextPart = "";
    if (isText && elem.textRuns && elem.textRuns.length > 0) {
      const spacingRun = elem.textRuns.find(
        (r) => (r.lineHeightPt && r.lineHeightPt > 0) || r.lineHeightRule || (r.lineHeightPct && r.lineHeightPct > 0)
      );
      const maxFs = elem.textRuns.reduce((m, r) => Math.max(m, textFontSize(r)), 10);
      const paraPrId = (line: number, _count: number, tabs?: CanvasTextRun[]) => getParaPrId(
        elem.paragraphAlign,
        spacingRun?.lineHeightPt,
        spacingRun?.lineHeightRule,
        elem.autoLineSpacingPct?.[line] ?? spacingRun?.lineHeightPct,
        maxFs, elem.autoLineBeforePt?.[line], 0, elem.paragraphIndent, line > 0,
        { gapPt: elem.autoLineGapsPt?.[line] ?? elem.autoLineGapPt,
          breakBeforePicture: elem.breakBeforePicture, breakHangulWords: elem.breakHangulWords }, tabs
      );

      const fixedLine = spacingRun?.lineHeightRule === "exact" && !!spacingRun.lineHeightPt &&
        elem.bounds.height <= spacingRun.lineHeightPt + 0.01 && elem.firstLineLeadingPt !== undefined;
      const wrappedLeading = fixedLine ? undefined : wrappedPictureLeading(elem.textRuns, elem.firstLineLeadingPt, spacingRun);
      const measuredAuto = spacingRun?.lineHeightRule === "auto" && elem.autoLineSpacingPct !== undefined;
      const padding = (elem.innerPaddingPt?.left ?? 0) + (elem.innerPaddingPt?.right ?? 0);
      const paragraphs = wordShapeParagraphs(elem.textRuns, elem.paragraphAlign);
      let parasXml: string[];
      if (paragraphs) {
        parasXml = [];
        let previousAfter = 0;
        for (const { runs, layout } of paragraphs) {
          // Word takes the greater adjacent gap. Keep only its unaccounted
          // part before this paragraph, outside all manual line breaks.
          const before = Math.max(0, layout.spaceBeforePt - previousAfter);
          const size = runs.reduce((max, run) => Math.max(max, textFontSize(run)), 10);
          const id = (line: number, count: number, tabs?: CanvasTextRun[]) => getParaPrId(
            layout.align, layout.lineHeightPt, layout.lineHeightRule, layout.lineHeightPct,
            runs.length ? size : layout.fontSizePt, line === 0 ? before : 0,
            line === count - 1 ? layout.spaceAfterPt : 0, layout.paragraphIndent, line > 0,
            { breakHangulWords: layout.breakHangulWords }, tabs);
          characters.calibri.observe(runs, shapeW / 100 - padding, layout.paragraphIndent);
          const xml = this.renderRunParagraphs(runs, id, parasXml.length, characters, renderPicture,
            false, undefined, runs.length ? undefined : layout.fontSizePt);
          for (const line of xml) parasXml.push(line);
          previousAfter = layout.spaceAfterPt;
        }
      } else {
        const contentWidth = wordContentWidth(elem, shapeW / 100);
        characters.calibri.observe(elem.textRuns, contentWidth - padding, elem.paragraphIndent);
        parasXml = this.renderRunParagraphs(elem.textRuns, paraPrId, 0, characters, renderPicture,
          fixedLine || wrappedLeading !== undefined || measuredAuto);
      }

      const fitLine = (fixedLine && elem.singleLine) || (measuredAuto && elem.hwpxFitSingleLine);
      const lineWrap = fitLine && parasXml.length === 1 ? "SQUEEZE" : "BREAK";
      const drawName = escapeXml(elem.name || elem.id || "");
      const cornerRadiusPt = elem.style?.cornerRadius || 0;
      const isPillOrBadge =
        (elem.bounds.height <= 36 || cornerRadiusPt >= elem.bounds.height / 3) && parasXml.length <= 1;

      const vertAlignAttr =
        elem.verticalAlign === "center" || (hasFill && !elem.verticalAlign && isPillOrBadge)
          ? "CENTER"
          : elem.verticalAlign === "bottom"
          ? "BOTTOM"
          : "TOP";

      // Native Word line boxes include their own leading. Absolute canvas text retains its supplied insets.
      const marginL = elem.innerPaddingPt?.left ? ptToHwpu(elem.innerPaddingPt.left) : 0;
      const marginR = elem.innerPaddingPt?.right ? ptToHwpu(elem.innerPaddingPt.right) : 0;
      const marginT = ptToHwpu((elem.innerPaddingPt?.top ?? 0) + (wrappedLeading ?? elem.firstLineLeadingPt ?? 0));
      const marginB = elem.innerPaddingPt?.bottom ? ptToHwpu(elem.innerPaddingPt.bottom) : 0;

      // Hancom keeps shape text upright. Vertical writing turns Latin glyphs clockwise.
      const textDirection = ((rotation % 360) + 360) % 360 === 90 &&
        elem.textRuns.every(run => !run.inlinePicture && /^[\x20-\x7e]*$/.test(run.text)) ? "VERTICAL" : "HORIZONTAL";
      drawTextPart = `
  <hp:drawText lastWidth="${shapeW}" name="${drawName}" editable="1">
    <hp:subList id="" textDirection="${textDirection}" lineWrap="${lineWrap}" vertAlign="${vertAlignAttr}" linkListIDRef="0" linkListNextIDRef="0" textWidth="${shapeW}" textHeight="0" hasTextRef="0" hasNumRef="0">
      ${parasXml.join("\n      ")}
    </hp:subList>
    <hp:textMargin left="${marginL}" right="${marginR}" top="${marginT}" bottom="${marginB}"/>
  </hp:drawText>`;
    }

    // 3. Vector Shape (KS X 6101 native hp:polygon for closed paths / hp:line for open subpaths)
    if (elem.type === "vector") {
      const orig = elem.originalBounds;
      const isVectorClipped = !!(
        orig &&
        elem.clipBounds &&
        (orig.x < elem.clipBounds.x - 0.01 ||
          orig.y < elem.clipBounds.y - 0.01 ||
          orig.x + orig.width > elem.clipBounds.x + elem.clipBounds.width + 0.01 ||
          orig.y + orig.height > elem.clipBounds.y + elem.clipBounds.height + 0.01)
      );

      const targetW = isVectorClipped && orig ? ptToHwpu(orig.width) : shapeW;
      const targetH = isVectorClipped && orig ? ptToHwpu(orig.height) : shapeH;
      const offsetX = isVectorClipped && orig ? ptToHwpu(elem.bounds.x - orig.x) : 0;
      const offsetY = isVectorClipped && orig ? ptToHwpu(elem.bounds.y - orig.y) : 0;

      let subpaths = elem.vectorSubpaths;
      if (isVectorClipped && orig && elem.rawSvgPath) {
        subpaths = SvgPath.parse(elem.rawSvgPath).toHwpxSubpathsWithClosed(targetW, targetH);
      } else if (!subpaths || subpaths.length === 0) {
        if (elem.rawSvgPath) {
          subpaths = SvgPath.parse(elem.rawSvgPath).toHwpxSubpathsWithClosed(targetW, targetH);
        } else if (elem.vectorPoints && elem.vectorPoints.length > 0) {
          subpaths = [{ points: elem.vectorPoints, closed: true }];
        }
      }

      if (subpaths && subpaths.length > 0) {
        const renderedShapes: string[] = [];
        for (let idx = 0; idx < subpaths.length; idx++) {
          const sp = subpaths[idx];
          let pts = sp.points;

          if (isVectorClipped) {
            pts = pts.map((p) => ({ x: p.x - offsetX, y: p.y - offsetY }));
          }

          // Open subpath: emit connected <hp:line> segments
          if (!sp.closed && pts.length >= 2) {
            const openStrokeColor = hasStroke
              ? lineColor
              : hasFill
              ? cleanHex(elem.style.fillColor, "000000")
              : "000000";
            const openStrokeWidth = hasStroke ? lineWidth : "15";
            const openStrokeStyle = elem.style.strokeDashed ? "DASH" : "SOLID";
            const endCap = pts.length > 2 ? "ROUND" : "FLAT";

            for (let segIdx = 0; segIdx < pts.length - 1; segIdx++) {
              let p0 = pts[segIdx];
              let p1 = pts[segIdx + 1];

              if (isVectorClipped) {
                const clippedSeg = clipHwpxLineSegment(p0, p1, shapeW, shapeH);
                if (!clippedSeg) continue;
                p0 = clippedSeg[0];
                p1 = clippedSeg[1];
              }

              const lineId = nextId();
              renderedShapes.push(
                this.renderLineXml({
                  id: lineId,
                  zOrder,
                  x: xHwpu,
                  y: yHwpu,
                  w: shapeW,
                  h: shapeH,
                  p0: { x: p0.x, y: p0.y },
                  p1: { x: p1.x, y: p1.y },
                  colorHex: openStrokeColor,
                  width: openStrokeWidth,
                  style: openStrokeStyle,
                  endCap,
                })
              );
            }
            continue;
          }

          // Closed polygon
          let polyPts =
            pts.length > 0
              ? pts
              : [
                  { x: 0, y: 0 },
                  { x: shapeW, y: 0 },
                  { x: shapeW, y: shapeH },
                  { x: 0, y: shapeH },
                ];

          if (isVectorClipped) {
            polyPts = clipHwpxPolygon(polyPts, shapeW, shapeH);
            if (polyPts.length < 3) continue; // Polygon completely clipped away
          }

          const polyId = nextId();
          const subFillBrush =
            sp.closed && hasFill
              ? fillBrushXml
              : `<hc:fillBrush/>`;

          renderedShapes.push(
            this.renderPolygonXml({
              id: polyId,
              rotation,
              zOrder,
              x: xHwpu,
              y: yHwpu,
              w: shapeW,
              h: shapeH,
              points: polyPts,
              colorHex: lineColor,
              width: lineWidth,
              style: lineStyle,
              fillBrushXml: subFillBrush,
              drawTextXml: idx === 0 ? drawTextPart : "",
            })
          );
        }

        return renderedShapes;
      }
    }

    // 4. Oval / Ellipse
    if (elem.type === "oval") {
      const orig = elem.originalBounds;
      const isOvalClipped = !!(
        orig &&
        elem.clipBounds &&
        (orig.x < elem.clipBounds.x - 0.01 ||
          orig.y < elem.clipBounds.y - 0.01 ||
          orig.x + orig.width > elem.clipBounds.x + elem.clipBounds.width + 0.01 ||
          orig.y + orig.height > elem.clipBounds.y + elem.clipBounds.height + 0.01)
      );

      if (isOvalClipped && orig && elem.clipBounds) {
        const polyPts = buildClippedEllipseHwpxPoints(orig, elem.clipBounds);
        const polyId = nextId();
        return [
          this.renderPolygonXml({
            id: polyId,
            zOrder,
            x: xHwpu,
            y: yHwpu,
            w: shapeW,
            h: shapeH,
            points: polyPts,
            colorHex: lineColor,
            width: lineWidth,
            style: lineStyle,
            fillBrushXml,
            drawTextXml: drawTextPart,
          }),
        ];
      }

      const ovalId = nextId();
      return [
        this.renderOvalXml({
          id: ovalId,
          rotation,
          zOrder,
          x: xHwpu,
          y: yHwpu,
          w: shapeW,
          h: shapeH,
          colorHex: lineColor,
          width: lineWidth,
          style: lineStyle,
          fillBrushXml,
          drawTextXml: drawTextPart,
          shadow: elem.style?.shadow,
        }),
      ];
    }

    // 5. Card / Rect / Textbox
    const cornerRadius = elem.style?.cornerRadius || 0;
    const minDim = Math.min(pathBounds.width, pathBounds.height);
    const ratio =
      cornerRadius > 0 && minDim > 0
        ? Math.min(50, Math.max(0, Math.round((cornerRadius / (minDim / 2)) * 50)))
        : 0;

    const rectId = nextId();
    return [
      this.renderRectXml({
        id: rectId,
        rotation,
        zOrder,
        x: xHwpu,
        y: yHwpu,
        w: shapeW,
        h: shapeH,
        lineColorHex: lineColor,
        lineWidth: lineWidth,
        lineStyle: lineStyle,
        colorHex: lineColor,
        width: lineWidth,
        style: lineStyle,
        fillBrushXml,
        drawTextXml: drawTextPart,
        ratio,
        shadow: elem.style?.shadow,
      }),
    ];
  }

  /**
   * Helper: Serializes <hp:rect> with strict KS X 6101 element sequence and coordinates
   */
  private renderRectXml(p: {
    id: number;
    rotation?: number;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    fillColorHex?: string;
    lineColorHex?: string;
    lineWidth?: string;
    lineStyle?: string;
    colorHex?: string;
    width?: string;
    style?: string;
    ratio: number;
    fillBrushXml?: string;
    drawTextXml?: string;
    shadow?: CanvasShadow;
  }): string {
    const transform = shapeRotation(p);
    const rawColor = p.lineColorHex || p.colorHex || "000000";
    const rawWidth = p.lineWidth || p.width || "0";
    const rawStyle = p.lineStyle || p.style || "NONE";

    const cleanLineColor = cleanHex(rawColor, "000000");
    const safeWidth = /^\d+$/.test(String(rawWidth).trim()) ? String(rawWidth).trim() : "0";
    const safeStyle = ["NONE", "SOLID", "DASH", "DOT", "DASH_DOT", "DASH_DOT_DOT"].includes(rawStyle)
      ? rawStyle
      : "NONE";

    const fillBrush =
      p.fillBrushXml ||
      (p.fillColorHex
        ? `<hc:fillBrush><hc:winBrush faceColor="#${cleanHex(p.fillColorHex)}" hatchColor="#999999" alpha="0"/></hc:fillBrush>`
        : `<hc:fillBrush/>`);

    const drawText = p.drawTextXml || "";

    const shadowXml = p.shadow
      ? `<hp:shadow type="DROP" color="#${cleanHex(p.shadow.color || "000000")}" offsetX="${ptToHwpu(p.shadow.offsetX ?? 2)}" offsetY="${ptToHwpu(p.shadow.offsetY ?? 2)}" alpha="${Math.round((1 - (p.shadow.opacity ?? 0.2)) * 255)}"/>`
      : `<hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>`;

    return `<hp:rect id="${p.id}" zOrder="${p.zOrder}" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${p.id}" ratio="${p.ratio}">
  <hp:offset x="0" y="0"/>
  <hp:orgSz width="${p.w}" height="${p.h}"/>
  <hp:curSz width="${p.w}" height="${p.h}"/>
  <hp:flip horizontal="0" vertical="0"/>
  ${transform.xml}
  <hp:lineShape color="#${cleanLineColor}" width="${safeWidth}" style="${safeStyle}" endCap="FLAT" headStyle="NORMAL" tailStyle="NORMAL" headfill="0" tailfill="0" headSz="SMALL_SMALL" tailSz="SMALL_SMALL" outlineStyle="NORMAL" alpha="0"/>
  ${fillBrush}${drawText}
  ${shadowXml}
  <hc:pt0 x="0" y="0"/>
  <hc:pt1 x="${p.w}" y="0"/>
  <hc:pt2 x="${p.w}" y="${p.h}"/>
  <hc:pt3 x="0" y="${p.h}"/>
  <hp:sz width="${transform.width}" height="${transform.height}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="1" vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
</hp:rect>`;
  }

  /**
   * Helper: Serializes <hp:ellipse> conforming to KS X 6101 and authentic Hancom documents
   */
  private renderOvalXml(p: {
    id: number;
    rotation?: number;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    colorHex: string;
    width: string;
    style: string;
    fillBrushXml: string;
    drawTextXml: string;
    shadow?: CanvasShadow;
  }): string {
    const transform = shapeRotation(p);
    const cx = Math.round(p.w / 2);
    const cy = Math.round(p.h / 2);

    const safeColor = cleanHex(p.colorHex, "000000");
    const safeWidth = /^\d+$/.test(String(p.width).trim()) ? String(p.width).trim() : "0";
    const safeStyle = ["NONE", "SOLID", "DASH", "DOT", "DASH_DOT", "DASH_DOT_DOT"].includes(p.style)
      ? p.style
      : "NONE";

    const shadowXml = p.shadow
      ? `<hp:shadow type="DROP" color="#${cleanHex(p.shadow.color || "000000")}" offsetX="${ptToHwpu(p.shadow.offsetX ?? 2)}" offsetY="${ptToHwpu(p.shadow.offsetY ?? 2)}" alpha="${Math.round((1 - (p.shadow.opacity ?? 0.2)) * 255)}"/>`
      : `<hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>`;

    return `<hp:ellipse intervalDirty="0" hasArcPr="0" arcType="NORMAL" id="${p.id}" zOrder="${p.zOrder}" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${p.id}">
  <hp:offset x="0" y="0"/>
  <hp:orgSz width="${p.w}" height="${p.h}"/>
  <hp:curSz width="${p.w}" height="${p.h}"/>
  <hp:flip horizontal="0" vertical="0"/>
  ${transform.xml}
  <hp:lineShape color="#${safeColor}" width="${safeWidth}" style="${safeStyle}" endCap="FLAT" headStyle="NORMAL" tailStyle="NORMAL" headfill="0" tailfill="0" headSz="SMALL_SMALL" tailSz="SMALL_SMALL" outlineStyle="NORMAL" alpha="0"/>
  ${p.fillBrushXml}${p.drawTextXml}
  ${shadowXml}
  <hc:center x="${cx}" y="${cy}"/>
  <hc:ax1 x="${p.w}" y="${cy}"/>
  <hc:ax2 x="${cx}" y="${p.h}"/>
  <hc:start1 x="${p.w}" y="${cy}"/>
  <hc:end1 x="${p.w}" y="${cy}"/>
  <hc:start2 x="${p.w}" y="${cy}"/>
  <hc:end2 x="${p.w}" y="${cy}"/>
  <hp:sz width="${transform.width}" height="${transform.height}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="1" vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
</hp:ellipse>`;
  }

  /**
   * Helper: Serializes <hp:line> with hc:startPt, hc:endPt conforming to OWPML LineType
   */
  private renderLineXml(p: {
    id: number;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    startPt?: { x: number; y: number };
    endPt?: { x: number; y: number };
    p0?: { x: number; y: number };
    p1?: { x: number; y: number };
    colorHex: string;
    width: string;
    style: string;
    endCap: string;
  }): string {
    const safeColor = cleanHex(p.colorHex, "000000");
    const safeWidth = /^\d+$/.test(String(p.width).trim()) ? String(p.width).trim() : "10";
    const safeStyle = ["NONE", "SOLID", "DASH", "DOT", "DASH_DOT", "DASH_DOT_DOT"].includes(p.style)
      ? p.style
      : "SOLID";

    const startX = p.startPt?.x ?? p.p0?.x ?? 0;
    const startY = p.startPt?.y ?? p.p0?.y ?? 0;
    const endX = p.endPt?.x ?? p.p1?.x ?? p.w;
    const endY = p.endPt?.y ?? p.p1?.y ?? p.h;

    return `<hp:line id="${p.id}" zOrder="${p.zOrder}" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${p.id}" isReverseHV="0">
  <hp:offset x="0" y="0"/>
  <hp:orgSz width="${p.w}" height="${p.h}"/>
  <hp:curSz width="${p.w}" height="${p.h}"/>
  <hp:flip horizontal="0" vertical="0"/>
  <hp:rotationInfo angle="0" centerX="${Math.round(p.w / 2)}" centerY="${Math.round(p.h / 2)}" rotateimage="1"/>
  <hp:renderingInfo>
    <hc:transMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>
    <hc:scaMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>
    <hc:rotMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>
  </hp:renderingInfo>
  <hp:lineShape color="#${safeColor}" width="${safeWidth}" style="${safeStyle}" endCap="${p.endCap}" headStyle="NORMAL" tailStyle="NORMAL" headfill="0" tailfill="0" headSz="SMALL_SMALL" tailSz="SMALL_SMALL" outlineStyle="NORMAL" alpha="0"/>
  <hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>
  <hc:startPt x="${startX}" y="${startY}"/>
  <hc:endPt x="${endX}" y="${endY}"/>
  <hp:sz width="${p.w}" height="${p.h}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="1" vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
</hp:line>`;
  }

  /**
   * Helper: Serializes <hp:polygon> with hc:pt list conforming to OWPML PolygonType
   */
  private renderPolygonXml(p: {
    id: number;
    rotation?: number;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    points: Array<{ x: number; y: number }>;
    colorHex: string;
    width: string;
    style: string;
    fillBrushXml: string;
    drawTextXml: string;
  }): string {
    const transform = shapeRotation(p);
    const safeColor = cleanHex(p.colorHex, "000000");
    const safeWidth = /^\d+$/.test(String(p.width).trim()) ? String(p.width).trim() : "0";
    const safeStyle = ["NONE", "SOLID", "DASH", "DOT", "DASH_DOT", "DASH_DOT_DOT"].includes(p.style)
      ? p.style
      : "NONE";

    const closedPts = [...p.points];
    if (closedPts.length >= 3) {
      const first = closedPts[0];
      const last = closedPts[closedPts.length - 1];
      if (first.x !== last.x || first.y !== last.y) {
        closedPts.push({ x: first.x, y: first.y });
      }
    }

    const ptXml = closedPts.map((pt) => `<hc:pt x="${pt.x}" y="${pt.y}"/>`).join("\n  ");

    return `<hp:polygon id="${p.id}" zOrder="${p.zOrder}" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${p.id}">
  <hp:offset x="0" y="0"/>
  <hp:orgSz width="${p.w}" height="${p.h}"/>
  <hp:curSz width="${p.w}" height="${p.h}"/>
  <hp:flip horizontal="0" vertical="0"/>
  ${transform.xml}
  <hp:lineShape color="#${safeColor}" width="${safeWidth}" style="${safeStyle}" endCap="FLAT" headStyle="NORMAL" tailStyle="NORMAL" headfill="0" tailfill="0" headSz="SMALL_SMALL" tailSz="SMALL_SMALL" outlineStyle="NORMAL" alpha="0"/>
  ${p.fillBrushXml}${p.drawTextXml}
  <hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>
  ${ptXml}
  <hp:sz width="${transform.width}" height="${transform.height}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="1" vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
</hp:polygon>`;
  }

  /**
   * Helper: Serializes <hp:pic> with nested imgRect points, imgClip, inMargin, imgDim, and hc:img
   */
  private renderPicXml(p: {
    id: number;
    rotation?: number;
    inline?: boolean;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    binId: string;
    clipLeft: number;
    clipRight: number;
    clipTop: number;
    clipBottom: number;
    dimW: number;
    dimH: number;
    shadow?: CanvasShadow;
    strokeColorHex?: string;
    strokeWidth?: string;
    strokeStyle?: string;
  }): string {
    // imgClip uses signed source coordinates. A nonempty crop can round
    // to one point, especially for small icons. Keep at least one unit.
    const interval = (start: number, end: number, size: number) => {
      const lo = Math.max(-2147483648, Math.min(2147483646, Math.round(start)));
      const hi = Math.min(2147483647, Math.round(end));
      // When both ends round to the same image boundary, keep the
      // remaining unit on the side actually covered by the source window.
      if (start < end && lo === hi && ((lo === 0 && end <= 0) || (lo === size && start < size))) {
        return [lo - 1, hi];
      }
      return [lo, Math.max(hi, lo + 1)];
    };
    const [left, right] = interval(p.clipLeft, p.clipRight, p.dimW);
    const [top, bottom] = interval(p.clipTop, p.clipBottom, p.dimH);
    const transform = shapeRotation(p);
    const safeStrokeColor = cleanHex(p.strokeColorHex, "000000");
    const safeStrokeWidth = /^\d+$/.test(String(p.strokeWidth).trim()) ? String(p.strokeWidth).trim() : "0";
    const safeStrokeStyle = ["NONE", "SOLID", "DASH", "DOT", "DASH_DOT", "DASH_DOT_DOT"].includes(p.strokeStyle || "")
      ? p.strokeStyle!
      : "NONE";

    const shadowXml = p.shadow
      ? `<hp:shadow type="DROP" color="#${cleanHex(p.shadow.color || "000000")}" offsetX="${ptToHwpu(p.shadow.offsetX ?? 2)}" offsetY="${ptToHwpu(p.shadow.offsetY ?? 2)}" alpha="${Math.round((1 - (p.shadow.opacity ?? 0.2)) * 255)}"/>`
      : `<hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>`;

    return `<hp:pic id="${p.id}" zOrder="${p.zOrder}" numberingType="PICTURE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${p.id}" reverse="0">
  <hp:offset x="0" y="0"/>
  <hp:orgSz width="${p.w}" height="${p.h}"/>
  <hp:curSz width="${p.w}" height="${p.h}"/>
  <hp:flip horizontal="0" vertical="0"/>
  ${transform.xml}
  <hp:lineShape color="#${safeStrokeColor}" width="${safeStrokeWidth}" style="${safeStrokeStyle}" endCap="FLAT" headStyle="NORMAL" tailStyle="NORMAL" headfill="0" tailfill="0" headSz="SMALL_SMALL" tailSz="SMALL_SMALL" outlineStyle="NORMAL" alpha="0"/>
  <hp:imgRect>
    <hc:pt0 x="0" y="0"/>
    <hc:pt1 x="${p.w}" y="0"/>
    <hc:pt2 x="${p.w}" y="${p.h}"/>
    <hc:pt3 x="0" y="${p.h}"/>
  </hp:imgRect>
  <hp:imgClip left="${left}" right="${right}" top="${top}" bottom="${bottom}"/>
  <hp:inMargin left="0" right="0" top="0" bottom="0"/>
  <hp:imgDim dimwidth="${p.dimW}" dimheight="${p.dimH}"/>
  <hc:img binaryItemIDRef="${p.binId}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/>
  <hp:effects/>
  ${shadowXml}
  <hp:sz width="${transform.width}" height="${transform.height}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos treatAsChar="${p.inline ? 1 : 0}" affectLSpacing="${p.inline ? 1 : 0}" flowWithText="${p.inline ? 1 : 0}" allowOverlap="${p.inline ? 0 : 1}" holdAnchorAndSO="1" vertRelTo="${p.inline ? "PARA" : "PAPER"}" horzRelTo="${p.inline ? "PARA" : "PAPER"}" vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
</hp:pic>`;
  }

  private renderRunParagraphs(
    para: CanvasTextRun[], paraId: (index: number, count: number, tabs?: CanvasTextRun[]) => number,
    startId: number, characters: CharacterStyles,
    renderPicture: (picture: NonNullable<CanvasTextRun["inlinePicture"]>) => string,
    alignToPicture: boolean, boxes?: CanvasCellLineBox[], markSize?: number
  ): string[] {
    const lines: string[][] = [[]];
    const tabs: CanvasTextRun[][] = [];
    const breakStyles: number[] = [];
    // Word puts the bottom of the image on the text baseline. In Hancom,
    // use the measured line type to lower the text without shifting the image.
    const lowerText = alignToPicture && para.some(r => r.inlinePicture);
    for (const { run, offset } of lineSpans(expandHangulRatios(para), lowerText, boxes)) {
      const charId = characters.id(run, offset);
      if (run.inlinePicture) {
        const pic = renderPicture(run.inlinePicture);
        if (pic) lines[lines.length - 1].push(`<hp:run charPrIDRef="${charId}">${pic}</hp:run>`);
      }
      if (run.listTabWidthPt && run.text.endsWith(" ")) {
        (tabs[lines.length - 1] ??= []).push(run);
        const tab = inlineTabXml(run, run.listTabWidthPt);
        lines[lines.length - 1].push(`<hp:run charPrIDRef="${charId}"><hp:t>${escapeXml(run.text.slice(0, -1))}${tab}</hp:t></hp:run>`);
        continue;
      }
      const parts = run.text.split(/\r\n|\r|\n/);
      for (const [i, part] of parts.entries()) {
        if (i) {
          breakStyles[lines.length - 1] = charId;
          lines.push([]);
          breakStyles[lines.length - 1] = charId;
        }
        if (part) lines[lines.length - 1].push(`<hp:run charPrIDRef="${charId}"><hp:t>${escapeXml(part)}</hp:t></hp:run>`);
      }
    }
    const mark = para.at(-1);
    if (mark?.paragraphMark) breakStyles[lines.length - 1] = characters.id(mark);
    const markId = markSize !== undefined ? characters.id({ text: "", fontSizePt: markSize }) : 0;
    return lines.map((line, i) => {
      const content = line.join("") || `<hp:run charPrIDRef="${breakStyles[i] ?? markId}"><hp:t/></hp:run>`;
      const id = paraId(i, lines.length, tabs[i]);
      return `<hp:p id="${startId + i}" paraPrIDRef="${id}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">${content}</hp:p>`;
    });
  }

  /**
   * Helper: Serializes native KS X 6101 / OWPML <hp:tbl> with rows, cells, margins, spans, and nested paragraphs
   */
  private renderTableXml(p: {
    nested?: boolean;
    id: number;
    zOrder: number;
    x: number;
    y: number;
    w: number;
    h: number;
    tableData: CanvasTableData;
    autoWidths?: Map<CanvasTableData, number[]>;
    renderPicture: (picture: NonNullable<CanvasTextRun["inlinePicture"]>) => string;
    nextId: () => number;
    characters: CharacterStyles;
    getParaPrId: ParagraphId;
    getBorderFillId: (params: BorderFillParams) => number;
  }): string {
    const td = p.tableData;
    const rowCount = td.rowCount || td.cells.length;
    const colCount = td.colCount || (td.cells[0]?.length ?? 0);

    // Compute column widths in HWP units
    const fitted = p.autoWidths?.get(td);
    const colWidthsHwpu = fitted?.slice() ?? (td.colWidthsPt?.length === colCount
      ? td.colWidthsPt.map(ptToHwpu)
      : new Array<number>(colCount).fill(Math.round(p.w / Math.max(1, colCount))));

    // Adjust last column so sum matches exact table width
    const sumW = colWidthsHwpu.reduce((a, b) => a + b, 0);
    const tableWidth = fitted ? sumW : p.w;
    if (sumW !== tableWidth && colWidthsHwpu.length > 0) {
      colWidthsHwpu[colWidthsHwpu.length - 1] += tableWidth - sumW;
    }

    // Compute row heights in HWP units
    const rowHeightsHwpu: number[] = [];
    if (td.rowHeightsPt && td.rowHeightsPt.length === rowCount) {
      for (const rh of td.rowHeightsPt) {
        rowHeightsHwpu.push(ptToHwpu(rh));
      }
    } else {
      for (let r = 0; r < rowCount; r++) {
        const firstCell = td.cells[r]?.[0];
        const rhPt = firstCell?.heightPt || (p.h / (rowCount * 100));
        rowHeightsHwpu.push(ptToHwpu(rhPt));
      }
    }

    const explicitGrid = td.cells.some(row => row.some(c => c.borders));
    const tableBorderFillId = explicitGrid ? 1 : p.getBorderFillId({
      borderColor: "#D0D5DD",
      borderWidthPt: 1,
    });

    const occupied: boolean[][] = Array.from({ length: rowCount }, () => Array(colCount).fill(false));
    const rowsXml: string[] = [];

    for (let r = 0; r < rowCount; r++) {
      const trCells: string[] = [];
      const cellsByColumn = new Map(td.cells[r]?.map((cell, i) => [cell.col ?? i, cell]));
      for (let c = 0; c < colCount; c++) {
        if (occupied[r][c]) {
          // Covered by an earlier spanned cell: MUST be omitted per KS X 6101
          continue;
        }

        const cell = cellsByColumn.get(c) || {
          row: r,
          col: c,
          widthPt: colWidthsHwpu[c] / 100,
          heightPt: rowHeightsHwpu[r] / 100,
          borderWidth: explicitGrid ? 0 : undefined,
          textRuns: [],
        };

        const colSpan = Math.max(1, cell.colSpan || 1);
        const rowSpan = Math.max(1, cell.rowSpan || 1);

        for (let dr = 0; dr < rowSpan; dr++) {
          for (let dc = 0; dc < colSpan; dc++) {
            if (r + dr < rowCount && c + dc < colCount) {
              occupied[r + dr][c + dc] = true;
            }
          }
        }

        let cellWHwpu = 0;
        for (let dc = 0; dc < colSpan && c + dc < colCount; dc++) {
          cellWHwpu += colWidthsHwpu[c + dc];
        }
        let cellHHwpu = 0;
        for (let dr = 0; dr < rowSpan && r + dr < rowCount; dr++) {
          cellHHwpu += rowHeightsHwpu[r + dr];
        }

        const cellBorderFillId = p.getBorderFillId({
          backgroundColor: cell.backgroundColor,
          borders: cell.borders,
          borderColor: cell.borderColor || "#D0D5DD",
          borderWidthPt: cell.borderWidth !== undefined ? cell.borderWidth : 1,
        });

        const parasXml: string[] = [];
        const paragraphs = cell.paragraphs?.length ? cell.paragraphs : [cell.textRuns];
        const pad = cell.innerPaddingPt ?? {};
        const innerWidth = cellWHwpu / 100 - (pad.left ?? 0) - (pad.right ?? 0);
        const innerHeight = cellHHwpu / 100 - (pad.top ?? 0) - (pad.bottom ?? 0);
        const offsets = paragraphs.map((para, index) => {
          const layout = cell.paragraphLayouts?.[index];
          const metrics = layout?.autoLines?.metrics;
          // Do not expand an exact row that already clips this paragraph.
          if (metrics && layout) {
            const required = metrics.totalHeightPt + layout.spaceBeforePt + layout.spaceAfterPt;
            return required <= innerHeight + 0.05 ? metrics.firstLeadingPt : undefined;
          }
          if (layout?.singleLineOffsetPt !== undefined) return layout.singleLineOffsetPt;
          const leading = layout?.wrappedLines?.firstLineLeadingPt;
          const hasPicture = para.some(run => run.inlinePicture);
          const boxes = layout?.wrappedLines?.boxes;
          if (boxes?.length && layout?.lineHeightPt) {
            return layout.lineHeightPt * 0.8 - referenceHeight(boxes) * (hasPicture ? 1 : 0.8);
          }
          if (!hasPicture) return leading;
          return wrappedPictureLeading(para, leading ?? (paragraphs.length === 1 ? cell.firstLineLeadingPt : undefined), layout);
        });
        // An empty line advances by its own height without resetting the previous
        // baseline. At the end Hancom counts the mark itself in vertical alignment.
        for (const [i, para] of paragraphs.entries()) {
          const layout = cell.paragraphLayouts?.[i];
          if (para.length || !layout?.lineHeightRule) continue;
          const height = cellLineHeight(cell, i);
          if (!height) continue;
          const previous = i === 0 ? 0 : offsets[i - 1];
          offsets[i] = i > 0 && i === paragraphs.length - 1 && previous !== undefined
            ? Math.min(0, height - (layout.fontSizePt ?? 10)) : previous;
        }
        let rounding = 0;
        for (const [index, para] of paragraphs.entries()) {
          const layout = cell.paragraphLayouts?.[index];
          if (layout?.nestedTable) {
            const tableData = layout.nestedTable;
            const heights = tableData.rowHeightsPt;
            if (!heights || heights.length !== tableData.rowCount) {
              throw new Error("[CONTENT_LOSS] A nested table is missing its measured row heights.");
            }
            const nestedXml = this.renderTableXml({
              ...p, tableData, nested: true, id: p.nextId(), x: 0, y: 0,
              w: tableData.colWidthsPt.reduce((n, w) => n + ptToHwpu(w), 0),
              h: heights.reduce((n, h) => n + ptToHwpu(h), 0),
            });
            // The inline object's height already includes its rows. Applying
            // the default 160% line pitch adds 60% of the table below it.
            const tableParagraph = p.getParaPrId("left", undefined, "auto", 100);
            parasXml.push(`<hp:p id="${parasXml.length}" paraPrIDRef="${tableParagraph}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">${nestedXml}</hp:run></hp:p>`);
            rounding = 0;
            continue;
          }
          const spacing = layout ?? para.find(run => run.lineHeightPt || run.lineHeightRule || run.lineHeightPct);
          const adjusted = cellSpacing(cell, offsets, index);
          const metrics = offsets[index] === undefined ? undefined : layout?.autoLines?.metrics;
          // Carry only the fractional part lost when serializing the signed
          // offset between consecutive measured picture paragraphs.
          if (metrics && (metrics.nextBeforePt !== undefined || rounding)) {
            const before = adjusted.before + rounding;
            adjusted.before = ptToHwpu(before) / 100;
            rounding = before - adjusted.before;
          } else {
            rounding = 0;
          }
          const maxFs = para.reduce((max, run) => Math.max(max, textFontSize(run)), 10);
          const paraId = (line: number, count: number, tabs?: CanvasTextRun[]) => p.getParaPrId(
            layout?.align ?? cell.align ?? "left", adjusted.height ?? spacing?.lineHeightPt,
            metrics && spacing?.lineHeightRule === "atLeast" ? "auto" : spacing?.lineHeightRule,
            metrics?.spacingPct[line] ?? spacing?.lineHeightPct,
            para.length ? maxFs : layout?.fontSizePt, line === 0 ? adjusted.before : metrics?.beforePt?.[line],
            line === count - 1 ? layout?.spaceAfterPt : 0, layout?.paragraphIndent, line > 0,
            { gapPt: metrics?.wrappedGapsPt?.[line] ?? metrics?.gapPt,
              breakBeforePicture: metrics?.breakBeforePicture,
              breakHangulWords: layout?.breakHangulWords }, tabs);
          p.characters.calibri.observe(para, innerWidth, layout?.paragraphIndent);
          parasXml.push(...this.renderRunParagraphs(para, paraId, parasXml.length, p.characters, p.renderPicture,
            offsets[index] !== undefined, layout?.wrappedLines?.boxes, para.length ? undefined : layout?.fontSizePt));
        }

        const vertAlignAttr =
          cell.verticalAlign === "center" ? "CENTER" : cell.verticalAlign === "bottom" ? "BOTTOM" : "TOP";
        const cellId = p.nextId();
        const isHeader = r < (td.headerRowCount ?? 1) ? "1" : "0";
        // Leading belongs inside the first line. Do not add it to row height or repeat it on hard breaks.
        const top = (pad.top ?? 0) + (offsets[0] ?? cell.firstLineLeadingPt ?? 0);
        const bottom = (pad.bottom ?? 0) + cellTrailingSpace(cell, cellHHwpu / 100, offsets);
        const hasPadding = cell.innerPaddingPt !== undefined || top > 0 || bottom > 0;
        const marginXml = hasPadding ? `<hp:cellMargin left="${cellMarginUnits(pad.left ?? 0)}" right="${cellMarginUnits(pad.right ?? 0)}" top="${cellMarginUnits(top)}" bottom="${cellMarginUnits(bottom)}"/>` : "";

        trCells.push(`    <hp:tc id="${cellId}" name="" header="${isHeader}" hasMargin="${hasPadding ? 1 : 0}" protect="0" editable="1" dirty="0" borderFillIDRef="${cellBorderFillId}">
      <hp:cellAddr colAddr="${c}" rowAddr="${r}"/>
      <hp:cellSpan colSpan="${colSpan}" rowSpan="${rowSpan}"/>
      <hp:cellSz width="${cellWHwpu}" height="${cellHHwpu}"/>${marginXml}
      <hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="${vertAlignAttr}" linkListIDRef="0" linkListNextIDRef="0" textWidth="${cellWHwpu}" textHeight="0" hasTextRef="0" hasNumRef="0">
        ${parasXml.join("\n        ")}
      </hp:subList>
    </hp:tc>`);
      }

      rowsXml.push(`  <hp:tr>
${trCells.join("\n")}
  </hp:tr>`);
    }

    return `<hp:tbl id="${p.id}" instid="${p.id}" zOrder="${p.zOrder}" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="${td.headerRowCount === 0 ? "0" : "1"}" rowCnt="${rowCount}" colCnt="${colCount}" cellSpacing="0" borderFillIDRef="${tableBorderFillId}">
  <hp:sz width="${tableWidth}" height="${p.h}" widthRelTo="ABSOLUTE" heightRelTo="ABSOLUTE" protect="0"/>
  <hp:pos ${p.nested ? 'treatAsChar="1" affectLSpacing="1" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA"' : 'treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="1" vertRelTo="PAPER" horzRelTo="PAPER"'} vertAlign="TOP" horzAlign="LEFT" vertOffset="${p.y}" horzOffset="${p.x}"/>
  <hp:outMargin left="0" right="0" top="0" bottom="0"/>
  <hp:inMargin left="0" right="0" top="0" bottom="0"/>
${rowsXml.join("\n")}
</hp:tbl>`;
  }
}

