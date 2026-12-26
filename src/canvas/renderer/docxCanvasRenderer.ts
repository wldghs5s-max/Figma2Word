import { resolveEastAsiaFont, wordLayoutProjection } from "../utils/scriptFonts.js";
import JSZip from "jszip";
import { writeXmlPart } from "./xmlPart.js";
import { wordNestedTable } from "./wordNestedTable.js";
import { wordEquation } from "./wordEquation.js";
import { equationText } from "../utils/equation.js";
import { lineEndpoints } from "../geometry/lineGeometry.js";
import { strokePathBounds } from "../geometry/strokePathBounds.js";
import { tableCaptionSuffix, tableGridSuffix, wordTableId } from "../geometry/vmlTableGrid.js";
import { lineHeightSuffix } from "../geometry/vmlLineHeight.js";
import { needsBorderLines, tableEdges } from "../geometry/tableEdges.js";
import { CalibriFallback } from "./calibriFallback.js";
import { wordParagraphTitle, wordShapeParagraphs, wordContentWidth, wordWidthAllowance, wordWidthSuffix } from "../utils/wordParagraph.js";
import { autoFitHint, fontSizeHint } from "../utils/wordFontSize.js";
import { imageDimensions, imageFormat } from "../utils/imageMetadata.js";
import { inlineParagraphs, renderPageRuns, textFontSize } from "./inlineParagraphs.js";
import {
  CanvasDocument,
  CanvasPage,
  CanvasElement,
  CanvasImageCrop,
  CanvasTextRun,
  CanvasTableCell,
  CanvasTableData,
  CanvasCellParagraph,
  CanvasResource,
  CanvasBounds,
  canvasRotationDegrees,
  inlineParagraphId,
  ptToHwpu,
  ptToTwip,
  twipToPt,
} from "../types.js";

export interface DocxCanvasRendererOptions {
  creator?: string;
}

// Keep the familiar numeric id and Word edit markers wherever possible.
// A table expands into an unbounded number of rectangles. Its preferred
// numbers can overlap the next element or another table on the same page.
function pageShapeIds(page: number, firstSpare: number) {
  const used = new Set<string>();
  let spare = firstSpare;
  return (index: number, suffix = "") => {
    let id = `s_${page}_${index}${suffix}`;
    while (used.has(id)) id = `s_${page}_${spare++}${suffix}`;
    used.add(id);
    return id;
  };
}

/** Word stores the amount removed at each edge. Round opposing edges
 * together so that a narrow visible strip survives even in 16.16 VML. */
function wordCropUnits(crop: CanvasImageCrop, units: 65536 | 100000) {
  const amount = (n: number) => Math.max(-2147483648, Math.min(2147483647, Math.round(n * units)));
  const axis = (a: number, b: number) => {
    let start = amount(a), end = amount(b);
    // A signed window may lie entirely outside the image. Only repair
    // reversed or empty input, keeping one unit at the requested start.
    if (a + b >= 1) {
      start = Math.max(units - 2147483648, start);
      end = units - 1 - start;
    } else if (start + end >= units) {
      // Relax the edge that rounded farther into the image.
      if (start - a * units > end - b * units) start = units - 1 - end;
      else end = units - 1 - start;
    }
    return [start, end];
  };
  const [left, right] = axis(crop.left, crop.right);
  const [top, bottom] = axis(crop.top, crop.bottom);
  return { left, right, top, bottom };
}

function inlinePictureXml(picture: NonNullable<CanvasTextRun["inlinePicture"]>, relation: string, id: number): string {
  const cx = Math.max(1, Math.round(picture.widthPt * 12700));
  const cy = Math.max(1, Math.round(picture.heightPt * 12700));
  const crop = picture.crop && wordCropUnits(picture.crop, 100000);
  const srcRect = crop ? `<a:srcRect l="${crop.left}" t="${crop.top}" r="${crop.right}" b="${crop.bottom}"/>` : "";
  return `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">
    <wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}"/>
    <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
    <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <pic:nvPicPr><pic:cNvPr id="0" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>
      <pic:blipFill><a:blip r:embed="${escapeXml(relation)}"/>${srcRect}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>
      <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
    </pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
}

/** Avoid rounding a Word row twice across a half-unit boundary on reimport. */
function verticalPoint(value: number, preserveRow: boolean): string {
  const normal = value.toFixed(3);
  if (!preserveRow || ptToHwpu(Number(normal)) === ptToHwpu(value)) return normal;
  return String(value);
}

/** Canvas measures the left margin from the outermost line. Word uses the following lines. */
function paragraphIndentXml(indent: CanvasElement["paragraphIndent"], runs: CanvasTextRun[]) {
  const ruler = runs.find(r => r.listTabWidthPt && r.wordTabStopsPt);
  const points = ruler?.wordTabStopsPt ?? runs.flatMap(r => !r.wordPositionTab && r.tabStopPt && r.listTabWidthPt ? [r.tabStopPt] : []);
  const first = ptToTwip(indent?.firstLinePt ?? 0);
  const left = ptToTwip(indent?.leftPt ?? 0) + Math.max(0, -first);
  const positions = new Map(points.map((pt, i) => [ptToTwip(pt) + left, ruler?.wordTabFormats?.[i]]));
  // Word resolves w:ptab against the page even inside positioned VML
  // boxes. Use an explicit, box-local tab stop for the measured anchor.
  for (const r of runs) {
    if (r.wordPositionTab && r.tabStopPt !== undefined && r.listTabWidthPt) {
      positions.set(ptToTwip(r.tabStopPt) + left, r.wordPositionTab);
    }
  }
  const stops = positions.size ? "<w:tabs>" + [...positions].sort(([a], [b]) => a - b)
    .map(([pos, fmt]) => {
      const leader = fmt?.leader ? ' w:leader="' + escapeXml(fmt.leader) + '"' : "";
      return '<w:tab w:val="' + escapeXml(fmt?.alignment ?? "left") + '" w:pos="' + pos + '"' + leader + '/>';
    }).join("") + "</w:tabs>" : "";
  if (!indent) return stops;
  const right = ptToTwip(indent.rightPt);
  if (!left && !right && !first) return stops;
  const offset = first < 0 ? `w:hanging="${-first}"` : `w:firstLine="${first}"`;
  const stop = first < 0 && !ruler && runs.some(r => r.listTabWidthPt) ? `<w:tabs><w:tab w:val="left" w:pos="${left}"/></w:tabs>` : stops;
  return `${stop}<w:ind w:left="${left}" w:right="${right}" ${offset}/>`;
}

function restoredWordHeight(line?: Pick<CanvasTextRun, "lineHeightPt" | "lineHeightRule" | "wordLineHeight">) {
  if (line?.lineHeightRule === "exact" && line.wordLineHeight?.heightPt === line.lineHeightPt) {
    return line.wordLineHeight;
  }
}

function cellSpacingXml(layout: CanvasCellParagraph) {
  const rule = layout.lineHeightPt ? restoredWordHeight(layout)?.rule ?? layout.lineHeightRule ?? "exact" : "auto";
  const line = rule === "auto" ? Math.round((layout.lineHeightPct ?? 120) * 2) : ptToTwip(layout.lineHeightPt!);
  return `<w:spacing w:before="${ptToTwip(layout.spaceBeforePt)}" w:after="${ptToTwip(layout.spaceAfterPt)}" w:line="${line}" w:lineRule="${rule}"/>`;
}

const defaultHalfPoints = 20;

function runFontsXml(run: CanvasTextRun, fromFigma: boolean) {
  // Word layout and HWPX use the run's primary face for an omitted
  // East Asian slot. Only Figma text uses the substitute and its fit.
  const { ascii, eastAsia } = resolveEastAsiaFont(run.fontFamily);
  const high = run.highAnsiFontFamily || ascii;
  const east = run.eastAsiaFontFamily || (fromFigma ? eastAsia : ascii);
  const cs = run.paragraphMark ? "" : ' w:cs="' + escapeXml(ascii) + '"';
  return '<w:rFonts w:ascii="' + escapeXml(ascii) + '" w:hAnsi="' + escapeXml(high) +
    '" w:eastAsia="' + escapeXml(east) + '"' + cs + '/>';
}

function paragraphMarkXml(runs: CanvasTextRun[], layout?: CanvasCellParagraph) {
  const defaultSizePt = layout?.fontSizePt;
  let mark = runs.at(-1);
  if (!mark?.paragraphMark && layout?.pictureFonts) {
    mark = { ...layout.pictureFonts, fontSizePt: defaultSizePt, text: "", paragraphMark: true };
  }
  if (!mark?.paragraphMark) {
    if (!defaultSizePt) return "";
    // A terminal break supplies both the size and script fonts of an unmarked blank line.
    if (!mark || !/[\r\n]$/.test(mark.text)) {
      return '<w:rPr><w:sz w:val="' + Math.round(defaultSizePt * 2) + '"/></w:rPr>';
    }
    mark = { ...mark, text: "", paragraphMark: true };
  }
  return '<w:rPr>' + runFontsXml(mark, false) + '<w:sz w:val="' +
    Math.round((mark.fontSizePt ?? 10) * 2) + '"/></w:rPr>';
}

function implicitFont(run: CanvasTextRun) {
  return !!run.wordImplicitFont && run.fontFamily === run.wordImplicitFont &&
    !run.eastAsiaFontFamily && !run.highAnsiFontFamily;
}

function wordRunXml(
  run: CanvasTextRun, imageRelMap: Map<string, string>, nextDrawingId: () => number,
  { isTableCell = false, textScalePct = 100, fromFigma = false, inheritFonts = false } = {}
) {
  if (run.paragraphMark) return "";
  if (run.equation && run.text === equationText(run.equation)) return wordEquation(run.equation, escapeXml);
  const fontSizeHalfPt = Math.round((run.fontSizePt || 10) * 2);
  const colorHex = cleanHex(run.color, "000000");

  const boldXml = (run.fontWeight || 400) >= 600 ? "<w:b/>" : "";
  const italicXml = run.italic ? "<w:i/>" : "";
  const uXml = run.underline ? '<w:u w:val="single"/>' : "";
  const strikeXml = run.strike ? "<w:strike/>" : "";
  const letterSpacingTwips =
    typeof run.letterSpacingPt === "number" && run.letterSpacingPt !== 0
      ? ptToTwip(run.letterSpacingPt)
      : 0;
  const letterSpacingXml =
    letterSpacingTwips !== 0 ? `<w:spacing w:val="${letterSpacingTwips}"/>` : "";
  // Cells default to zero on import. Preserve an explicit reset in body text.
  const kernXml = run.kerningMinPt !== undefined && (run.kerningMinPt > 0 || !isTableCell)
    ? `<w:kern w:val="${Math.round(run.kerningMinPt * 2)}"/>`
    : "";
  const fit = textScalePct < 100 && doesRunNeedEastAsiaScale(run);
  const scale = run.textScalePct ?? (fit ? textScalePct : run.wordFitScalePct);
  const textScaleXml = scale === undefined ? "" :
    '<w:w w:val="' + scale + '"' + (run.textScalePct === undefined ? autoFitHint(scale) : "") + '/>';

  const tab = !!run.listTabWidthPt && run.text.endsWith(" ");
  const lines = (tab ? run.text.slice(0, -1) : run.text).split(/\r\n|\r|\n/);
  const textParts = lines.map(line => line.split(/([\u2011\u00ad])/u).map(part =>
    part === "\u2011" ? "<w:noBreakHyphen/>" : part === "\u00ad" ? "<w:softHyphen/>" :
    part || !line ? `<w:t xml:space="preserve">${escapeXml(part)}</w:t>` : ""
  ).join(""));
  const picture = run.inlinePicture;
  const relationship = picture && imageRelMap.get(picture.imageRef);
  const drawing = picture && relationship ? inlinePictureXml(picture, relationship, nextDrawingId()) : "";
  // A bare drawing inherits the document defaults. Serializing the text
  // fallback fonts here would turn them into overrides on the next import.
  if (drawing && !run.text && !run.fontFamily && !run.highAnsiFontFamily && !run.eastAsiaFontFamily &&
      fontSizeHalfPt === defaultHalfPoints && !run.color && !boldXml && !italicXml && !uXml &&
      !strikeXml && !letterSpacingXml && !textScaleXml && !kernXml) {
    return `<w:r>
  ${drawing}
</w:r>`;
  }
  const symbol = run.wordSymbol;
  const content = symbol && symbol.text === run.text && /^[0-9A-F]{4}$/.test(symbol.code)
    ? `<w:sym w:font="${escapeXml(symbol.font)}" w:char="${symbol.code}"/>`
    : textParts.join("<w:br/>");
  const textXml = drawing + (run.text || !drawing ? content : "") + (tab ? "<w:tab/>" : "");

  return `<w:r>
  <w:rPr>
    ${inheritFonts && implicitFont(run) ? "" : runFontsXml(run, fromFigma)}
    <w:sz w:val="${fontSizeHalfPt}"${run.fontSizePt ? fontSizeHint(run.fontSizePt) : ""}/>
    <w:szCs w:val="${fontSizeHalfPt}"/>
    <w:color w:val="${colorHex}"/>
    ${letterSpacingXml}${kernXml}
    ${textScaleXml}
    ${boldXml}
    ${italicXml}
    ${uXml}
    ${strikeXml}
  </w:rPr>
  ${textXml}
</w:r>`;
}

/** Let Word move following paragraphs on edit. Fall back as a unit if
 * the canvas no longer matches the measured body (e.g. an added shape). */
// Word can expand tiny grid hints, but a row whose margins alone exceed
// the printable width can spill cells off the page or generate extra pages.
function fitsWordMargins(table: CanvasTableData, width: number) {
  return table.cells.every(row => row.reduce((total, c) => total +
    (c.innerPaddingPt?.left ?? 0) + (c.innerPaddingPt?.right ?? 0), 0) < width);
}

function wordBodyXml(page: CanvasPage, images: Map<string, string>) {
  // A failed attempt must not consume ids from the absolute-positioned export.
  let drawingId = 0;
  const nextDrawingId = () => ++drawingId;
  const cellParagraph = (runs: CanvasTextRun[], layout?: CanvasCellParagraph): string => {
    if (layout?.nestedTable) return wordNestedTable(layout.nestedTable, cellParagraph);
    const align = layout?.align === "justify" ? "both" : layout?.align ?? "left";
    return "<w:p><w:pPr>" + (layout?.breakHangulWords ? '<w:wordWrap w:val="0"/>' : "") +
      (layout ? cellSpacingXml(layout) : "") + paragraphIndentXml(layout?.paragraphIndent, runs) +
      '<w:jc w:val="' + align + '"/>' + paragraphMarkXml(runs, layout) + "</w:pPr>" +
      runs.map(run => wordRunXml(run, images, nextDrawingId, { isTableCell: true })).join("") + "</w:p>";
  };
  const standalone = page.wordTableBody;
  if (standalone && !page.backgroundColor && page.elements.length === 1) {
    const e = page.elements[0];
    const m = standalone.marginsPt;
    if (e.id === standalone.id && e.tableData && !e.rotation && !e.wordStory &&
        fitsWordMargins(e.tableData, page.bounds.width - m.left - m.right) &&
        Math.abs(e.bounds.x - m.left) < 0.01 && Math.abs(e.bounds.y - standalone.bounds.y) < 0.01 &&
        Math.abs(e.bounds.height - standalone.bounds.height) < 0.01 && Object.values(m).every(v => v >= 0) &&
        Math.abs(e.tableData.colWidthsPt.reduce((a, b) => a + b, 0) - e.bounds.width) < 0.01 &&
        e.bounds.y + e.bounds.height <= page.bounds.height - m.bottom + 0.01) {
      return {
        content: wordNestedTable(e.tableData, cellParagraph),
        compatibilityMode: standalone.compatibilityMode,
        margins: `w:top="${ptToTwip(m.top)}" w:right="${ptToTwip(m.right)}" w:bottom="${ptToTwip(m.bottom)}" w:left="${ptToTwip(m.left)}"`,
      };
    }
  }
  const body = page.wordBody;
  if (!body || page.backgroundColor) return;
  // VML imports can carry optional style keys with undefined values.
  if (page.elements.some(e => e.rotation || e.innerPaddingPt || (e.type !== "table" && Object.values(e.style).some(v => v !== undefined)) ||
      (e.verticalAlign && e.verticalAlign !== "top") ||
      (e.type === "image" && (!e.imageRef || !images.has(e.imageRef))))) return;
  const elements = [...inlineParagraphs(page.elements)];
  const tables = body.tables ?? [];
  const inheritFonts = !tables.length && elements.every(e => e.type === "text" && !e.inlineRow &&
    !e.textRuns?.some(r => r.inlinePicture)) && elements.some(e => e.textRuns?.some(implicitFont));
  if (elements.length !== body.paragraphs.length + tables.length) return;
  const m = body.marginsPt;
  const width = page.bounds.width - m.left - m.right;
  let y = m.top;
  const content: string[] = [];
  const toggle = (name: string, value?: boolean) => value === undefined ? "" : `<w:${name} w:val="${value ? 1 : 0}"/>`;
  let tableIndex = 0, paragraphIndex = 0, after = 0;
  for (const [i, e] of elements.entries()) {
    const table = tables[tableIndex];
    if (table?.index === i) {
      y += after;
      if (e.id !== table.id || e.type !== "table" || !e.tableData || e.wordStory ||
          !fitsWordMargins(e.tableData, width) ||
          Math.abs(e.bounds.x - m.left) > 0.01 || Math.abs(e.bounds.y - y - table.abovePt) > 0.01 ||
          Math.abs(e.bounds.x - table.bounds.x) > 0.01 || Math.abs(e.bounds.y - table.bounds.y) > 0.01 ||
          Math.abs(e.bounds.height - table.bounds.height) > 0.01 || Math.abs(e.bounds.width - table.bounds.width) > 0.01 ||
          Math.abs(e.tableData.colWidthsPt.reduce((a, b) => a + b, 0) - e.bounds.width) > 0.01) return;
      content.push(wordNestedTable(e.tableData, cellParagraph));
      y += table.extentPt;
      tableIndex++;
      after = 0;
      continue;
    }
    const p = body.paragraphs[paragraphIndex++];
    if (!p) return;
    const runs = e.textRuns;
    if (e.type !== "text" || (inlineParagraphId(e) ?? e.id) !== p.id || !runs?.length ||
        (e.paragraphIndent?.firstLinePt ?? 0) !== p.indent.firstLinePt ||
        runs.some(r => r.inlinePicture && !images.has(r.inlinePicture.imageRef))) return;
    y += Math.max(p.spaceBeforePt, after);
    after = p.spaceAfterPt;
    if (Math.abs(e.bounds.y - y) > 0.01 || Math.abs(e.bounds.x - m.left - p.indent.leftPt) > 0.01 ||
        Math.abs(e.bounds.width - width + p.indent.leftPt + p.indent.rightPt) > 0.01) return;
    y += e.bounds.height;
    const run = runs.find(r => r.lineHeightRule);
    const rule = run?.lineHeightRule;
    if (!run || (rule !== "auto" && rule !== "exact")) return;
    const line = rule === "auto" ? Math.round((run.lineHeightPct ?? 120) * 2) : ptToTwip(run.lineHeightPt ?? 0);
    if (!Number.isFinite(line) || line <= 0) return;
    const align = e.paragraphAlign ?? "left";
    content.push(`<w:p><w:pPr>
      ${toggle("keepNext", p.keepNext)}${toggle("keepLines", p.keepLines)}${toggle("widowControl", p.widowControl)}
      ${toggle("wordWrap", p.wordWrap)}<w:autoSpaceDE w:val="0"/><w:autoSpaceDN w:val="0"/>
      <w:spacing w:before="${ptToTwip(p.spaceBeforePt)}" w:after="${ptToTwip(p.spaceAfterPt)}" w:line="${line}" w:lineRule="${rule}"/>
      ${paragraphIndentXml(p.indent, runs)}<w:jc w:val="${align === "justify" ? "both" : align}"/>
    ${paragraphMarkXml(runs)}</w:pPr>${runs.map(r => wordRunXml(r, images, nextDrawingId, { inheritFonts })).join("")}</w:p>`);
  }
  if (y > page.bounds.height - m.bottom + 0.01) return;
  return {
    content: content.join("\n"),
    inheritFonts,
    compatibilityMode: body.compatibilityMode,
    margins: `w:top="${ptToTwip(m.top)}" w:right="${ptToTwip(m.right)}" w:bottom="${ptToTwip(m.bottom)}" w:left="${ptToTwip(m.left)}"`,
  };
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

export { resolveEastAsiaFont };

const EAST_ASIAN_CHAR_REGEX = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3\u4E00-\u9FFF]/;

/**
 * Returns true when `resolveEastAsiaFont` maps East Asian text to a substituted font
 * rather than preserving the declared Figma font family verbatim.
 */
export function isEastAsiaFontSubstituted(fontFamily?: string): boolean {
  const { eastAsia } = resolveEastAsiaFont(fontFamily);
  if (!fontFamily || !fontFamily.trim()) return true;
  return eastAsia !== fontFamily.trim();
}

/**
 * Returns true when an individual run contains East Asian characters whose rendered
 * `w:eastAsia` font undergoes fallback substitution in Word.
 */
export function doesRunNeedEastAsiaScale(run: { text?: string; fontFamily?: string; eastAsiaFontFamily?: string }): boolean {
  return Boolean(
    run.text && !run.eastAsiaFontFamily &&
      EAST_ASIAN_CHAR_REGEX.test(run.text) &&
      isEastAsiaFontSubstituted(run.fontFamily)
  );
}

/**
 * Estimates single-line rendered width (in pt) under Windows Malgun Gothic fallback metrics
 * at the exact half-point quantized font size emitted to Word XML.
 */
export function estimateWordMalgunLineWidthPt(
  runs: Array<{ text: string; fontSizeHalfPt: number; fontWeight?: number; letterSpacingPt?: number }>
): number {
  let widthPt = 0;
  for (const run of wordLayoutProjection(runs)?.runs ?? runs) {
    if (!run.text) continue;
    const fsPt = run.fontSizeHalfPt / 2;
    const isBold = (run.fontWeight || 400) >= 600;
    const lsPt = run.letterSpacingPt || 0;
    for (const ch of run.text) {
      const code = ch.codePointAt(0)!;
      let em = 0.65;
      if (
        /\p{Extended_Pictographic}/u.test(ch) ||
        (code >= 0x1100 && code <= 0x11ff) ||
        (code >= 0x3130 && code <= 0x318f) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0x4e00 && code <= 0x9fff)
      ) {
        em = 1.0;
      } else if (ch === " ") {
        em = 0.352;
      } else if (code >= 48 && code <= 57) {
        em = isBold ? 0.579 : 0.551;
      } else if (ch === ">" || ch === "<" || ch === "~" || ch === "+" || ch === "=") {
        em = isBold ? 0.719 : 0.701;
      } else if (ch === "%") {
        em = isBold ? 0.876 : 0.836;
      } else if (ch === "›" || ch === "‹" || ch === "(" || ch === ")" || ch === "[" || ch === "]") {
        em = isBold ? 0.358 : 0.315;
      } else if (ch === "/" || ch === "-") {
        em = isBold ? 0.43 : 0.40;
      } else if (ch === "·" || ch === "." || ch === "," || ch === ":" || ch === ";" || ch === "!" || ch === "|") {
        em = isBold ? 0.262 : 0.219;
      } else if (code >= 65 && code <= 90) {
        em = ch === "M" || ch === "W" ? 0.92 : isBold ? 0.70 : 0.67;
      } else if (code >= 97 && code <= 122) {
        em = isBold ? 0.55 : 0.53;
      } else if (code > 0x2000) {
        em = 0.95;
      }
      widthPt += fsPt * em + lsPt;
    }
  }
  return widthPt;
}

/**
 * Computes an OpenXML horizontal glyph scale percentage (<w:w w:val="..."/>) in [85..100]
 * when CJK font substitution (e.g. Inter -> 맑은 고딕) and half-point rounding cause a
 * single-line label or tight cell to overflow its Figma bounding width.
 */
export function computeEastAsiaTextScalePct(
  elem: CanvasElement,
  isSingleLine: boolean,
  hasHardNewline: boolean,
  hasStroke: boolean,
  isTableCell: boolean
): number {
  const runs = elem.textRuns;
  if (!runs || runs.length === 0 || elem.bounds.width <= 0) return 100;
  if (runs.some(r => r.textScalePct !== undefined)) return 100;

  // Exclude explicit newlines unconditionally, including WIDTH_AND_HEIGHT text boxes.
  if (hasHardNewline) return 100;

  // Only scale when at least one run has East Asian glyphs whose font actually substitutes.
  if (!runs.some(doesRunNeedEastAsiaScale)) return 100;

  const isAutoWidth = elem.textAutoResize === "WIDTH_AND_HEIGHT" && elem.singleLine !== false;
  const isEligible = isAutoWidth || isSingleLine;
  if (!isEligible) return 100;

  const pad = elem.innerPaddingPt || {};
  const padLeft = pad.left ?? 0;
  const padRight = pad.right ?? 0;
  const borderConsume = isTableCell && hasStroke ? (elem.style?.strokeWidth || 1) + 1.0 : 0;
  const availW = Math.max(1, elem.bounds.width - padLeft - padRight - borderConsume);

  type MeasuredRun = { text: string; fontSizeHalfPt: number; fontWeight?: number; letterSpacingPt?: number };
  const allLineRuns: MeasuredRun[] = [];
  const scalableLineRuns: MeasuredRun[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const entry: MeasuredRun = {
      text: r.text,
      fontSizeHalfPt: Math.round((r.fontSizePt || 10) * 2),
      fontWeight: r.fontWeight,
      letterSpacingPt: r.letterSpacingPt,
    };
    allLineRuns.push(entry);
    if (doesRunNeedEastAsiaScale(r)) {
      scalableLineRuns.push(entry);
    }
  }

  const totalLineW = estimateWordMalgunLineWidthPt(allLineRuns);
  if (totalLineW <= availW + 0.15) return 100;

  // Preserve intentional auto-wrapped multi-line fixed-width paragraphs/cells
  if (!isAutoWidth && totalLineW > availW * 1.25) return 100;

  const scalableLineW = estimateWordMalgunLineWidthPt(scalableLineRuns);
  if (scalableLineW <= 0) return 100;
  const fixedLineW = Math.max(0, totalLineW - scalableLineW);
  const targetScale = (availW - fixedLineW) / scalableLineW;

  return Math.max(85, Math.min(99, Math.floor(targetScale * 100)));
}

/**
 * Build a VML path for an ellipse clipped by a rectangle boundary,
 * preserving the exact original curvature and center of the ellipse without squishing.
 * Uses true cubic Bézier curves (`c` commands) for arcs and straight cut lines (`l` commands) for clipped edges.
 */
export function buildClippedEllipsePath(
  origBounds: CanvasBounds,
  clipBounds: CanvasBounds
): { coordsize: string; path: string; bounds: CanvasBounds } {
  const minX = Math.max(origBounds.x, clipBounds.x);
  const minY = Math.max(origBounds.y, clipBounds.y);
  const maxX = Math.min(origBounds.x + origBounds.width, clipBounds.x + clipBounds.width);
  const maxY = Math.min(origBounds.y + origBounds.height, clipBounds.y + clipBounds.height);
  const visW = Math.max(0.1, maxX - minX);
  const visH = Math.max(0.1, maxY - minY);

  const cx = origBounds.x + origBounds.width / 2;
  const cy = origBounds.y + origBounds.height / 2;
  const rx = origBounds.width / 2;
  const ry = origBounds.height / 2;

  const angles: number[] = [];
  const N = 16;
  for (let i = 0; i < N; i++) {
    angles.push((i * 2 * Math.PI) / N);
  }

  // Exact intersections with boundary lines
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
  const uniqueAngles: number[] = [];
  for (let i = 0; i < angles.length; i++) {
    if (i === 0 || angles[i] - angles[i - 1] > 1e-5) {
      uniqueAngles.push(angles[i]);
    }
  }

  function toClampedCoord(px: number, py: number): { x: number; y: number } {
    const cxClamped = Math.min(maxX, Math.max(minX, px));
    const cyClamped = Math.min(maxY, Math.max(minY, py));
    return {
      x: Math.round(((cxClamped - minX) / visW) * 1000),
      y: Math.round(((cyClamped - minY) / visH) * 1000),
    };
  }

  function toLocalCoord(px: number, py: number): { x: number; y: number } {
    return {
      x: Math.round(((px - minX) / visW) * 1000),
      y: Math.round(((py - minY) / visH) * 1000),
    };
  }

  function isInside(px: number, py: number): boolean {
    return px >= minX - 1e-3 && px <= maxX + 1e-3 && py >= minY - 1e-3 && py <= maxY + 1e-3;
  }

  type PathCmd =
    | { type: "m"; x: number; y: number }
    | { type: "l"; x: number; y: number }
    | { type: "c"; x1: number; y1: number; x2: number; y2: number; x: number; y: number };

  const commands: PathCmd[] = [];
  const startPt = toClampedCoord(cx + rx * Math.cos(uniqueAngles[0]), cy + ry * Math.sin(uniqueAngles[0]));
  commands.push({ type: "m", x: startPt.x, y: startPt.y });

  for (let i = 0; i < uniqueAngles.length; i++) {
    const a0 = uniqueAngles[i];
    const a1 = i === uniqueAngles.length - 1 ? uniqueAngles[0] + 2 * Math.PI : uniqueAngles[i + 1];
    const delta = a1 - a0;
    if (delta < 1e-5) continue;

    const midA = (a0 + a1) / 2;
    const midX = cx + rx * Math.cos(midA);
    const midY = cy + ry * Math.sin(midA);

    const p0x = cx + rx * Math.cos(a0);
    const p0y = cy + ry * Math.sin(a0);
    const p1x = cx + rx * Math.cos(a1);
    const p1y = cy + ry * Math.sin(a1);

    const segInside = isInside(midX, midY) || (isInside(p0x, p0y) && isInside(p1x, p1y));

    if (segInside) {
      const k = (4 / 3) * Math.tan(delta / 4);
      const cp1x = p0x + k * (-rx * Math.sin(a0));
      const cp1y = p0y + k * (ry * Math.cos(a0));
      const cp2x = p1x - k * (-rx * Math.sin(a1));
      const cp2y = p1y - k * (ry * Math.cos(a1));

      // Control points preserve true tangent without artificial clamping
      const lcp1 = toLocalCoord(cp1x, cp1y);
      const lcp2 = toLocalCoord(cp2x, cp2y);
      const lp1 = toClampedCoord(p1x, p1y);

      commands.push({
        type: "c",
        x1: lcp1.x,
        y1: lcp1.y,
        x2: lcp2.x,
        y2: lcp2.y,
        x: lp1.x,
        y: lp1.y,
      });
    } else {
      const lp1 = toClampedCoord(p1x, p1y);
      const lastCmd = commands[commands.length - 1];
      const lastX = lastCmd.x;
      const lastY = lastCmd.y;
      if (lp1.x !== lastX || lp1.y !== lastY) {
        if (lastCmd.type === "l" && commands.length >= 2) {
          const prevCmd = commands[commands.length - 2];
          const onEdgeX =
            (prevCmd.x === 0 && lastCmd.x === 0 && lp1.x === 0) ||
            (prevCmd.x === 1000 && lastCmd.x === 1000 && lp1.x === 1000);
          const onEdgeY =
            (prevCmd.y === 0 && lastCmd.y === 0 && lp1.y === 0) ||
            (prevCmd.y === 1000 && lastCmd.y === 1000 && lp1.y === 1000);
          if (onEdgeX || onEdgeY) {
            lastCmd.x = lp1.x;
            lastCmd.y = lp1.y;
            continue;
          }
        }
        commands.push({ type: "l", x: lp1.x, y: lp1.y });
      }
    }
  }

  const strCommands = commands.map((c) => {
    if (c.type === "m") return `m ${c.x},${c.y}`;
    if (c.type === "c") return `c ${c.x1},${c.y1},${c.x2},${c.y2},${c.x},${c.y}`;
    return `l ${c.x},${c.y}`;
  });
  strCommands.push("x e");

  return {
    coordsize: "1000,1000",
    path: strCommands.join(" "),
    bounds: { x: minX, y: minY, width: visW, height: visH },
  };
}

export class DocxCanvasRenderer {
  private creator: string;

  constructor(options?: DocxCanvasRendererOptions) {
    this.creator = options?.creator || "Figma2Word Canvas Engine";
  }

  public async buildZip(doc: CanvasDocument): Promise<JSZip> {
    const zip = new JSZip();

    // 1. [Content_Types].xml
    writeXmlPart(zip, "[Content_Types].xml", this.buildContentTypesXml(doc));

    // 2. _rels/.rels
    writeXmlPart(zip, "_rels/.rels", this.buildRootRelsXml());

    // 3. docProps/core.xml & app.xml
    writeXmlPart(zip, "docProps/core.xml", this.buildCorePropsXml(doc));
    writeXmlPart(zip, "docProps/app.xml", this.buildAppPropsXml(doc));

    // 4. word/media/
    const imageRelMap = new Map<string, string>(); // resourceId -> rId
    let rIdCounter = 2; // rId1 is styles.xml

    for (const [resId, res] of Object.entries(doc.resources || {})) {
      const rId = `rId${rIdCounter++}`;
      imageRelMap.set(resId, rId);
      zip.file(`word/media/${resId}`, res.data);
    }

    // 5. word/_rels/document.xml.rels
    writeXmlPart(zip, "word/_rels/document.xml.rels", this.buildDocumentRelsXml(imageRelMap));

    // 6. Styles and settings must describe the chosen layout, including after a fallback.
    const body = doc.pages.length === 1 ? wordBodyXml(doc.pages[0], imageRelMap) : undefined;
    writeXmlPart(zip, "word/styles.xml", this.buildStylesXml(doc.defaultLanguages, body?.inheritFonts));
    writeXmlPart(zip, "word/settings.xml", this.buildSettingsXml(body?.compatibilityMode, doc.wordDefaultTabPt, doc.wordDecimalSymbol));
    writeXmlPart(zip, "word/document.xml", this.buildDocumentXml(doc, imageRelMap, body));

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
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }

  public async renderToBuffer(doc: CanvasDocument): Promise<Buffer> {
    const uint8 = await this.renderToUint8Array(doc);
    return Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  }

  private buildContentTypesXml(doc: CanvasDocument): string {
    const mediaTypes = new Map([["png", "image/png"], ["jpeg", "image/jpeg"], ["jpg", "image/jpeg"]]);
    let overrideEntries = "";
    for (const [resId, res] of Object.entries(doc.resources || {})) {
      const ext = resId.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
      const { mimeType } = imageFormat(res.data, res.mimeType, res.name);
      if (ext && ext !== "xml" && ext !== "rels" && (!mediaTypes.has(ext) || mediaTypes.get(ext) === mimeType)) {
        mediaTypes.set(ext, mimeType);
      } else {
        overrideEntries += `\n  <Override PartName="/word/media/${escapeXml(resId)}" ContentType="${mimeType}"/>`;
      }
    }
    const defaultEntries = [...mediaTypes].map(([ext, mime]) => `<Default Extension="${ext}" ContentType="${mime}"/>`).join("");

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${defaultEntries}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>${overrideEntries}
</Types>`.trim();
  }

  private buildRootRelsXml(): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`.trim();
  }

  private buildCorePropsXml(doc: CanvasDocument): string {
    const now = new Date().toISOString();
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(doc.title)}</dc:title>
  <dc:creator>${escapeXml(this.creator)}</dc:creator>
  <cp:lastModifiedBy>${escapeXml(this.creator)}</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`.trim();
  }

  private buildAppPropsXml(doc: CanvasDocument): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>${escapeXml(this.creator)}</Application>
  <Pages>${doc.pages.length}</Pages>
</Properties>`.trim();
  }

  private buildStylesXml(languages: CanvasDocument["defaultLanguages"] = { latin: "ko-KR" }, inheritFonts = false): string {
    // A Word document with no Latin default must not inherit the Figma export
    // default here. Word would substitute the East Asian face in mixed textboxes.
    const latin = languages.latin ? ` w:val="${escapeXml(languages.latin)}"` : "";
    const eastAsia = escapeXml(languages.eastAsia ?? "ko-KR");
    const bidi = escapeXml(languages.bidi ?? "ar-SA");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        ${inheritFonts ? "" : '<w:rFonts w:ascii="Inter" w:hAnsi="Inter" w:eastAsia="맑은 고딕" w:cs="Inter"/>'}
        <w:sz w:val="${defaultHalfPoints}"/>
        <w:szCs w:val="${defaultHalfPoints}"/>
        <w:lang${latin} w:eastAsia="${eastAsia}" w:bidi="${bidi}"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="0" w:line="240" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
</w:styles>`.trim();
  }

  private buildSettingsXml(mode?: number, defaultTabPt = 36, decimalSymbol?: string): string {
    const decimal = decimalSymbol ? '<w:decimalSymbol w:val="' + escapeXml(decimalSymbol) + '"/>' : "";
    const tab = ptToTwip(defaultTabPt);
    const compat = mode && Number.isSafeInteger(mode) && mode > 0
      ? `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="${mode}"/></w:compat>`
      : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:defaultTabStop w:val="${Number.isSafeInteger(tab) && tab > 0 ? tab : 720}"/>${compat}${decimal}
</w:settings>`.trim();
  }

  private buildDocumentRelsXml(imageRelMap: Map<string, string>): string {
    let rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>`;

    for (const [resId, rId] of imageRelMap.entries()) {
      rels += `\n  <Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${escapeXml(resId)}"/>`;
    }

    rels += "\n</Relationships>";
    return rels.trim();
  }

  private buildDocumentXml(
    doc: CanvasDocument,
    imageRelMap: Map<string, string>,
    body: ReturnType<typeof wordBodyXml>
  ): string {
    const pageParagraphs: string[] = body ? [body.content] : [];
    let drawingId = 0;
    const nextDrawingId = () => ++drawingId;

    for (const [pIdx, page] of (body ? [] : doc.pages).entries()) {
      const runsXml: string[] = [];

      const pageWidthPt = page.bounds.width || doc.pageSize.widthPt;
      const pageHeightPt = page.bounds.height || doc.pageSize.heightPt;

      // 1. If page has custom background color, inject full-page background rect using per-page dimensions
      if (page.backgroundColor) {
        runsXml.push(
          this.buildBackgroundRect(
            pIdx,
            page.backgroundColor,
            pageWidthPt,
            pageHeightPt
          )
        );
      }

      // 2. Render all page elements
      let eIdx = 0;
      const shapeId = pageShapeIds(pIdx, page.elements.length);
      const elements = renderPageRuns(page.elements, elem => {
        const elemXml = this.renderElement(
          shapeId,
          eIdx++,
          elem,
          pageWidthPt,
          imageRelMap,
          nextDrawingId,
          doc.resources
        );
        return elemXml ? [elemXml] : [];
      });

      const curWidthTwips = ptToTwip(Math.min(1584, pageWidthPt));
      const curHeightTwips = ptToTwip(Math.min(1584, pageHeightPt));
      const curIsLandscape = pageWidthPt > pageHeightPt;
      const curOrient = curIsLandscape ? "landscape" : "portrait";

      const isLast = pIdx === doc.pages.length - 1;

      let pPrXml = "";
      if (!isLast) {
        // In Word VML drawing architecture, every page MUST be an isolated section
        // (<w:sectPr><w:type w:val="nextPage"/>...</w:sectPr>) so that Word establishes
        // a new drawing origin (0, 0) for absolute-positioned VML shapes.
        // Without this, adjacent pages with identical dimensions collapse onto the exact same canvas!
        pPrXml = `<w:pPr>
  <w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>
  <w:autoSpaceDE w:val="0"/>
  <w:autoSpaceDN w:val="0"/>
  <w:sectPr>
    <w:type w:val="nextPage"/>
    <w:pgSz w:w="${curWidthTwips}" w:h="${curHeightTwips}" w:orient="${curOrient}"/>
    <w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/>
  </w:sectPr>
</w:pPr>`;
      } else {
        // Final page paragraph has no sectPr in pPr (it will be at the end of body)
        pPrXml = `<w:pPr>
  <w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>
  <w:autoSpaceDE w:val="0"/>
  <w:autoSpaceDN w:val="0"/>
</w:pPr>`;
      }

      pageParagraphs.push(`<w:p>
  ${pPrXml}
  ${runsXml.concat(elements).join("\n  ")}
</w:p>`);
    }

    // Section properties (dynamic size and orientation for final section)
    const lastPage = doc.pages.length > 0 ? doc.pages[doc.pages.length - 1] : undefined;
    const lastWidthPt = lastPage ? (lastPage.bounds.width || doc.pageSize.widthPt) : doc.pageSize.widthPt;
    const lastHeightPt = lastPage ? (lastPage.bounds.height || doc.pageSize.heightPt) : doc.pageSize.heightPt;
    const finalWidthTwips = ptToTwip(Math.min(1584, lastWidthPt));
    const finalHeightTwips = ptToTwip(Math.min(1584, lastHeightPt));
    const isLandscape = lastWidthPt > lastHeightPt;
    const orient = isLandscape ? "landscape" : "portrait";
    const sectPrXml = `<w:sectPr>
  <w:pgSz w:w="${finalWidthTwips}" w:h="${finalHeightTwips}" w:orient="${orient}"/>
  <w:pgMar ${body?.margins ?? 'w:top="0" w:right="0" w:bottom="0" w:left="0"'} w:header="0" w:footer="0" w:gutter="0"/>
</w:sectPr>`;

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:v="urn:schemas-microsoft-com:vml"
            xmlns:o="urn:schemas-microsoft-com:office:office"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:w10="urn:schemas-microsoft-com:office:word"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    ${pageParagraphs.join("\n")}
    ${sectPrXml}
  </w:body>
</w:document>`.trim();
  }

  private buildBackgroundRect(
    pageIdx: number,
    colorHex: string,
    widthPt: number,
    heightPt: number
  ): string {
    const hex = cleanHex(colorHex, "FFFFFF");
    return `<w:r>
  <w:pict>
    <v:rect id="bg_${pageIdx}"
            style="position:absolute;left:0;top:0;margin-left:0pt;margin-top:0pt;width:${widthPt.toFixed(
              3
            )}pt;height:${heightPt.toFixed(
      3
    )}pt;z-index:0;mso-position-horizontal-relative:page;mso-position-vertical-relative:page;mso-wrap-style:none"
            filled="t"
            stroked="f"
            fillcolor="#${hex}"/>
  </w:pict>
</w:r>`;
  }

  private buildRoundedRectPath(
    wPt: number,
    hPt: number,
    radii: [number, number, number, number]
  ): { coordsize: string; path: string } {
    const M = 10;
    const W = Math.round(wPt * M);
    const H = Math.round(hPt * M);

    const maxR = Math.min(W / 2, H / 2);
    let rTL = Math.min(Math.max(0, Math.round(radii[0] * M)), maxR);
    let rTR = Math.min(Math.max(0, Math.round(radii[1] * M)), maxR);
    let rBR = Math.min(Math.max(0, Math.round(radii[2] * M)), maxR);
    let rBL = Math.min(Math.max(0, Math.round(radii[3] * M)), maxR);

    const K = 0.55228475;
    const commands: string[] = [];

    commands.push(`m ${rTL},0`);
    commands.push(`l ${W - rTR},0`);
    if (rTR > 0) {
      const kTR = Math.round(rTR * K);
      commands.push(`c ${W - rTR + kTR},0,${W},${rTR - kTR},${W},${rTR}`);
    }
    commands.push(`l ${W},${H - rBR}`);
    if (rBR > 0) {
      const kBR = Math.round(rBR * K);
      commands.push(`c ${W},${H - rBR + kBR},${W - rBR + kBR},${H},${W - rBR},${H}`);
    }
    commands.push(`l ${rBL},${H}`);
    if (rBL > 0) {
      const kBL = Math.round(rBL * K);
      commands.push(`c ${rBL - kBL},${H},0,${H - rBL + kBL},0,${H - rBL}`);
    }
    commands.push(`l 0,${rTL}`);
    if (rTL > 0) {
      const kTL = Math.round(rTL * K);
      commands.push(`c 0,${rTL - kTL},${rTL - kTL},0,${rTL},0`);
    }
    commands.push("x e");

    return {
      coordsize: `${W},${H}`,
      path: commands.join(" "),
    };
  }

  public buildClippedEllipsePath(
    origBounds: CanvasBounds,
    clipBounds: CanvasBounds
  ): { coordsize: string; path: string; bounds: CanvasBounds } {
    return buildClippedEllipsePath(origBounds, clipBounds);
  }

  private renderElement(
    shapeId: ReturnType<typeof pageShapeIds>,
    elemIdx: number,
    elem: CanvasElement,
    pageWidthPt: number,
    imageRelMap: Map<string, string>,
    nextDrawingId: () => number,
    resources?: Record<string, CanvasResource>,
    tableCell?: CanvasTableCell,
    headerRowCount?: number,
    gridSuffix = ""
  ): string {
    const isTableCell = !!tableCell;
    const layouts = tableCell?.paragraphLayouts;
    const { x, y, width, height } = elem.bounds;
    const z = elem.zIndex;

    const rotDeg = canvasRotationDegrees(elem);
    const rotStyle =
      elem.type !== "line" && Math.abs(rotDeg) > 0.1
        ? `;rotation:${rotDeg.toFixed(2)}`
        : "";

    // A finished Word column still needs an editable, fixed-size textbox on
    // the next sheet. Its inset and vertical anchor belong to the empty cell.
    const blankWordCell = isTableCell && !layouts?.length && elem.textRuns?.length === 0 &&
      !!elem.innerPaddingPt && (!!elem.wordStory || wordTableId.test(elem.id.replace(/_c_\d+_\d+$/, "")));
    const hasText = !!elem.textRuns?.length || !!layouts?.length || blankWordCell;
    const inline = !!elem.inlineRow || !!elem.textRuns?.some(run => run.inlinePicture);
    const flowParagraph = !inline && elem.type === "text" && !elem.sourceNodeId &&
      (elem.name || elem.id) === wordParagraphTitle(elem.id);

    // Determine line intent before choosing the physical VML width.
    let wrapStyle = "mso-wrap-style:none";
    if (hasText && elem.textRuns?.some(r => r.equation)) {
      // In a shrink-to-fit VML box, Word breaks even a short standalone
      // equation at the equals sign and ignores the alignment anchor.
      wrapStyle = "mso-wrap-style:square";
    } else if (hasText && elem.vmlTextBox?.wrap) {
      wrapStyle = "mso-wrap-style:" + elem.vmlTextBox.wrap;
    } else if (hasText && (isTableCell || inline)) {
      // In Word, VML nowrap shrinks the rectangle to the text even with fit-to-text off.
      // Preserve the grid or paragraph width for alignment and natural line breaks.
      wrapStyle = "mso-wrap-style:square";
    } else if (hasText && elem.wordBoxWrap) {
      wrapStyle = "mso-wrap-style:" + elem.wordBoxWrap;
    } else if (hasText) {
      const isAutoWidth = elem.textAutoResize === "WIDTH_AND_HEIGHT";
      if (!isAutoWidth) {
        const hasHardNewline = elem.textRuns!.some((r) => r.text && /[\r\n]/.test(r.text));
        const maxFontSize = Math.max(...elem.textRuns!.map((r) => r.fontSizePt || 12));
        const firstLineHeight =
          elem.textRuns!.find((r) => r.lineHeightPt)?.lineHeightPt || maxFontSize * 1.25;
        const evalHeight = elem.contentHeightPt || elem.bounds.height;
        const estimatedLines = evalHeight / firstLineHeight;
        const measured = wordLayoutProjection(elem.textRuns!)?.runs ?? elem.textRuns!;
        const totalChars = measured.reduce((sum, r) => sum + Array.from(r.text).length, 0);

        const isMultiLineBox =
          (elem.singleLine === false && elem.textRuns!.some(run => run.lineHeightRule === "auto")) ||
          estimatedLines >= 1.45 ||
          hasHardNewline ||
          (totalChars >= 80 && elem.textAutoResize === "HEIGHT");

        if (isMultiLineBox) {
          wrapStyle = "mso-wrap-style:square";
        }
      }
    }

    // Horizontal tolerance for single-line text:
    // Word's DirectWrite / font substitution (e.g. Pretendard -> Malgun Gothic / Arial) can measure glyphs 1-3% wider than Figma.
    // Adding a minor 2.5-5pt buffer avoids accidental single-word wrapping without altering visible design layout.
    // Optical center / right edge compensation: When widening the bounding box, adjust x so the optical
    // anchor (center or right) remains completely invariant in Word's paragraph flow.
    let adjustedX = x;
    let buffer = 0;
    if (!elem.wordBoxWrap && elem.type === "text" && elem.textAutoResize === "WIDTH_AND_HEIGHT") {
      buffer = Math.max(3, width * 0.03);
    } else if (hasText && !elem.wordBoxWrap && !elem.vmlTextBox && wrapStyle === "mso-wrap-style:none" &&
        (elem.sourceNodeId || elem.sourceNodeType || elem.textAutoResize || flowParagraph)) {
      // Only a new label or flow paragraph needs the allowance. A VML or
      // DrawingML shape already has its painted width, including any room
      // added on the previous export. Widening it again moves its edges.
      buffer = wordWidthAllowance(width);
    }

    // Expanding a centered or right-aligned paragraph moves its ruler.
    // A list label carries its own text before the tab.
    if (flowParagraph && (elem.paragraphAlign === "center" || elem.paragraphAlign === "right") &&
        elem.textRuns?.some(r => r.listTabWidthPt && r.text === " ")) buffer = 0;

    if (buffer > 0 && (flowParagraph || (elem.type === "text" && elem.sourceNodeId))) {
      // Restrict only the extra width. Preserve intentionally overhanging
      // text and the alignment anchor even at a nested clipping boundary.
      const clip = elem.clipBounds;
      const left = x - (clip ? Math.max(0, clip.x) : 0);
      const right = (clip ? Math.min(pageWidthPt, clip.x + clip.width) : pageWidthPt) - x - width;
      const room = elem.paragraphAlign === "right" ? left :
        elem.paragraphAlign === "center" ? 2 * Math.min(left, right) : right;
      buffer = Math.max(0, Math.min(buffer, room));
    }
    // HWPX rounds the box origin and width separately to hundredths of a
    // point. Give each side a whole unit so their shared anchor survives.
    if (buffer > 0 && (flowParagraph || elem.wordStory)) {
      if (elem.paragraphAlign === "center") buffer = Math.floor(buffer * 50) / 50;
      if (elem.paragraphAlign === "right") buffer = Math.floor(buffer * 100) / 100;
    }
    // Body layout absorbs the left indent into the box. Restore it inside
    // the paragraph so the default Word grid still starts at the margin.
    // Reimported boxes and table cells already have a paragraph inset.
    let boxIndent = elem.paragraphIndent;
    const tabLeft = !isTableCell && elem.type === "text"
      ? elem.textRuns?.find(r => r.listTabWidthPt && r.wordTabLeftPt)?.wordTabLeftPt : undefined;
    // The ruler starts at the following line. A hanging first line already
    // accounts for part of that distance inside the positioned box.
    const leftPt = boxIndent?.leftPt ?? 0;
    const firstLinePt = boxIndent?.firstLinePt ?? 0;
    const outside = (tabLeft ?? 0) - leftPt - Math.max(0, -firstLinePt);
    const restore = outside > 0 && outside <= x ? outside : 0;
    if (restore) {
      boxIndent = { leftPt: leftPt + restore, rightPt: boxIndent?.rightPt ?? 0, firstLinePt };
      adjustedX -= restore;
    }
    const effectiveWidth = width + buffer + restore;
    // In Word, VML "none" shrinks a single-line shape to the glyphs.
    // Keep our single-line allowance and anchor, then make Word honor
    // that width. An imported box already has an explicit wrap contract.
    if (hasText && !elem.vmlTextBox && !elem.wordBoxWrap &&
        (elem.paragraphAlign === "center" || elem.paragraphAlign === "right")) {
      wrapStyle = "mso-wrap-style:square";
    }
    if (buffer > 0) {
      if (elem.paragraphAlign === "center") {
        adjustedX -= buffer / 2;
      } else if (elem.paragraphAlign === "right") {
        adjustedX -= buffer;
      }
    }

    const renderW = elem.type === "vector" && effectiveWidth <= 0.01 && height > 0 ? (elem.style.strokeWidth ? Math.max(0.75, elem.style.strokeWidth) : 0.75) : effectiveWidth;
    const renderH = elem.type === "vector" && height <= 0.01 && effectiveWidth > 0 ? (elem.style.strokeWidth ? Math.max(0.75, elem.style.strokeWidth) : 0.75) : height;
    const baseStyle = `position:absolute;left:0;top:0;margin-left:${adjustedX.toFixed(
      3
    )}pt;margin-top:${y.toFixed(3)}pt;width:${renderW.toFixed(
      3
    )}pt;height:${renderH.toFixed(
      3
    )}pt;z-index:${z};mso-position-horizontal-relative:page;mso-position-vertical-relative:page;${wrapStyle}${rotStyle}`;

    const altId = elem.sourceNodeId || elem.id;
    const altAttr = altId ? `alt="${escapeXml(altId)}"` : "";
    const titleAttr = `o:title="${escapeXml(elem.name || elem.sourceNodeId || elem.id || "")}"`;

    // 0. Table (<w:tbl> or positioned cell cards fallback)
    if (elem.type === "table" && elem.tableData) {
      const td = elem.tableData;
      const rowCount = td.rowCount || td.cells.length;
      const colCount = td.colCount || (td.cells[0]?.length ?? 0);
      const colWidths = td.colWidthsPt || [];
      const rowHeights = td.rowHeightsPt || [];

      const colXOffsets: number[] = [0];
      for (let c = 0; c < colCount; c++) {
        const cw = colWidths[c] || (renderW / Math.max(1, colCount));
        colXOffsets.push(colXOffsets[c] + cw);
      }

      const rowYOffsets: number[] = [0];
      for (let r = 0; r < rowCount; r++) {
        const firstCell = td.cells[r]?.[0];
        const rh = rowHeights[r] || firstCell?.heightPt || (renderH / Math.max(1, rowCount));
        rowYOffsets.push(rowYOffsets[r] + rh);
      }

      const occupied: boolean[][] = Array.from({ length: rowCount }, () => Array(colCount).fill(false));
      const grid = td.headerRowCount !== undefined && (elem.wordStory || wordTableId.test(elem.id))
        ? tableGridSuffix(td.cells, rowYOffsets, colXOffsets) : "";
      const renderedCells: string[] = [];
      const separateBorders = td.cells.some(row => row.some(needsBorderLines));
      const lines = new Map<string, string>();
      let subIdx = 0;

      for (let r = 0; r < rowCount; r++) {
        const cellsByColumn = new Map(td.cells[r]?.map((cell, i) => [cell.col ?? i, cell]));
        for (let c = 0; c < colCount; c++) {
          if (occupied[r][c]) continue;
          const cell = cellsByColumn.get(c);
          if (!cell) continue;

          const colSpan = Math.max(1, cell.colSpan || 1);
          const rowSpan = Math.max(1, cell.rowSpan || 1);

          for (let dr = 0; dr < rowSpan; dr++) {
            for (let dc = 0; dc < colSpan; dc++) {
              if (r + dr < rowCount && c + dc < colCount) {
                occupied[r + dr][c + dc] = true;
              }
            }
          }

          const cellX = adjustedX + colXOffsets[c];
          const cellY = y + rowYOffsets[r];
          const cellW = (colXOffsets[c + colSpan] ?? (colXOffsets[c] + (renderW / colCount))) - colXOffsets[c];
          const cellH = (rowYOffsets[r + rowSpan] ?? (rowYOffsets[r] + (renderH / rowCount))) - rowYOffsets[r];

          const cellTextRuns =
            cell.paragraphs && cell.paragraphs.length > 0
              ? cell.paragraphs.flatMap((p, idx) =>
                  idx > 0 ? [{ text: "\n" }, ...p] : p
                )
              : cell.textRuns;

          const hasMultiParagraphCell = Boolean(cell.paragraphs && cell.paragraphs.length > 1);
          const maxCellFontPt = (cellTextRuns || []).reduce(
            (max, tr) => Math.max(max, textFontSize(tr)),
            0
          );
          const hasTightSingleCellHeight = Boolean(
            cell.heightPt > 0 && maxCellFontPt > 0 && cell.heightPt <= maxCellFontPt * 1.6
          );
          // Withhold cell scaling unless single-line intent is verifiable from source/IR.
          const cellSingleLine =
            !hasMultiParagraphCell &&
            (cell.singleLine === true ||
              (cell.singleLine !== false &&
                (cell.textAutoResize === "WIDTH_AND_HEIGHT" || hasTightSingleCellHeight)));

          const borders = separateBorders ? cell.borders : undefined;
          const cellElem: CanvasElement = {
            id: `${elem.id}_c_${r}_${c}`,
            sourceNodeType: elem.sourceNodeType,
            wordStory: elem.wordStory,
            name: `${elem.name || "Table"}_Cell_${r}_${c}`,
            type: "card",
            bounds: { x: cellX, y: cellY, width: cellW, height: cellH },
            zIndex: z,
            style: {
              fillColor: cell.backgroundColor,
              strokeColor: cell.borderColor || "#D0D5DD",
              strokeWidth: borders ? 0 : cell.borderWidth ?? 1,
            },
            textRuns: cellTextRuns,
            innerPaddingPt: cell.innerPaddingPt,
            textAutoResize: !hasMultiParagraphCell ? cell.textAutoResize : undefined,
            singleLine: cellSingleLine,
            paragraphAlign: cell.align,
            verticalAlign: cell.verticalAlign || (r === 0 ? "center" : "top"),
          };
          // A positioned table has no w:tblHeader. Mark just the first cell of each fragment.
          renderedCells.push(this.renderElement(
            shapeId, elemIdx * 100 + subIdx, cellElem, pageWidthPt, imageRelMap, nextDrawingId, resources, cell,
            subIdx === 0 ? td.headerRowCount : undefined, subIdx === 0 ? grid : ""
          ));
          if (borders) {
            const edges = tableEdges(elem.id, cell, cellElem.bounds);
            for (const side of Object.keys(edges) as Array<keyof typeof edges>) {
              const { id, x, y, width, height } = edges[side];
              const edge = borders[side];
              if (edge.style === "NONE" || edge.widthPt <= 0 || lines.has(id)) continue;
              const stroke = edge.style === "DOUBLE_SLIM" ? '<v:stroke linestyle="thinThin"/>' :
                edge.style === "DOT" ? '<v:stroke dashstyle="shortdot"/>' :
                edge.style === "DASH" ? '<v:stroke dashstyle="dash"/>' : "";
              lines.set(id, `<w:r><w:pict><v:line id="${shapeId(elemIdx, "_edge" + lines.size)}" alt="${escapeXml(id)}"
    from="${x.toFixed(3)}pt,${y.toFixed(3)}pt" to="${(x + width).toFixed(3)}pt,${(y + height).toFixed(3)}pt"
    style="position:absolute;z-index:${z};mso-position-horizontal-relative:page;mso-position-vertical-relative:page"
    strokecolor="#${cleanHex(edge.color)}" strokeweight="${edge.widthPt}pt">${stroke}</v:line></w:pict></w:r>`);
            }
          }
          subIdx++;
        }
      }
      // Put the rules after every cell fill, including the other side of a shared edge.
      return [...renderedCells, ...lines.values()].join("\n");
    }

    // 1. Line
    if (elem.type === "line") {
      const strokeColor = cleanHex(elem.style.strokeColor, "000000");
      const strokeW = elem.style.strokeWidth ? elem.style.strokeWidth.toFixed(2) : "1.00";
      const { x1, y1, x2, y2 } = lineEndpoints(elem);
      const dashChild = elem.style.strokeDashed ? '<v:stroke dashstyle="dash"/>' : "";
      return `<w:r>
  <w:pict>
    <v:line id="${shapeId(elemIdx)}"
            ${altAttr}
            ${titleAttr}
            from="${(x + x1).toFixed(3)}pt,${(y + y1).toFixed(3)}pt"
            to="${(x + x2).toFixed(3)}pt,${(y + y2).toFixed(3)}pt"
            style="position:absolute;z-index:${z};mso-position-horizontal-relative:page;mso-position-vertical-relative:page"
            strokecolor="#${strokeColor}"
            strokeweight="${strokeW}pt">${dashChild}</v:line>
  </w:pict>
</w:r>`;
    }

    // 1b. Vector Shape
    if (elem.type === "vector") {
      const allOpenSubpaths =
        elem.vectorSubpaths &&
        elem.vectorSubpaths.length > 0 &&
        elem.vectorSubpaths.every((sp) => !sp.closed);
      const hasGradient = !allOpenSubpaths && !!elem.style.gradient && elem.style.gradient.stops && elem.style.gradient.stops.length > 0;
      const hasFill = ((!!elem.style.fillColor && elem.style.fillColor !== "none") || hasGradient) && !allOpenSubpaths;
      const hasStroke = !!elem.style.strokeColor && (elem.style.strokeWidth || 0) > 0;
      const filledAttr = hasFill ? 'filled="t"' : 'filled="f"';
      const fillcolorAttr = hasFill
        ? `fillcolor="#${cleanHex(elem.style.fillColor || (hasGradient ? elem.style.gradient!.stops[0].color : "FFFFFF"))}"`
        : "";
      const strokedAttr = hasStroke ? 'stroked="t"' : 'stroked="f"';
      const strokecolorAttr = hasStroke ? `strokecolor="#${cleanHex(elem.style.strokeColor)}"` : "";
      const strokeweightAttr = hasStroke
        ? `strokeweight="${(elem.style.strokeWidth || 1).toFixed(2)}pt"`
        : "";

      const pathStr = elem.vectorPath || "";
      if (!pathStr) {
        return "";
      }

      const elemOpacity = typeof elem.opacity === "number" ? elem.opacity : 1.0;
      const fillAlpha = (elem.style.fillOpacity ?? 1) * elemOpacity;
      const strokeOpacityAttr = hasStroke && elemOpacity < 1 ? ` opacity="${elemOpacity.toFixed(2)}"` : "";
      const dashChild = hasStroke && (elem.style.strokeDashed || elemOpacity < 1)
        ? `<v:stroke${elem.style.strokeDashed ? ' dashstyle="dash"' : ""}${strokeOpacityAttr}/>`
        : "";
      let fillChild = "";
      if (hasGradient) {
        const grad = elem.style.gradient!;
        const angle = typeof grad.angle === "number" ? grad.angle : 270;
        const startColor = cleanHex(grad.stops[0].color, "000000");
        const endColor = cleanHex(grad.stops[grad.stops.length - 1].color, "FFFFFF");
        const colorsAttr = grad.stops
          .map((s) => `${Math.round(s.position * 100)}% #${cleanHex(s.color)}`)
          .join("; ");
        const fillOpacityAttr = fillAlpha < 1 ? ` opacity="${fillAlpha.toFixed(2)}"` : "";
        fillChild = `<v:fill type="gradient" angle="${angle}" color="#${startColor}" color2="#${endColor}" colors="${colorsAttr}"${fillOpacityAttr}/>`;
      } else if (hasFill && fillAlpha < 1) {
        fillChild = `<v:fill opacity="${fillAlpha.toFixed(2)}"/>`;
      }
      const shadowChild = elem.style.shadow
        ? `<v:shadow on="t" type="single" color="#${cleanHex(elem.style.shadow.color, "000000")}" offset="${(elem.style.shadow.offsetX || 0).toFixed(2)}pt,${(elem.style.shadow.offsetY || 0).toFixed(2)}pt"${typeof elem.style.shadow.opacity === "number" ? ` opacity="${elem.style.shadow.opacity.toFixed(2)}"` : ""}/>`
        : "";

      const pathChild = elem.fillRule === "evenodd" ? '<v:path fillrule="evenodd"/>' : "";

      const orig = elem.originalBounds;
      const isVectorClipped = !!(
        orig &&
        elem.clipBounds &&
        (orig.x < elem.clipBounds.x - 0.01 ||
          orig.y < elem.clipBounds.y - 0.01 ||
          orig.x + orig.width > elem.clipBounds.x + elem.clipBounds.width + 0.01 ||
          orig.y + orig.height > elem.clipBounds.y + elem.clipBounds.height + 0.01)
      );

      let vmlCoordAttrs = 'coordsize="1000,1000"';
      if (isVectorClipped && orig && orig.width > 0 && orig.height > 0) {
        const ox = Math.round(((adjustedX - orig.x) / orig.width) * 1000);
        const oy = Math.round(((y - orig.y) / orig.height) * 1000);
        const cw = Math.max(1, Math.round((renderW / orig.width) * 1000));
        const ch = Math.max(1, Math.round((renderH / orig.height) * 1000));
        vmlCoordAttrs = `coordorigin="${ox},${oy}" coordsize="${cw},${ch}"`;
      }

      // F-01: When fill and stroke geometries have distinct paths, emit discrete fill and stroke shapes
      if (elem.strokeVectorPath && elem.strokeVectorPath !== pathStr && hasFill && hasStroke) {
        const fillShape = `<v:shape id="${shapeId(elemIdx)}" ${altAttr} ${titleAttr} style="${baseStyle}" ${vmlCoordAttrs} path="${pathStr}" filled="t" ${fillcolorAttr} stroked="f">${fillChild}${pathChild}${shadowChild}</v:shape>`;
        const strokeShape = `<v:shape id="${shapeId(elemIdx, "_s")}" ${altAttr} ${titleAttr} style="${baseStyle}" ${vmlCoordAttrs} path="${elem.strokeVectorPath}" filled="f" stroked="t" ${strokecolorAttr} ${strokeweightAttr}>${dashChild}</v:shape>`;
        return `<w:r>\n  <w:pict>\n    ${fillShape}\n    ${strokeShape}\n  </w:pict>\n</w:r>`;
      }

      if (dashChild || fillChild || shadowChild || pathChild) {
        return `<w:r>
  <w:pict>
    <v:shape id="${shapeId(elemIdx)}"
             ${altAttr}
             ${titleAttr}
             style="${baseStyle}"
             ${vmlCoordAttrs}
             path="${pathStr}"
             ${filledAttr}
             ${fillcolorAttr}
             ${strokedAttr}
             ${strokecolorAttr}
             ${strokeweightAttr}>${dashChild}${fillChild}${shadowChild}${pathChild}</v:shape>
  </w:pict>
</w:r>`;
      }

      return `<w:r>
  <w:pict>
    <v:shape id="${shapeId(elemIdx)}"
             ${altAttr}
             ${titleAttr}
             style="${baseStyle}"
             ${vmlCoordAttrs}
             path="${pathStr}"
             ${filledAttr}
             ${fillcolorAttr}
             ${strokedAttr}
             ${strokecolorAttr}
             ${strokeweightAttr}/>
  </w:pict>
</w:r>`;
    }

    // 2. Image
    if (elem.type === "image" && elem.imageRef) {
      const relId = imageRelMap.get(elem.imageRef) || "rId1";
      let cropAttr = "";
      let imgX = x;
      let imgY = y;
      let imgBoxW = width;
      let imgBoxH = height;

      const res = resources && elem.imageRef ? resources[elem.imageRef] : undefined;
      const { width: imgW, height: imgH } = imageDimensions(res?.data);

      let clipCropTop = 0;
      let clipCropBottom = 0;
      let clipCropLeft = 0;
      let clipCropRight = 0;

      if (elem.clipBounds && elem.originalBounds) {
        const orig = elem.originalBounds;
        if (orig.width > 0 && orig.height > 0) {
          if (imgX > orig.x + 0.01) {
            clipCropLeft = Math.max(0, Math.min(0.95, (imgX - orig.x) / orig.width));
          }
          if (imgY > orig.y + 0.01) {
            clipCropTop = Math.max(0, Math.min(0.95, (imgY - orig.y) / orig.height));
          }
          if (orig.x + orig.width > imgX + imgBoxW + 0.01) {
            clipCropRight = Math.max(0, Math.min(0.95, (orig.x + orig.width - (imgX + imgBoxW)) / orig.width));
          }
          if (orig.y + orig.height > imgY + imgBoxH + 0.01) {
            clipCropBottom = Math.max(0, Math.min(0.95, (orig.y + orig.height - (imgY + imgBoxH)) / orig.height));
          }
        }
      }

      if (elem.imageCrop || clipCropTop || clipCropBottom || clipCropLeft || clipCropRight) {
        const base = elem.imageCrop ?? { top: 0, bottom: 0, left: 0, right: 0 };
        const spanX = 1 - base.left - base.right;
        const spanY = 1 - base.top - base.bottom;
        const crop = wordCropUnits({
          top: base.top + spanY * clipCropTop,
          bottom: base.bottom + spanY * clipCropBottom,
          left: base.left + spanX * clipCropLeft,
          right: base.right + spanX * clipCropRight,
        }, 65536);
        const parts: string[] = [];
        for (const side of ["top", "bottom", "left", "right"] as const) {
          if (crop[side]) parts.push(`crop${side}="${crop[side]}f"`);
        }
        if (parts.length) cropAttr = " " + parts.join(" ");
      } else if (elem.imageScaleMode === "FIT" && imgW > 0 && imgH > 0 && width > 0 && height > 0) {
        const arImg = imgW / imgH;
        const arBox = width / height;
        if (arImg > arBox) {
          imgBoxW = width;
          imgBoxH = width / arImg;
          imgY = y + (height - imgBoxH) / 2;
        } else {
          imgBoxH = height;
          imgBoxW = height * arImg;
          imgX = x + (width - imgBoxW) / 2;
        }
      } else if (elem.imageScaleMode !== "STRETCH" && imgW > 0 && imgH > 0 && width > 0 && height > 0) {
        const arImg = imgW / imgH;
        const arBox = width / height;
        if (arImg < arBox * 0.99) {
          // Image is taller than container box: crop top & bottom (object-fit: cover)
          const cropY = (1.0 - arImg / arBox) / 2.0;
          const cropVal = Math.round(cropY * 65536);
          cropAttr = ` croptop="${cropVal}f" cropbottom="${cropVal}f"`;
        } else if (arImg > arBox * 1.01) {
          // Image is wider than container box: crop left & right
          const cropX = (1.0 - arBox / arImg) / 2.0;
          const cropVal = Math.round(cropX * 65536);
          cropAttr = ` cropleft="${cropVal}f" cropright="${cropVal}f"`;
        }
      }

      const imgStyle = `position:absolute;left:0;top:0;margin-left:${imgX.toFixed(
        3
      )}pt;margin-top:${imgY.toFixed(3)}pt;width:${imgBoxW.toFixed(
        3
      )}pt;height:${imgBoxH.toFixed(
        3
      )}pt;z-index:${z};mso-position-horizontal-relative:page;mso-position-vertical-relative:page;mso-wrap-style:none${rotStyle}`;

      const imgStyleObj = elem.style || {};
      const imgRadii = imgStyleObj.cornerRadii;
      const imgRadius = (imgRadii && imgRadii[0] > 0 ? imgRadii[0] : imgStyleObj.cornerRadius) || 0;
      const minImgDim = Math.max(1e-3, Math.min(imgBoxW, imgBoxH));

      let imgTag = "v:rect";
      let imgShapeExtraAttrs = "";
      if (imgRadius > 0) {
        imgTag = "v:roundrect";
        // Phase 31.1 Empirical Verification: Word for Mac native rendering renders
        // corner radius R = arcsize * minDim. The previous formula doubled R and saturated at min/4.
        imgShapeExtraAttrs = `arcsize="${Math.min(0.5, imgRadius / minImgDim).toFixed(3)}" `;
      }

      const imgHasFill = !!imgStyleObj.fillColor && imgStyleObj.fillColor !== "none";
      const imgFilledAttr = imgHasFill ? 'filled="t"' : 'filled="f"';
      const imgFillcolorAttr = imgHasFill ? ` fillcolor="#${cleanHex(imgStyleObj.fillColor)}"` : "";

      const imgHasStroke = !!imgStyleObj.strokeColor && (imgStyleObj.strokeWidth || 0) > 0;
      const imgStrokedAttr = imgHasStroke ? 'stroked="t"' : 'stroked="f"';
      const imgStrokecolorAttr = imgHasStroke ? `strokecolor="#${cleanHex(imgStyleObj.strokeColor)}"` : "";
      const imgStrokeweightAttr = imgHasStroke
        ? `strokeweight="${(imgStyleObj.strokeWidth || 1).toFixed(2)}pt"`
        : "";

      const imgShadowChild = imgStyleObj.shadow
        ? `<v:shadow on="t" type="single" color="#${cleanHex(
            imgStyleObj.shadow.color,
            "000000"
          )}" offset="${(imgStyleObj.shadow.offsetX || 0).toFixed(2)}pt,${(
            imgStyleObj.shadow.offsetY || 0
          ).toFixed(2)}pt"${
            typeof imgStyleObj.shadow.opacity === "number"
              ? ` opacity="${imgStyleObj.shadow.opacity.toFixed(2)}"`
              : ""
          }/>`
        : "";

      const imgDashChild = imgHasStroke && imgStyleObj.strokeDashed ? '<v:stroke dashstyle="dash"/>' : "";
      const imgElemOpacity = typeof elem.opacity === "number" ? elem.opacity : 1.0;
      const imgOpacityChild = imgElemOpacity < 1 ? `<v:fill opacity="${imgElemOpacity.toFixed(2)}"/>` : "";

      return `<w:r>
  <w:pict>
    <${imgTag} id="${shapeId(elemIdx)}"
             ${altAttr}
             ${titleAttr}
             style="${imgStyle}"
             ${imgShapeExtraAttrs}${imgFilledAttr}${imgFillcolorAttr}
             ${imgStrokedAttr}
             ${imgStrokecolorAttr}
             ${imgStrokeweightAttr}>${imgDashChild}${imgOpacityChild}${imgShadowChild}
      <v:imagedata r:id="${relId}"${cropAttr} o:title="${escapeXml(elem.name || "image")}"/>
    </${imgTag}>
  </w:pict>
</w:r>`;
    }

    // 3. Card or Text
    const style = elem.style || {};
    const isText = elem.type === "text" || hasText;
    const hasGradient = !isText && !!style.gradient && style.gradient.stops && style.gradient.stops.length > 0;
    const hasFill = (!!style.fillColor && style.fillColor !== "none") || hasGradient;
    const hasStroke = !!style.strokeColor && (style.strokeWidth || 0) > 0;

    const filledAttr = hasFill ? 'filled="t"' : 'filled="f"';
    const fillcolorAttr = hasFill
      ? `fillcolor="#${cleanHex(style.fillColor || (hasGradient ? style.gradient!.stops[0].color : "FFFFFF"))}"`
      : "";

    const strokedAttr = hasStroke ? 'stroked="t"' : 'stroked="f"';
    const strokecolorAttr = hasStroke ? `strokecolor="#${cleanHex(style.strokeColor)}"` : "";
    // Native Word table strokes are measured in eighths of a point.
    const outline = style.strokeWidth || 1;
    const precision = tableCell?.borders && Math.round(outline * 100) / 100 !== outline ? 3 : 2;
    const strokeweightAttr = hasStroke
      ? `strokeweight="${outline.toFixed(precision)}pt"`
      : "";

    const pathBounds = isText ? { x: adjustedX, y, width: effectiveWidth, height } : strokePathBounds(elem);
    let { x: shapeX, y: shapeY, width: shapeW, height: shapeH } = pathBounds;

    // Corner radius or Oval or Asymmetric or Clipped Oval
    const isOval = elem.type === "oval";
    const orig = elem.originalBounds;
    const isOvalClipped = !!(
      isOval &&
      orig &&
      elem.clipBounds &&
      (orig.x < elem.clipBounds.x - 0.01 ||
        orig.y < elem.clipBounds.y - 0.01 ||
        orig.x + orig.width > elem.clipBounds.x + elem.clipBounds.width + 0.01 ||
        orig.y + orig.height > elem.clipBounds.y + elem.clipBounds.height + 0.01)
    );

    let tag = isOval ? "v:oval" : "v:rect";
    let extraShapeAttrs = "";

    if (isOvalClipped && orig && elem.clipBounds) {
      const built = this.buildClippedEllipsePath(orig, elem.clipBounds);
      tag = "v:shape";
      extraShapeAttrs = `coordsize="${built.coordsize}" path="${built.path}" `;
      shapeX = built.bounds.x;
      shapeY = built.bounds.y;
      shapeW = built.bounds.width;
      shapeH = built.bounds.height;
    } else {
      let radii = style.cornerRadii;
      const isCardClipped = !!(
        !isOval &&
        orig &&
        elem.clipBounds &&
        (orig.x < elem.clipBounds.x - 0.01 ||
          orig.y < elem.clipBounds.y - 0.01 ||
          orig.x + orig.width > elem.clipBounds.x + elem.clipBounds.width + 0.01 ||
          orig.y + orig.height > elem.clipBounds.y + elem.clipBounds.height + 0.01)
      );

      if (isCardClipped && orig && elem.clipBounds) {
        let rArray: [number, number, number, number] | undefined = undefined;
        if (Array.isArray(radii) && radii.length === 4) {
          rArray = [...radii] as [number, number, number, number];
        } else if (style.cornerRadius && style.cornerRadius > 0) {
          const cr = style.cornerRadius;
          rArray = [cr, cr, cr, cr];
        }
        if (rArray) {
          const isLeftClipped = shapeX > orig.x + 0.1;
          const isTopClipped = shapeY > orig.y + 0.1;
          const isRightClipped = orig.x + orig.width > shapeX + shapeW + 0.1;
          const isBottomClipped = orig.y + orig.height > shapeY + shapeH + 0.1;

          if (isTopClipped || isLeftClipped) rArray[0] = 0;
          if (isTopClipped || isRightClipped) rArray[1] = 0;
          if (isBottomClipped || isRightClipped) rArray[2] = 0;
          if (isBottomClipped || isLeftClipped) rArray[3] = 0;
          radii = rArray;
        }
      }

      const isAsymmetric =
        !isOval &&
        Array.isArray(radii) &&
        radii.length === 4 &&
        !(radii[0] === radii[1] && radii[1] === radii[2] && radii[2] === radii[3]) &&
        radii.some((r) => r > 0);

      const minDim = Math.max(1e-3, Math.min(shapeW, shapeH));

      if (isAsymmetric && radii) {
        tag = "v:shape";
        const built = this.buildRoundedRectPath(shapeW, shapeH, radii);
        extraShapeAttrs = `coordsize="${built.coordsize}" path="${built.path}" `;
      } else if (!isOval) {
        const scalarRadius =
          (radii && radii[0] > 0 ? radii[0] : style.cornerRadius) || 0;
        const isRound = scalarRadius > 0;
        tag = isRound ? "v:roundrect" : "v:rect";
        if (isRound) {
          // Phase 31.1 Empirical Verification: Word for Mac native rendering renders
          // corner radius R = arcsize * minDim. The previous formula doubled R and saturated at min/4.
          extraShapeAttrs = `arcsize="${Math.min(
            0.5,
            minDim > 0 ? scalarRadius / minDim : 0
          ).toFixed(3)}" `;
        }
      }
    }

    const preserveRow = isText && (flowParagraph || inline);
    const shapeStyle = `position:absolute;left:0;top:0;margin-left:${shapeX.toFixed(
      3
    )}pt;margin-top:${verticalPoint(shapeY, preserveRow)}pt;width:${shapeW.toFixed(
      3
    )}pt;height:${verticalPoint(shapeH, preserveRow)}pt;z-index:${z};mso-position-horizontal-relative:page;mso-position-vertical-relative:page;${wrapStyle}${rotStyle}`;

    let textboxContentXml = "";
    let insetCorrection = 0;
    let heightHint = "";
    if (isText && elem.textRuns) {
      const pad = elem.innerPaddingPt || {};
      const padTop = pad.top ?? 0;
      let padRight = pad.right ?? 0;
      const padBottom = pad.bottom ?? 0;
      const padLeft = pad.left ?? 0;
      if (layouts?.length && hasStroke) {
        // Word subtracts a whole number of twips at each inner edge of a VML
        // outline. Native cells already include that space in their margins.
        // Keep the text origin fixed and never reclaim more than both margins.
        const halfStroke = Math.floor(ptToTwip(style.strokeWidth!) / 2);
        insetCorrection = Math.min(2 * halfStroke, Math.max(0, ptToTwip(padLeft + padRight)));
        padRight -= twipToPt(insetCorrection);
      }
      // Half a Word border can be one sixteenth of a point. Preserve it
      // through the textbox round trip before HWPX adds the line offset.
      const insetValue = (pt: number) => {
        const precise = isTableCell && Math.round(pt * 10000) % 100 !== 0;
        return pt.toFixed(precise ? 4 : 2) + "pt";
      };
      const insetAttr = `inset="${[padLeft, padTop, padRight, padBottom].map(insetValue).join(",")}"`;

      const firstLine = elem.textRuns.find((r) => r.lineHeightPt);
      const firstLineHeight = firstLine?.lineHeightPt;
      const maxFontSize = elem.textRuns.reduce((max, r) => Math.max(max, textFontSize(r, 12)), 0) || 10;
      const isPureText = elem.type === "text" && !hasFill && !hasStroke;

      const hasHardNewline = elem.textRuns.some((r) => r.text && /[\r\n]/.test(r.text));
      const isSingleLine = Boolean(
        !hasHardNewline &&
        (elem.singleLine === true ||
          (!elem.wordBoxWrap && elem.singleLine !== false &&
            !(flowParagraph && wrapStyle === "mso-wrap-style:square") &&
            (elem.textAutoResize === "WIDTH_AND_HEIGHT" ||
              (elem.bounds.height > 0 &&
                firstLineHeight &&
                elem.bounds.height <= firstLineHeight * 1.45) ||
              (elem.bounds.height > 0 &&
                maxFontSize &&
                elem.bounds.height <= maxFontSize * 1.6))))
      );

      const textScalePct = elem.sourceNodeType
        ? computeEastAsiaTextScalePct(elem, isSingleLine, hasHardNewline, hasStroke, isTableCell)
        : 100;

      const renderRun = (run: CanvasTextRun) =>
        wordRunXml(run, imageRelMap, nextDrawingId, { isTableCell, textScalePct, fromFigma: !!elem.sourceNodeType });

      // Auto-fit height for pure text elements (or elements with auto-resize), fixed height for cards/buttons
      // For vertically centered elements (v-text-anchor:middle), keep fixed height so Word anchors to middle
      const shouldFitHeight =
        !isTableCell && elem.verticalAlign !== "center" &&
        (isPureText ||
          elem.textAutoResize === "HEIGHT" ||
          elem.textAutoResize === "WIDTH_AND_HEIGHT");
      const fit = elem.vmlTextBox?.fitShapeToText ?? (shouldFitHeight && !hasFill && !hasStroke);
      const fitTextAttr = fit ? "mso-fit-shape-to-text:t" : "mso-fit-shape-to-text:f";

      const isTightLine = !!(firstLineHeight && firstLineHeight < maxFontSize * 1.25);
      const isVerticallyCenteredSingleLine = elem.verticalAlign === "center" && isSingleLine;
      // Standalone header/footer fragments still carry the source paragraph's
      // spacing rule, even when the line barely exceeds the font size.
      const useWordSpacing = inline || flowParagraph || elem.wordStory || elem.wordBoxWrap || elem.vmlTextBox;
      const spacingRun = !isTableCell
        ? elem.textRuns.find(run => useWordSpacing ? run.lineHeightRule : run.lineHeightRule === "auto") : undefined;
      const restored = restoredWordHeight(layouts?.length ? layouts[0] : firstLine);
      const lineRule = restored?.rule ?? spacingRun?.lineHeightRule ?? (isTightLine || isVerticallyCenteredSingleLine ? "atLeast" : "exact");
      if (elem.sourceNodeType && firstLineHeight && !layouts?.length && lineRule !== "auto") {
        heightHint = lineHeightSuffix(firstLineHeight, lineRule);
      } else if (restored && (layouts?.length ?? 1) === 1) {
        heightHint = lineHeightSuffix(restored.heightPt, restored.rule);
      }

      const spacingXml = lineRule === "auto"
        ? `<w:spacing w:before="0" w:after="0" w:line="${Math.round((spacingRun?.lineHeightPct ?? 120) * 2)}" w:lineRule="auto"/>`
        : firstLineHeight
        ? `<w:spacing w:before="0" w:after="0" w:line="${Math.round(firstLineHeight * 20)}" w:lineRule="${lineRule}"/>`
        : `<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>`;

      const vAnchor = elem.verticalAlign === "center" ? "v-text-anchor:middle" : elem.verticalAlign === "bottom" ? "v-text-anchor:bottom" : "v-text-anchor:top";
      // In OpenXML ECMA-376 Part 1 §17.3.1.44, disabling word wrap in paragraph properties is <w:wordWrap w:val="0"/>
      // (Note: <w:noWrap/> is only valid in table cell properties w:tcPr per §17.4.38 and causes Word corruption dialogs)
      const shape = !isTableCell && wordShapeParagraphs(elem.textRuns, elem.paragraphAlign);
      const paragraphXml = (runs: CanvasTextRun[], layout?: CanvasCellParagraph, shapeWrap?: boolean): string => {
        if (layout?.nestedTable) return wordNestedTable(layout.nestedTable, paragraphXml);
        const disableWrap = isSingleLine || elem.unfittedWordWrap === false || layout?.breakHangulWords || elem.breakHangulWords;
        const wordWrap = shape ? shapeWrap : elem.vmlTextBox ? elem.vmlTextBox.wordWrap : disableWrap ? false : undefined;
        const wordWrapXml = wordWrap === undefined ? "" : `<w:wordWrap w:val="${wordWrap ? 1 : 0}"/>\n              `;
        const align = layout?.align ?? elem.paragraphAlign ?? "left";
        const indent = paragraphIndentXml(layout?.paragraphIndent ?? boxIndent, runs);
        const endMark = paragraphMarkXml(runs, layout);
        return `<w:p>
            <w:pPr>
              ${wordWrapXml}${indent}<w:jc w:val="${align === "justify" ? "both" : align}"/>
              ${layout ? cellSpacingXml(layout) : spacingXml}
              <w:contextualSpacing w:val="0"/>
              <w:autoSpaceDE w:val="0"/>
              <w:autoSpaceDN w:val="0"/>
              <w:snapToGrid w:val="0"/>
              <w:overflowPunct w:val="0"/>${endMark}
            </w:pPr>
            ${runs.map(renderRun).join("\n            ")}
          </w:p>`;
      };
      // A hard break is part of a paragraph. Only a real paragraph boundary
      // should start a new alignment, line height and pair of spacing values.
      const paragraphs = layouts?.length && tableCell?.paragraphs?.length ? tableCell.paragraphs : [elem.textRuns];
      const contents = shape
        ? shape.map(({ runs, layout }) => paragraphXml(runs, layout, layout.wordWrap))
        : paragraphs.map((runs, i) => paragraphXml(runs, layouts?.[i]));
      textboxContentXml = `
      <v:textbox style="${fitTextAttr};mso-next-textbox:none;${vAnchor}" ${insetAttr}>
        <w:txbxContent>
          ${contents.join("\n          ")}
        </w:txbxContent>
      </v:textbox>`;
    }

    const elemOpacity = typeof elem.opacity === "number" ? elem.opacity : 1.0;
    const fillAlpha = (style.fillOpacity ?? 1) * elemOpacity;
    const strokeOpacityAttr = hasStroke && elemOpacity < 1 ? ` opacity="${elemOpacity.toFixed(2)}"` : "";
    const dashChild = hasStroke && (style.strokeDashed || elemOpacity < 1)
      ? `<v:stroke${style.strokeDashed ? ' dashstyle="dash"' : ""}${strokeOpacityAttr}/>`
      : "";
    let fillChild = "";
    if (hasGradient) {
      const grad = style.gradient!;
      const angle = typeof grad.angle === "number" ? grad.angle : 270;
      const startColor = cleanHex(grad.stops[0].color, "000000");
      const endColor = cleanHex(grad.stops[grad.stops.length - 1].color, "FFFFFF");
      const colorsAttr = grad.stops
        .map((s) => `${Math.round(s.position * 100)}% #${cleanHex(s.color)}`)
        .join("; ");
      const fillOpacityAttr = fillAlpha < 1 ? ` opacity="${fillAlpha.toFixed(2)}"` : "";
      fillChild = `<v:fill type="gradient" angle="${angle}" color="#${startColor}" color2="#${endColor}" colors="${colorsAttr}"${fillOpacityAttr}/>`;
    } else if (hasFill && fillAlpha < 1) {
      fillChild = `<v:fill opacity="${fillAlpha.toFixed(2)}"/>`;
    }
    const shadowChild = style.shadow
      ? `<v:shadow on="t" type="single" color="#${cleanHex(
          style.shadow.color,
          "000000"
        )}" offset="${(style.shadow.offsetX || 0).toFixed(2)}pt,${(
          style.shadow.offsetY || 0
        ).toFixed(2)}pt"${
          typeof style.shadow.opacity === "number"
            ? ` opacity="${style.shadow.opacity.toFixed(2)}"`
            : ""
        }/>`
      : "";

    // Word retains the shape id through editing. Store the inset adjustment
    // separately from the header count so that margin edits survive reimport.
    const inset = insetCorrection ? `_inset${insetCorrection}` : "";
    const header = headerRowCount !== undefined && headerRowCount >= 0 && Number.isSafeInteger(headerRowCount) ? `_hdr${headerRowCount}` : "";
    // Reserve the marker for Word-saved boxes, even if the title survived.
    const savedBox = elem.wordBoxWrap && elem.unfittedWordWrap === undefined;
    const wrap = tableCaptionSuffix(layouts);
    // Keep Word's full box and its alignment anchor. The extra width
    // must not make a previously overflowing substitute appear to fit.
    let widthHint = "";
    if (flowParagraph && !savedBox && elem.textRuns?.length && (buffer > 0 || elem.wordLineWidth)) {
      const content = wordContentWidth(elem, width + restore);
      const box = Number(shapeW.toFixed(3));
      const suffix = wordWidthSuffix(content, box);
      if (suffix && CalibriFallback.changesWithWidth(elem.textRuns, ptToHwpu(content) / 100, ptToHwpu(box) / 100, boxIndent)) {
        widthHint = suffix;
      }
    }
    const rectId = shapeId(elemIdx, heightHint + widthHint + inset + wrap + header + gridSuffix + (savedBox ? "_flow" : ""));
    return `<w:r>
  <w:pict>
    <${tag} id="${rectId}"
            ${altAttr}
            ${titleAttr}
            style="${shapeStyle}"
            ${extraShapeAttrs}${filledAttr}
            ${fillcolorAttr}
            ${strokedAttr}
            ${strokecolorAttr}
            ${strokeweightAttr}>${dashChild}${fillChild}${shadowChild}${textboxContentXml}
    </${tag}>
  </w:pict>
</w:r>`;
  }
}
