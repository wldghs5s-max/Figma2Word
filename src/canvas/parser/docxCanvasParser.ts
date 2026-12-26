import { gridTrackSizes } from "../geometry/gridTrackSizes.js";
import JSZip from "jszip";
import { lineFromEndpoints } from "../geometry/lineGeometry.js";
import { captionContinuation, restoreTableGrid, wordTableId } from "../geometry/vmlTableGrid.js";
import { readLineHeightHint } from "../geometry/vmlLineHeight.js";
import { tableEdges } from "../geometry/tableEdges.js";
import { wordHangulProjection } from "../utils/scriptFonts.js";
import { readWordWidthHint, wordParagraphTitle, wordShapeParagraphs } from "../utils/wordParagraph.js";
import { readWordFontSize, readWordScale } from "../utils/wordFontSize.js";
import {
  CanvasDocument,
  CanvasPage,
  CanvasWordParagraph,
  CanvasWordTableBlock,
  CanvasElement,
  CanvasElementType,
  CanvasTextRun,
  CanvasCellBorders,
  CanvasTableCell,
  CanvasBorder,
  CanvasCellParagraph,
  CaptionContinuation,
  CanvasParagraphIndent,
  CanvasResource,
  CanvasStyle,
  CanvasPadding,
  CanvasBounds,
  inlineParagraphId,
  ptToHwpu,
  twipToPt,
} from "../types.js";
import { SvgPath } from "../geometry/svgPathParser.js";

import { isWordToggleEnabled, parseXmlAttributes, unescapeXmlEntities, wordXmlMarkup } from "./wordXml.js";
import { canonicalWordNames } from "./wordNamespaces.js";
import { collectWordNotes, markWordNote } from "./wordNotes.js";
import { expandWordImports, readWordSymbol } from "./wordImportedContent.js";
import { parseWordEquation } from "./wordEquation.js";
import { equationText } from "../utils/equation.js";
import { wordDocumentTitle } from "./wordDocumentTitle.js";
import { WordCellTextBoxes } from "./wordCellTextBoxes.js";
import { currentWordProperties, visibleWordContent, withoutHiddenVmlObjects } from "./wordVisibleContent.js";
import { WordTableStyles, wordCellAlign, wordCellFill, wordCellLayout, wordCellMargins, type WordCellLayout } from "./wordTableStyles.js";
import { cellLineFragments, wordCellContent, wordTableFragments, type MeasuredCellParagraph, type WordTableFragment, type WordTableSource } from "./wordTableLayout.js";
import { readWordBorders, wordBorderGrid, type WordBorderProperties } from "./wordTableBorders.js";
import { wordDefaultLanguages, WordThemeFonts, type WordFonts } from "./wordThemeFonts.js";
import { WordThemeColors } from "./wordThemeColors.js";
import { isWordLine, wordDrawingShape } from "./wordDrawingShape.js";
import { selectWordAlternatives } from "./wordAlternateContent.js";
import { continuedIndent, measuredIndent, wordIndent, wordIndentProperties, wordTextBox, type WordIndent } from "./wordIndent.js";
import { WordNumbering, WordListLabel, hangingTabGap, prependListLabel, wordListProperties } from "./wordNumbering.js";
import { decimalTabSymbol, defaultTabStopPt, leftTabStops, localizeTabStops, measureLeftTabs, mergeTabStops, wordPositionTab, wordTabStops, type WordTabStop } from "./wordTabs.js";
import { bodyFieldRun, BodyPageFields, expandPageFields, RunningContent, sectionRunningContent } from "./wordRunningContent.js";
import {
  clearHangulFit, nominalPictureWrap, emptyWordLineHeight, fitHangulWords, flowSpacing, manualLineSpacing, matchHangulAdvance, measureWordAutoLines, wordFirstLineLeading,
  wordBarePictureLine, wordBarePictureLines, wordInlineBaseline, wordLineHeight, wordLinePages, wordMinimumHeight,
  wordPictureLine, wordRunSlicer, wordTextHeight, wordTextLines, wordTextPages, wordTextRange, wordTextWidth,
} from "./wordTextLayout.js";
import { imageFormat } from "../utils/imageMetadata.js";
export { parseXmlAttributes } from "./wordXml.js";

/** Word can abbreviate #RRGGBB to #RGB when saving VML. HWPX needs all six digits. */
function vmlColor(color: string): string {
  return /^#[\da-f]{3}$/i.test(color)
    ? "#" + color.slice(1).toUpperCase().replace(/./g, "$&$&")
    : color;
}

/** A text box may contain a picture with the very same VML tag. Each
 * paragraph owns only the outer shapes, including any adjacent siblings. */
function outerVmlShapes(xml: string) {
  return outerWordElements(xml, /<\/?v:(rect|roundrect|shape|line|oval|polyline)(?:\s[^>]*?)?\/?>/g);
}

function isInlineVmlShape(shapeXml: string): boolean {
  if (/^<v:line\b/i.test(shapeXml)) return false;
  const openTag = shapeXml.match(/<v:[a-zA-Z0-9_:-]+[^>]*>/)?.[0] || shapeXml;
  const st = parseVmlStyle(parseXmlAttributes(openTag)["style"] || "");
  return st.position?.toLowerCase() !== "absolute" && st["margin-left"] === undefined && st["margin-top"] === undefined;
}

function vmlPicture(shape: string) {
  return /^<v:(?:shape|rect)\b/.test(shape) && shape.includes("<v:imagedata") && !shape.includes("<v:textbox");
}

/** An unqualified id can name the object itself. Use it only when the
 * markup has no explicit image relationship, even if the target is missing. */
function vmlImageRelation(attrs: Record<string, string>) {
  return attrs["r:id"] || attrs["o:relid"] || attrs.id;
}

function drawingImageRelation(attrs: Record<string, string>) {
  return attrs["r:embed"] || attrs["r:link"];
}

function inlineVmlObject(shape: string, images: Map<string, string>) {
  if (!isInlineVmlShape(shape)) return false;
  if (shape.includes("<v:textbox")) return true;
  if (!vmlPicture(shape)) return false;
  const image = parseXmlAttributes(shape.match(/<v:imagedata\b[^>]*>/)?.[0] ?? "");
  return images.has(vmlImageRelation(image));
}

/** DrawingML normally counts thousandths of a percent, VML uses a
 * fraction or 16.16 fixed point. An explicit percent sign overrides either
 * convention. Ignore a malformed edge without poisoning the other three. */
function wordImageCrop(attrs: Record<string, string>, format: "drawing" | "vml", tiled = false) {
  const fraction = (edge: "top" | "bottom" | "left" | "right") => {
    const value = attrs[format === "vml" ? "crop" + edge : edge[0]]?.trim();
    if (!value) return 0;
    const parsed = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([%f]?)$/i.exec(value);
    if (!parsed) return 0;
    const unit = parsed[2].toLowerCase();
    if (unit === "f" && format !== "vml") return 0;
    const divisor = unit === "%" ? 100 : unit === "f" ? 65536 : format === "drawing" ? 100000 : 1;
    const n = Number(parsed[1]) / divisor;
    if (!Number.isFinite(n)) return 0;
    // A negative edge extends the viewport for a non-tiled picture.
    // Round only when writing each target's integer coordinate system.
    return tiled ? Math.max(0, n) : n;
  };
  const top = fraction("top"), bottom = fraction("bottom"), left = fraction("left"), right = fraction("right");
  return top || bottom || left || right ? { top, bottom, left, right } : undefined;
}

// Use the same proportional fit as an inline DrawingML picture.
function fitVmlPicture(picture: CanvasElement, width: number) {
  const bounds = picture.bounds;
  if (width > 10 && bounds.width > width) {
    bounds.height = Math.round(bounds.height * width / bounds.width * 100) / 100;
    bounds.width = Math.round(width * 100) / 100;
  }
}

// The outer line uses the height of the shape, not the baseline of the
// text inside it. Match the object type of a DrawingML text box.
function asInlineBox(box: CanvasElement) {
  if (box.type === "text") box.type = "card";
  return box;
}

function parseVmlStyle(styleStr: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!styleStr) return result;
  for (const part of styleStr.split(";")) {
    const idx = part.indexOf(":");
    if (idx !== -1) {
      const k = part.substring(0, idx).trim().toLowerCase();
      const v = part.substring(idx + 1).trim();
      result[k] = v;
    }
  }
  return result;
}

function parsePt(valStr?: string): number {
  if (!valStr) return 0;
  const s = valStr.trim().toLowerCase();
  const num = parseFloat(s);
  if (isNaN(num)) return 0;
  if (s.endsWith("in")) return num * 72;
  if (s.endsWith("cm")) return num * 28.3464567;
  if (s.endsWith("mm")) return num * 2.83464567;
  if (s.endsWith("px")) return num * 0.75;
  if (s.endsWith("emu")) return num / 12700;
  return num;
}

const cellIdPattern = /^(.+)_c_(\d+)_(\d+)$/;

function runningStory(id: string | undefined, page: number): CanvasElement["wordStory"] {
  const match = id?.match(/^(header|footer)_(\d+)_(\d+)$/);
  if (!match || Number(match[2]) !== page) return;
  const index = Number(match[3]);
  if (Number.isSafeInteger(index)) return { kind: match[1] === "header" ? "header" : "footer", index };
}

type WordCellContent = Pick<CanvasTableCell, "textRuns" | "paragraphs" | "paragraphLayouts" | "align" | "firstLineLeadingPt">;
type VmlElement = CanvasElement & {
  cellContent?: WordCellContent;
  cellOutline?: CanvasBorder;
  gridBorder?: CanvasBorder;
  tableHeaderRows?: number;
  tableGrid?: string;
};

function readGridBorder(xml: string, color: string, widthPt: number): CanvasBorder {
  const stroke = parseXmlAttributes(xml.match(/<v:stroke\b[^>]*>/)?.[0] ?? "");
  // Word writes a short dotted line as a numeric dash pattern on save.
  const style = stroke.linestyle === "thinThin" ? "DOUBLE_SLIM" :
    /^(?:shortdot|dot|1\s+1)$/i.test(stroke.dashstyle) ? "DOT" :
    stroke.dashstyle && stroke.dashstyle !== "solid" ? "DASH" : "SOLID";
  return { color, widthPt, style };
}

function flatCellContent(elem: CanvasElement): WordCellContent {
  // Split multi-line runs cleanly on \n for HWPX cell paragraphs
  const cellParagraphs: CanvasTextRun[][] = [[]];
  for (const run of elem.textRuns || []) {
    const lines = run.text.split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) cellParagraphs.push([]);
      const picture = i === 0 ? run.inlinePicture : undefined;
      if (lines[i].length > 0 || lines.length === 1 || picture) {
        cellParagraphs[cellParagraphs.length - 1].push({ ...run, text: lines[i], inlinePicture: picture });
      }
    }
  }
  const nonEmptyParas = cellParagraphs.filter((p) => p.length > 0);
  return {
    textRuns: elem.textRuns ?? [], paragraphs: nonEmptyParas.length > 1 ? nonEmptyParas : undefined,
    align: elem.paragraphAlign ?? "left",
  };
}

interface WordParagraphSpacing {
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  zeroBeforeLines?: boolean;
  zeroAfterLines?: boolean;
  autoBefore?: boolean;
  autoAfter?: boolean;
  lineHeightPt?: number;
  lineHeightRule?: "exact" | "atLeast" | "auto";
  lineHeightPct?: number;
}

interface PartialParagraphStyle extends WordIndent, WordFonts, WordParagraphSpacing {
  tabStops?: WordTabStop[];
  multipleTabs?: boolean;
  defaultTabPt?: number;
  decimalSymbol?: string;
  vanish?: boolean;
  kerningMinPt?: number;
  letterSpacingPt?: number;
  textScalePct?: number;
  numId?: string;
  listLevel?: number;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  align?: "left" | "center" | "right" | "justify";
  paragraphStyleId?: string;
  contextualSpacing?: boolean;
  pageBreakBefore?: boolean;
  keepLines?: boolean;
  keepNext?: boolean;
  widowControl?: boolean;
  wordWrap?: boolean;
}


function runTextScale(xml: string) {
  const tag = xml.match(/<w:w\b[^>]*>/)?.[0];
  return tag ? readWordScale(parseXmlAttributes(tag)) : undefined;
}

function runLetterSpacingPt(xml: string): number | undefined {
  const tag = xml.match(/<w:spacing\b[^>]*>/)?.[0];
  if (!tag) return;
  const twips = parseXmlAttributes(tag)["w:val"];
  if (/^[+-]?\d+$/.test(twips)) return Number(twips) / 20;
}

function kerningThreshold(xml: string) {
  const tag = xml.match(/<w:kern\b[^>]*>/)?.[0];
  if (!tag) return;
  const value = Number(parseXmlAttributes(tag)["w:val"]);
  if (Number.isInteger(value) && value >= 0) return value / 2;
}

function resolveWordAlign(pXml: string): "left" | "center" | "right" | "justify" | undefined {
  const jcMatch = pXml.match(/<w:jc\b[\s\S]*?>/);
  if (!jcMatch) return undefined;
  const jc = parseXmlAttributes(jcMatch[0])["w:val"];
  if (jc === "center" || jc === "right" || jc === "justify" || jc === "left") return jc;
  if (jc === "both") return "justify";
  return undefined;
}

/** A paragraph contributes its own side of the gap unless it suppresses that side for a like style. */
function paragraphSpacing(previous: PartialParagraphStyle | undefined, current: PartialParagraphStyle) {
  const same = previous && previous.paragraphStyleId === current.paragraphStyleId;
  const after = same && previous.contextualSpacing ? 0 : previous?.spaceAfterPt ?? 0;
  const before = same && current.contextualSpacing ? 0 : current.spaceBeforePt ?? 0;
  return { before, after };
}

function paragraphGap(previous: PartialParagraphStyle | undefined, current: PartialParagraphStyle): number {
  const { before, after } = paragraphSpacing(previous, current);
  return Math.max(0, before, after);
}

function wordCompatibilityMode(settings?: string) {
  for (const [tag] of settings?.matchAll(/<w:compatSetting\b[^>]*>/g) ?? []) {
    const attrs = parseXmlAttributes(tag);
    if (attrs["w:name"] !== "compatibilityMode" || attrs["w:uri"] !== "http://schemas.microsoft.com/office/word") continue;
    const mode = Number(attrs["w:val"]);
    if (Number.isSafeInteger(mode) && mode > 0) return mode;
  }
}

/** A single Word section can reflow only if its page geometry is representable. */
function supportsBodyFlow(
  body: string, properties: string, size: { width: number; height: number }, margin: CanvasDocument["marginsPt"],
  images: Map<string, string>
) {
  const attrs = (tag: string) => parseXmlAttributes(properties.match(new RegExp(`<w:${tag}\\b[^>]*>`))?.[0] ?? "");
  if (size.width > 1584 || size.height > 1584 || Object.values(margin).some(n => n < 0) ||
      size.width - margin.left - margin.right < 40 || size.height <= margin.top + margin.bottom ||
      Number(attrs("cols")["w:num"] ?? 1) !== 1 || Number(attrs("pgMar")["w:gutter"] ?? 0) !== 0 ||
      (attrs("vAlign")["w:val"] ?? "top") !== "top") return false;
  // The canvas can contain independent objects and partially decoded stories.
  // Do not mistake those fragments for a complete native body.
  if (/<wp:anchor\b|<w:(?:object|txbxContent|fldChar|fldSimple|tab|col|altChunk|sym|footnoteReference|endnoteReference|headerReference|footerReference)\b/.test(body)
    || /<w:br\b[^>]*w:type=["'](?:column|page)["']|<a:xfrm\b[^>]*\s(?:rot|flipH|flipV)=/.test(body)) return false;
  if (!body.includes("<w:pict")) return true;
  // A VML container can hold several objects. Keep complex drawings,
  // fallbacks and incomplete picture relationships on the fixed layout.
  if (/<mc:AlternateContent\b|<v:(?:group|skew)\b/.test(body)) return false;
  for (const part of paragraphObjects(body)) {
    if (part.kind !== "pict") continue;
    const shapes = outerVmlShapes(part.xml);
    if (!shapes.length || shapes.length !== (part.xml.match(/<v:imagedata\b/g)?.length ?? 0)) return false;
    for (const { xml } of shapes) {
      if (!vmlPicture(xml) || !inlineVmlObject(xml, images)) return false;
      const style = parseVmlStyle(parseXmlAttributes(xml.match(/^<[^>]+>/)?.[0] ?? "").style ?? "");
      if (style.rotation || style.flip) return false;
    }
  }
  return true;
}

/** Every imported fragment must belong to the same editable paragraph. */
function bodyParagraph(
  xml: string, parts: CanvasElement[], style: PartialParagraphStyle, width: number, allowAuto = false
): CanvasWordParagraph | undefined {
  const first = parts[0];
  const text = parts.find(e => e.type === "text");
  const { lineHeightRule, spaceBeforePt = 0, spaceAfterPt = 0, keepNext, keepLines, widowControl, wordWrap } = style;
  if (!text || style.contextualSpacing || style.pageBreakBefore || spaceBeforePt < 0 || spaceAfterPt < 0 ||
      (lineHeightRule !== "exact" && !text.autoLineSpacingPct && !(allowAuto && lineHeightRule === "auto"))) return;

  const paragraphId = inlineParagraphId(first);
  if (paragraphId ? parts.some(e => inlineParagraphId(e) !== paragraphId) : parts.length !== 1) return;
  // In particular, trailing blank lines can be represented by a vertical gap
  // alone. They cannot be removed when switching to flowing paragraphs.
  if ((xml.match(/<(?:wp:inline|v:imagedata)\b/g)?.length ?? 0) !== parts.filter(e => e.type === "image" && e.imageRef).length) return;
  if (paragraphId && (xml.match(/<w:(?:br|cr)\b/g)?.length ?? 0) !== parts.filter(e => e.inlineRow?.hardBreakBefore).length) return;
  // Negative or oversized insets were clamped by the page layout. They
  // no longer describe the original paragraph's available line width.
  const left = style.leftTwips ?? 0;
  const firstLine = style.firstLineTwips ?? 0;
  if (left + Math.min(0, firstLine) < 0 || (style.rightTwips ?? 0) < 0 ||
      left + Math.max(0, firstLine) + (style.rightTwips ?? 0) > (width - 1) * 20) return;
  return {
    id: paragraphId ?? first.id, indent: wordIndent(style, undefined, width),
    spaceBeforePt, spaceAfterPt, keepNext, keepLines, widowControl, wordWrap,
  };
}

function paragraphBreakProperties(pPr: string): PartialParagraphStyle {
  const contextualSpacing = isWordToggleEnabled(pPr, "w:contextualSpacing");
  const pageBreakBefore = isWordToggleEnabled(pPr, "w:pageBreakBefore");
  const keepLines = isWordToggleEnabled(pPr, "w:keepLines");
  // A tracked revision stores the previous paragraph properties at the end.
  const keepNext = isWordToggleEnabled(pPr.split(/<w:pPrChange\b/, 1)[0], "w:keepNext");
  const widowControl = isWordToggleEnabled(pPr, "w:widowControl");
  const wordWrap = isWordToggleEnabled(pPr, "w:wordWrap");
  return {
    ...(wordWrap !== undefined && { wordWrap }),
    ...(contextualSpacing !== undefined && { contextualSpacing }),
    ...(pageBreakBefore !== undefined && { pageBreakBefore }),
    ...(keepNext !== undefined && { keepNext }),
    ...(keepLines !== undefined && { keepLines }), ...(widowControl !== undefined && { widowControl }),
  };
}

function parseParagraphSpacing(xml: string): WordParagraphSpacing {
  const spMatch = xml.match(/<w:spacing\b[\s\S]*?>/);
  if (!spMatch) return {};
  const attrs = parseXmlAttributes(spMatch[0]);
  const res: WordParagraphSpacing = {};
  for (const [side, points, zeroLines, auto] of [
    ["w:before", "spaceBeforePt", "zeroBeforeLines", "autoBefore"],
    ["w:after", "spaceAfterPt", "zeroAfterLines", "autoAfter"],
  ] as const) {
    const twips = parseInt(attrs[side], 10);
    if (!isNaN(twips)) res[points] = twips / 20;
    // Zero lines needs no font metrics. A later twip value can replace an
    // inherited zero, but loses to an explicit zero at its own level.
    const lines = attrs[side + "Lines"]?.trim();
    if (lines && /^[+-]?\d+$/.test(lines)) res[zeroLines] = Number(lines) === 0;
    else if (res[points] !== undefined) res[zeroLines] = false;
    const automatic = attrs[side + "Autospacing"]?.trim();
    if (automatic && /^(?:0|1|true|false|on|off)$/i.test(automatic)) {
      res[auto] = /^(?:1|true|on)$/i.test(automatic);
    }
  }
  if (attrs["w:line"]) {
    const v = parseInt(attrs["w:line"], 10);
    const rule = attrs["w:lineRule"] || "auto";
    if (!isNaN(v) && v > 0) {
      if (rule === "exact") {
        res.lineHeightPt = v / 20;
        res.lineHeightRule = "exact";
      } else if (rule === "atLeast") {
        res.lineHeightPt = v / 20;
        res.lineHeightRule = "atLeast";
      } else {
        // Auto spacing is in 240ths of a single line. Keep half-percent
        // steps in Canvas so a Word round trip can recover the exact value.
        res.lineHeightRule = "auto";
        res.lineHeightPct = v / 2;
      }
    }
  }
  return res;
}

/** Only a break in the outer paragraph advances the document's page. */
function splitParagraphAtPageBreaks(pXml: string, columnBreaks?: Set<number>): string[] {
  if (!pXml.includes("<w:br") || (!columnBreaks && !pXml.includes("page"))) return [pXml];
  const opening = pXml.match(/^<w:p(?:\s[^>]*)?>/)?.[0];
  if (!opening) return [pXml];
  const inner = pXml.slice(opening.length, -"</w:p>".length);
  const props = inner.match(/^\s*<w:pPr\b[^>]*\/>|^\s*<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/)?.[0] ?? "";
  const content = inner.slice(props.length);
  const pages: string[] = [];
  let embeddedDepth = 0;
  let runPrefix = "";
  let cursor = 0;
  let prefix = opening + props;
  for (const token of content.matchAll(/<\/?w:(pict|drawing|r|br)\b[^>]*>/g)) {
    const [tag, name] = token;
    const closing = tag.startsWith("</");
    if (name === "pict" || name === "drawing") {
      if (!tag.endsWith("/>")) embeddedDepth += closing ? -1 : 1;
      continue;
    }
    if (embeddedDepth) continue;
    if (name === "r") {
      runPrefix = "";
      if (!closing && !tag.endsWith("/>")) {
        const after = token.index + tag.length;
        const runProps = content.slice(after).match(/^\s*<w:rPr\b[^>]*\/>|^\s*<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/);
        runPrefix = tag + (runProps?.[0] ?? "");
      }
    } else if (!closing) {
      const type = parseXmlAttributes(tag)["w:type"];
      if (type === "column" && columnBreaks) columnBreaks.add(pages.length + 1);
      else if (type !== "page") continue;
      pages.push(prefix + content.slice(cursor, token.index) + (runPrefix ? "</w:r>" : "") + "</w:p>");
      cursor = token.index + tag.length;
      prefix = opening + props + runPrefix;
    }
  }
  if (!pages.length) return [pXml];
  pages.push(prefix + content.slice(cursor) + "</w:p>");
  return pages;
}

/** Resolve run properties without scanning the drawing or requiring a text token. */
function wordRunStyle(rXml: string, paragraphStyle: PartialParagraphStyle, styleSheet: WordStyleSheet) {
  const styleRef = rXml.match(/<w:rStyle\b[^>]*>/)?.[0];
  const runStyle = styleRef && styleSheet.styles.get(parseXmlAttributes(styleRef)["w:val"]);
  const inherited = runStyle ? { ...paragraphStyle, ...runStyle } : paragraphStyle;

  const direct = styleSheet.fonts.read(rXml);
  const eastAsiaFontFamily = direct.eastAsiaFontFamily ?? inherited.eastAsiaFontFamily;
  const highAnsiFontFamily = direct.highAnsiFontFamily ?? inherited.highAnsiFontFamily;
  const specifiedFont = direct.fontFamily ?? inherited.fontFamily ?? highAnsiFontFamily ?? eastAsiaFontFamily;
  const fontFamily = specifiedFont ?? "Pretendard";

  const szMatch = rXml.match(/<w:sz\b[\s\S]*?>/) || rXml.match(/<w:szCs\b[\s\S]*?>/);
  let fontSizePt = inherited?.fontSizePt ?? 10;
  if (szMatch) {
    const szAttrs = parseXmlAttributes(szMatch[0]);
    if (szAttrs["w:val"]) {
      const parsedSz = readWordFontSize(szAttrs);
      if (!isNaN(parsedSz) && parsedSz > 0) fontSizePt = parsedSz;
    }
  }

  const colorMatch = rXml.match(/<w:color\b[\s\S]*?>/);
  let color = inherited?.color || "#000000";
  if (colorMatch) {
    const cAttrs = parseXmlAttributes(colorMatch[0]);
    color = styleSheet.theme.resolve(cAttrs, "val") ?? color;
  }

  const boldFlag = isWordToggleEnabled(rXml, "w:b");
  const bold = boldFlag !== undefined ? boldFlag : Boolean(inherited?.bold);
  const italicFlag = isWordToggleEnabled(rXml, "w:i");
  const italic = italicFlag !== undefined ? italicFlag : Boolean(inherited?.italic);
  const underline = isWordToggleEnabled(rXml, "w:u") ?? inherited.underline;
  const scale = runTextScale(rXml);
  const strike = isWordToggleEnabled(rXml, "w:strike") ?? inherited.strike;

  return {
    fontFamily,
    ...(!specifiedFont && { wordImplicitFont: fontFamily }),
    eastAsiaFontFamily,
    highAnsiFontFamily,
    fontSizePt,
    fontWeight: bold ? 700 : 400,
    kerningMinPt: kerningThreshold(rXml) ?? inherited.kerningMinPt,
    italic: italic || undefined,
    underline: underline || undefined,
    strike: strike || undefined,
    color,
    lineHeightPt: inherited.lineHeightPt,
    lineHeightRule: inherited?.lineHeightRule,
    lineHeightPct: inherited?.lineHeightPct,
    textScalePct: scale?.textScalePct ?? inherited.textScalePct,
    wordFitScalePct: scale?.wordFitScalePct,
    letterSpacingPt: runLetterSpacingPt(rXml) ?? inherited.letterSpacingPt,
  };
}

function inlineDrawing(xml: string) {
  return xml.match(/<wp:(anchor|inline)\b/)?.[1] === "inline";
}

function paragraphObjects(xml: string) {
  return outerWordElements<"pict" | "drawing">(xml, /<\/?w:(pict|drawing)(?:\s[^>]*?)?\/?>/g);
}

/** A picture inside a text box must not put its outer paragraph on the
 * inline path, or return the text after the inner drawing to body flow. */
function paragraphContent(xml: string) {
  let text = "", drawings = "", picts = "", cursor = 0, inline = false;
  for (const object of paragraphObjects(xml)) {
    text += xml.slice(cursor, object.start);
    cursor = object.start + object.xml.length;
    if (object.kind === "pict") picts += object.xml;
    else {
      drawings += object.xml;
      inline ||= inlineDrawing(object.xml);
    }
  }
  text += xml.slice(cursor);
  return { text, drawings, picts, inline };
}

/** Split around pictures while keeping both halves of an enclosing text run valid. */
function* paragraphParts(xml: string, style: PartialParagraphStyle, sheet: WordStyleSheet) {
  let cursor = 0;
  let runPrefix = "";
  // A text box may contain another drawing. Keep its whole story inside
  // the outer object, including when the outer object is hidden.
  for (const object of paragraphObjects(xml)) {
    const chunk = runPrefix + xml.slice(cursor, object.start);
    const lastRun = [...chunk.matchAll(/<\/?w:r(?:\s[^>]*)?\/?>/g)].at(-1);
    const open = lastRun && !lastRun[0].startsWith("</") && !lastRun[0].endsWith("/>");
    runPrefix = "";
    let properties: string | undefined;
    if (open) {
      const runBody = chunk.slice(lastRun.index + lastRun[0].length);
      properties = runBody.match(/^\s*<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/)?.[0];
      runPrefix = lastRun[0] + (properties ?? "");
    }
    yield { kind: "text" as const, xml: open ? chunk + "</w:r>" : chunk };
    const inlinePictureStyle = properties && (object.kind === "drawing"
      ? inlineDrawing(object.xml) : object.xml.includes("<v:imagedata"))
      ? wordRunStyle(properties, style, sheet) : undefined;
    yield { kind: object.kind, xml: object.xml, inlinePictureStyle };
    cursor = object.start + object.xml.length;
  }
  yield { kind: "text" as const, xml: runPrefix + xml.slice(cursor) };
}

/** Oversized fixed-line drawings need the independent boxes used for VML and floating objects. */
function fitsInlineLines(xml: string, style: PartialParagraphStyle, shapes: string[]): boolean {
  if (style.lineHeightRule === "exact" && style.lineHeightPt) {
    for (const [inline] of xml.matchAll(/<wp:inline\b[^>]*>[\s\S]*?<\/wp:inline>/g)) {
      const extent = inline.match(/<wp:extent\b[^>]*>/)?.[0];
      const height = extent && Number(parseXmlAttributes(extent).cy);
      if (!height || height > style.lineHeightPt * 12700) return false;
    }
    for (const shape of shapes) {
      if (!vmlPicture(shape)) continue;
      const attrs = parseXmlAttributes(shape.match(/^<[^>]+>/)?.[0] ?? "");
      const height = parsePt(parseVmlStyle(attrs.style ?? "").height);
      if (!height || height > style.lineHeightPt) return false;
    }
  }
  return true;
}

const manualLineBreak = /<w:(?:br|cr)\b|<w:t\b[^>]*>[^<]*[\r\n]/;

/** A standalone multiline run is already an editable text box. A break
 * inside a run shared with a picture needs physical line layout instead. */
function hasSeparateMultilineText(xml: string) {
  for (const [run] of xml.matchAll(/<w:r[\s>][\s\S]*?<\/w:r>/g)) {
    if (/<w:(drawing|pict)\b/.test(run) || !manualLineBreak.test(run)) continue;
    const tokens = run.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>|<w:(?:br|cr)\b[^>]*>/g);
    const text = Array.from(tokens, m => m[1] ?? "\n").join("");
    if (text.split(/[\r\n]+/).filter(Boolean).length > 1) return true;
  }
  return false;
}

/** Oversized pictures stay separate, but text and pictures still share
 * the measured width, alignment and advance of their physical line. */
function inlineParagraphLayout(
  xml: string, style: PartialParagraphStyle, inline: boolean, label: WordListLabel | undefined,
  inlineShapes: string[], shapeCount: number
) {
  const anchored = xml.includes("<wp:anchor") ||
    (xml.includes("<w:pict") && (!inlineShapes.length || inlineShapes.length !== shapeCount));
  const fits = inline && fitsInlineLines(xml, style, inlineShapes);
  const indented = !!(style.leftTwips || style.rightTwips || style.firstLineTwips);
  const manual = manualLineBreak.test(xml);
  const independent = inline && !fits && !anchored && !label;
  const tabbed = /<w:tab\s*\/?>|<w:ptab\b/.test(xml);
  const groupedText = independent && !indented && !tabbed && manual && hasSeparateMultilineText(xml);
  const separatePictures = independent && !groupedText && (!tabbed || !!leftTabStops(style));
  const reflow = fits || separatePictures;
  const splitLines = reflow && manual;
  return { anchored, reflow, separatePictures, splitLines, groupedText: groupedText && !style.numId };
}

// Paragraph properties precede the runs. When omitted or empty, a text box
// inside a run may still contain a separate paragraph with its own properties.
function paragraphProperties(xml: string): string {
  return xml.match(/^\s*<w:p\b[^>]*>\s*(<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>))/)?.[1] ?? "";
}

function paragraphMark(pXml: string) {
  const mark = paragraphProperties(pXml).match(/<w:rPr\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:rPr>)/)?.[1];
  const markSize = Number(parseXmlAttributes(mark?.match(/<w:sz\b[^>]*>/)?.[0] ?? "")["w:val"]) / 2;
  return { mark, markSize };
}

// Preserve the mark separately from the break. When two breaks are
// consecutive, the intervening empty line still belongs to the second break.
function endMarkRun(xml: string, runs: CanvasTextRun[], style: PartialParagraphStyle, sheet: WordStyleSheet) {
  if (runs.length && !/[\r\n]$/.test(runs.at(-1)!.text)) return;
  const { mark } = paragraphMark(xml);
  if (!mark || !/<w:(?:sz|rFonts|rStyle)\b/.test(mark)) return;
  const run: CanvasTextRun = { ...wordRunStyle(mark, style, sheet), text: "", paragraphMark: true };
  if (runs.length) runs.push(run);
  return run;
}

/** Keep manual breaks in their runs. Mark real paragraph boundaries separately,
 * even for adjacent blank paragraphs or after a terminal break. */
function finishShapeParagraph(
  xml: string, runs: CanvasTextRun[], style: PartialParagraphStyle, sheet: WordStyleSheet,
  last: boolean, indent?: CanvasParagraphIndent, keepEmptyMark = false
) {
  const mark = endMarkRun(xml, runs, style, sheet);
  // A page fragment can contain just the paragraph mark of a blank line.
  if (mark && !runs.length && (indent || keepEmptyMark)) runs.push(mark);
  if (!indent) return;
  runs.push({ text: last ? "" : "\n", shapeParagraphEnd: {
    align: style.align ?? "left", wordWrap: style.wordWrap, breakHangulWords: breakHangulWords(style, runs),
    paragraphIndent: indent, spaceBeforePt: style.spaceBeforePt ?? 0, spaceAfterPt: style.spaceAfterPt ?? 0,
    lineHeightPt: style.lineHeightPt, lineHeightRule: style.lineHeightRule, lineHeightPct: style.lineHeightPct,
    fontSizePt: mark?.fontSizePt ?? style.fontSizePt,
  } });
}

function nonzeroIndent(indent: CanvasParagraphIndent) {
  return indent.leftPt || indent.rightPt || indent.firstLinePt ? indent : undefined;
}

function breakHangulWords(style: PartialParagraphStyle, runs: CanvasTextRun[]) {
  if (style.wordWrap === false && (wordHangulProjection(runs)?.runs ?? runs).some(r => /[가-힣]/u.test(r.text))) return true;
  return undefined;
}

/** A drawing splits the XML into text chunks, but the tab ruler spans the entire line. */
function measureParagraphTabs(
  runs: CanvasTextRun[], tokens: Set<CanvasTextRun>, style: PartialParagraphStyle, width: number
) {
  const stops = leftTabStops(style);
  if (!stops) return;
  const tabs = new Set(runs.flatMap((r, i) => tokens.has(r) ? [i] : []));
  if (tabs.size) measureLeftTabs(runs, tabs, stops, width, breakHangulWords(style, runs));
}

function captionFace(text: CanvasTextRun) {
  return /\p{Script=Hangul}/u.test(text.text) ? text.eastAsiaFontFamily ?? text.fontFamily : text.fontFamily;
}

/** A fragment can start and end with icons from different hard lines.
 * Word has a single paragraph mark. Give the first line's break its own
 * face and size without changing the picture or any following text. */
function markCaptionBreak(runs: CanvasTextRun[], text: CanvasTextRun, after = -1) {
  const index = runs.findIndex((run, i) => i > after && !run.inlinePicture && run.text);
  const run = runs[index];
  const br = run?.text.match(/^(?:\r\n?|\n)/)?.[0];
  if (!br) return;
  const fontFamily = captionFace(text);
  const mark = { ...run, text: br, fontFamily, eastAsiaFontFamily: text.eastAsiaFontFamily,
    highAnsiFontFamily: text.highAnsiFontFamily, fontSizePt: text.fontSizePt };
  const rest = run.text.slice(br.length);
  runs.splice(index, 1, mark, ...(rest ? [{ ...run, text: rest }] : []));
}

/** Measure pictures as one character each in both cells and textboxes. */
function measurePictureParagraph(
  runs: CanvasTextRun[], style: PartialParagraphStyle, width: number, indent: CanvasParagraphIndent,
  target: "cell" | "flow" = "cell", pictureMark?: CanvasTextRun,
  continuation?: CaptionContinuation, hasNextParagraph = false
) {
  const box = wordTextBox(0, width, indent);
  // The enclosing run can carry an arbitrary editing font. Measure the
  // object using its extent and the paragraph metrics, as for a bare image.
  const measured = runs.length ? runs.map(run => run.inlinePicture
    ? { ...style, inlinePicture: run.inlinePicture, text: "\uFFFC" + run.text } : run)
    : [{ ...style, text: " " }];
  const split = breakHangulWords(style, runs);
  const lines = wordTextLines(measured, box.followingWidth, box.firstWidth, split);
  const inset = nonzeroIndent(indent);
  const fixed = style.lineHeightRule === "exact" ? style.lineHeightPt : undefined;
  const size = (r: CanvasTextRun) => r.inlinePicture?.heightPt ?? r.fontSizePt ?? 10;
  const tallest = fixed ? runs.reduce((h, r) => Math.max(h, size(r)), 0) : 0;
  const firstLineLeadingPt = runs.length ? wordFirstLineLeading(measured, lines[0].end) : undefined;
  // A fixed line shorter than its font still has a known text offset of zero.
  // Keep that boundary for adjacent paragraphs, but don't infer a baseline
  // when an inline picture and its text don't fit the line.
  const measuredFixed = fixed && tallest && (tallest <= fixed || !runs.some(r => r.inlinePicture));
  const wrappedLines: CanvasCellParagraph["wrappedLines"] = measuredFixed && lines.length > 1
    ? { count: lines.length, firstLineLeadingPt: firstLineLeadingPt ?? 0 } : undefined;
  const unmeasured = continuation?.start === "unmeasured" || continuation?.end === "unmeasured";
  const autoLines = unmeasured ? undefined
    : pictureMark && !continuation ? wordBarePictureLines(pictureMark, measured, lines, hasNextParagraph)
    : style.lineHeightRule === "auto"
      ? measureWordAutoLines(runs, lines, style.lineHeightPct ?? 120, target, split,
        pictureMark && continuation ? { ...continuation, mark: pictureMark } : continuation)
      : undefined;
  if (wrappedLines && fixed && tallest <= fixed * 0.8 && runs.some(r => size(r) !== tallest)) {
    const slice = wordRunSlicer(measured);
    const onlyPictures = runs.some(r => r.inlinePicture) && runs.every(r => !/[^\r\n]/.test(r.text));
    const boxes = lines.map(({ start, end }) => {
      // An empty line gets its height from the break that ends it.
      // For an unmarked terminal line, use the preceding break as on export.
      const span = slice(start, end, onlyPictures && start === end);
      return {
        start, heightPt: span.reduce((max, r) => Math.max(max, size(r)), 0),
        hasPicture: span.some(r => r.inlinePicture) || undefined,
      };
    });
    if (boxes.every(box => box.heightPt > 0)) wrappedLines.boxes = boxes;
  }
  return {
    lines,
    paragraphIndent: measuredIndent(inset, lines),
    multiline: lines.length > 1,
    hwpxFitSingleLine: autoLines?.metrics && lines[0].fitSingleLine,
    breakHangulWords: split,
    singleLineOffsetPt: measuredFixed && lines.length === 1 ? firstLineLeadingPt ?? 0 : undefined,
    autoLines,
    wrappedLines,
    firstLineLeadingPt,
    height: autoLines?.metrics?.totalHeightPt ?? wordTextHeight(lines),
  };
}

/** A plain shape can have several fixed paragraphs. Use the same collapsed
 * gaps as the HWPX writer and infer a baseline only for a fitted box. */
function fixedShapeLeading(text: CanvasTextRun[], width: number, height: number, paragraphIndent?: CanvasParagraphIndent) {
  if (width <= 0 || !text.length || text.some(r => r.inlinePicture)) return;
  const paragraphs = wordShapeParagraphs(text) ?? [{ runs: text, layout: {
    ...text[0], paragraphIndent, spaceBeforePt: 0, spaceAfterPt: 0, breakHangulWords: undefined,
  } }];
  let total = 0, after = 0, leading = 0;
  for (const [index, { runs, layout }] of paragraphs.entries()) {
    if (layout.lineHeightRule !== "exact" || !layout.lineHeightPt || !runs.length) return;
    const box = wordTextBox(0, width, layout.paragraphIndent);
    const lines = wordTextLines(runs, box.followingWidth, box.firstWidth, layout.breakHangulWords);
    if (!index) leading = wordFirstLineLeading(runs, lines[0].end) ?? 0;
    total += Math.max(after, layout.spaceBeforePt) + lines.length * layout.lineHeightPt;
    after = layout.spaceAfterPt;
  }
  if (Math.abs(total + after - height) < 0.05) return leading;
}

/** Measure the text and pictures as a continuous stream, then recover the original objects. */
function wrapInlineRow(parts: CanvasElement[], width: number, firstWidth: number, split: boolean, manual: boolean) {
  const text = parts.find(p => p.type === "text");
  const format = text?.textRuns?.[0];
  if (!text || !format) return;
  const pictures: CanvasElement[] = [];
  const exact = format.lineHeightRule === "exact" ? format.lineHeightPt : undefined;
  const runs: CanvasTextRun[] = [];
  for (const part of parts) {
    if (part.type === "image" && part.imageRef && !part.rotation && part.imageScaleMode !== "FIT") {
      pictures.push(part);
      runs.push({ ...format, text: "\uFFFC", listTabWidthPt: undefined, inlinePicture: {
        imageRef: part.imageRef, widthPt: part.bounds.width, heightPt: part.bounds.height,
      } });
    } else if (part.type === "text" && part.textRuns?.length) {
      if (exact && part.textRuns.some(r => (r.fontSizePt ?? 10) > exact)) return;
      runs.push(...part.textRuns);
    } else {
      return;
    }
  }

  const lines = wordTextLines(runs, width, firstWidth, split);
  if (!pictures.length && lines.length === 1) return;
  const auto = format.lineHeightRule === "auto" && lines.length > 1
    ? wordPictureLine(runs, pictures.reduce((h, p) => Math.max(h, p.bounds.height), 0),
      format.lineHeightPct ?? 120, lines) : undefined;
  const takeRuns = wordRunSlicer(runs);
  let picture = 0;
  let fragment = 0;
  const rows = lines.map((line, index) => {
    const row: CanvasElement[] = [];
    let chunk: CanvasTextRun[] = [];
    const flushText = (last = false) => {
      if (!chunk.length) return;
      const w = Math.min(index ? width : firstWidth, Math.max(1, wordTextWidth(chunk, last)));
      const height = chunk.reduce((h, r) => Math.max(h, wordLineHeight(r)), 0);
      const id = fragment ? text.id + "_span_" + fragment : text.id;
      fragment++;
      row.push({ ...text, id, textRuns: chunk, bounds: { x: 0, y: 0, width: w, height } });
      chunk = [];
    };
    for (const run of takeRuns(line.start, line.end)) {
      if (run.inlinePicture) {
        flushText();
        row.push(pictures[picture++]);
      } else {
        chunk.push(run);
      }
    }
    flushText(true);
    return row;
  });
  const nominal = manual && !auto && pictures.length && format.lineHeightRule === "auto"
    ? nominalPictureWrap(runs, lines, format.lineHeightPct ?? 120) : undefined;
  return { rows, lines, auto, nominal };
}

/** Keep unsupported drawings separate and wrap only at existing object boundaries. */
function objectRows(parts: CanvasElement[], width: number, firstWidth: number) {
  const rows: CanvasElement[][] = [];
  let start = 0, used = 0;
  for (const [i, part] of parts.entries()) {
    if (i > start && used + part.bounds.width > (start ? width : firstWidth)) {
      rows.push(parts.slice(start, i));
      start = i;
      used = 0;
    }
    used += part.bounds.width;
  }
  rows.push(parts.slice(start));
  return rows;
}

function pictureParagraphMark(
  text: string, style: PartialParagraphStyle, sheet: WordStyleSheet, label?: WordListLabel
): CanvasTextRun | undefined {
  if (style.lineHeightRule !== "auto" || label) return;
  // A tab stop in pPr is not a tab character in a run.
  const content = text.replace(paragraphProperties(text), "");
  if (/<m:oMath\b|<w:t\b[^>]*>[^<]+<\/w:t>|<w:(?:p?tab|sym|fldChar|fldSimple|noBreakHyphen|softHyphen)\b/.test(content)) return;
  return { ...wordRunStyle(paragraphMark(text).mark ?? "", style, sheet), text: "", paragraphMark: true };
}

interface InlineLayout {
  pictureMark?: CanvasTextRun;
  tabTokens?: Set<CanvasTextRun>;
  separatePictures?: boolean;
  groupHeightLimit?: number;
  id?: string;
  indent?: CanvasParagraphIndent;
  reflow: boolean;
  manual: boolean;
  emptyHeight: number;
}

/** Text next to a separate picture is rendered in its own box. Keep the
 * first line's ascent in sync with its height when tab widths change. */
function measureInlineTextBox(
  element: CanvasElement, runs: CanvasTextRun[], style: PartialParagraphStyle, separatePictures?: boolean
) {
  const width = element.bounds.width;
  const lines = wordTextLines(runs, width, width, style.wordWrap === false);
  element.bounds.height = wordTextHeight(lines);
  if (separatePictures) element.firstLineLeadingPt = wordFirstLineLeading(runs, lines[0].end);
}

interface InlineRow {
  elements: CanvasElement[];
  height: number;
  extraAfterPt?: number;
  measured?: ReturnType<typeof wordPictureLine>;
  nominal?: ReturnType<typeof nominalPictureWrap>;
  index?: number;
  plainLines?: ReturnType<typeof wordTextLines>;
  wrapInsetPt?: number;
  baseIndent?: CanvasParagraphIndent;
  emptyRun?: CanvasTextRun;
  manual?: { leading: number; em: number; text: CanvasElement };
}

/** Splitting a fixed paragraph into boxes can move the ruler by its
 * first-line indent. Share it only when every line fits the same pitch. */
function linkFixedTabRows(rows: InlineRow[], box: ReturnType<typeof wordTextBox>, height: number, rowId?: string) {
  if (rows.length < 2 || box.followingWidth !== box.width) return;
  let size = 0, picture = 0;
  for (const row of rows) {
    if (row.index || row.height !== height || !row.elements.some(e => e.type === "text")) return;
    for (const part of row.elements) {
      if (!part.inlineRow && row.elements.length !== 1) return;
      if (part.type === "image") picture = Math.max(picture, part.bounds.height);
      for (const run of part.textRuns ?? []) {
        const em = run.fontSizePt ?? 10;
        if (size && size !== em) return;
        size = em;
      }
    }
  }
  if (!picture || picture > size || size > height * 0.8) return;
  const first = rows[0].elements[0];
  first.paragraphIndent = box.paragraphIndent;
  for (const [i, row] of rows.entries()) {
    for (const [j, part] of row.elements.entries()) {
      part.inlineRow = {
        id: rowId ?? first.id, leftPt: box.x, widthPt: box.width, align: part.inlineRow?.align ?? part.paragraphAlign,
        hardBreakBefore: (i > 0 && j === 0) || undefined,
        firstLineLeadingPt: part.inlineRow?.firstLineLeadingPt ?? part.firstLineLeadingPt,
      };
    }
  }
}

/** Join measured soft wraps without introducing new hard breaks. */
function linkManualRows(rows: InlineRow[], nextId: () => string) {
  if (!rows.some((row, i) => i > 0 && !row.index)) return;
  // Single-line picture rows have their own identities and coordinates.
  // A manual break joins them for editing only within the current page.
  const pictureRows = rows.every(r => !r.plainLines && !r.emptyRun && !r.measured && !r.nominal);
  if (pictureRows && rows.some(r => !r.elements.some(e => e.type === "image"))) return;
  const box = rows.find(row => row.elements.length)?.elements[0].inlineRow;
  if (!box) return;
  const lines = [];
  for (const row of rows) {
    if (row.emptyRun) {
      const run = row.emptyRun;
      const empty = [{ start: 0, end: 0, height: row.height }];
      const metrics = measureWordAutoLines([run], empty, run.lineHeightPct ?? 120, "flow")?.metrics;
      if (!metrics) return;
      const text: CanvasElement = {
        id: nextId(), type: "text", style: {}, zIndex: 0,
        bounds: { x: box.leftPt, y: 0, width: box.widthPt, height: row.height },
        textRuns: [run], verticalAlign: "top", textAutoResize: "HEIGHT", paragraphIndent: row.baseIndent,
        inlineRow: { ...box, firstLineLeadingPt: metrics.firstLeadingPt },
      };
      lines.push({ text, leading: metrics.firstLeadingPt, em: run.fontSizePt ?? 10 });
      continue;
    }
    const text = row.elements.find(e => e.type === "text");
    if (!text || row.elements.some(part => !part.inlineRow)) return;
    const wrap = row.measured ?? row.nominal;
    if (wrap) {
      const { metrics } = wrap.autoLines;
      const line = wrap.boxes[row.index ?? 0];
      if (metrics.breakBeforePicture || Math.abs(row.height - line.heightPt) > 1e-6) return;
      lines.push({ text, leading: metrics.firstLeadingPt, em: line.em });
      continue;
    }
    if (!text.autoLineSpacingPct || (row.index && !row.plainLines)) return;
    const leading = text.inlineRow?.firstLineLeadingPt;
    if (leading === undefined) return;
    const em = row.elements.reduce((max, part) => part.type === "image" ? Math.max(max, part.bounds.height)
      : (part.textRuns ?? []).reduce((h, r) => Math.max(h, r.fontSizePt ?? 10), max), 0);
    lines.push({ leading, em, text });
  }
  // Only materialize empty runs when every row can share a text box.
  const id = rows[0].elements[0]?.id ?? lines[0].text.id;
  for (const [i, row] of rows.entries()) {
    row.manual = lines[i];
    if (row.emptyRun) row.elements.push(lines[i].text);
    for (const element of row.elements) {
      if (pictureRows) element.inlineRow!.paragraphId = id;
      else element.inlineRow!.id = id;
      if (row.measured || row.nominal) element.inlineRow!.firstLineLeadingPt = lines[i].leading;
    }
    if (i && !row.index) row.elements[0].inlineRow!.hardBreakBefore = true;
  }
}

/** When a page cuts through a wrap, the original paragraph's width
 * correction may no longer apply. Measure only the text that can reflow. */
function fitManualText(rows: InlineRow[]) {
  const runs = rows.flatMap((row, i) => {
    const span = row.manual!.text.textRuns!;
    // Rows store hard breaks separately. A trailing space before a hard
    // break must not be counted as a space between two Korean words.
    return i && !row.index ? [{ ...span[0], text: "\n" }, ...span] : span;
  });
  clearHangulFit(runs);
  if (!rows.some((row, i) => i > 0 && row.index)) return;
  const spaces = rows.some((row, i) => row.manual!.text.breakHangulWords ||
    (rows[i + 1]?.index && row.plainLines?.[row.index ?? 0].punctuationWrap));
  if (spaces || runs.some(r => r.fontSizePt !== runs[0].fontSizePt)) matchHangulAdvance(runs, spaces);
  else fitHangulWords(runs, rows.map(row => row.plainLines![row.index ?? 0]));
}

function setManualPageSpacing(page: InlineRow[]) {
  const text = page[0].manual!.text;
  const lines = page.map(row => row.plainLines?.[row.index ?? 0]);
  // A rounded glyph on a later hard line can set the inset for the
  // entire box. A page cut is not a wrap within this box.
  const visible = page.slice(0, -1).map((row, i) => lines[i] ?? row);
  page[0].elements[0].paragraphIndent = measuredIndent(page[0].baseIndent, visible);
  if (lines.every(line => line !== undefined)) {
    // Text-only pages reopen as ordinary paragraphs with one width rule.
    fitManualText(page);
    text.autoLineSpacingPct = flowSpacing(lines);
    text.autoLineBeforePt = undefined;
    return;
  }
  for (let i = 0; i < page.length;) {
    const { plainLines, index = 0 } = page[i];
    const count = plainLines ? Math.min(page.length - i, plainLines.length - index) : 1;
    if (plainLines && count < plainLines.length) fitManualText(page.slice(i, i + count));
    i += count;
  }
  const spacing = manualLineSpacing(page.map((row, i) => ({
    height: row.height, leading: row.manual!.leading, em: row.manual!.em, plain: lines[i],
    picture: (row.measured ?? row.nominal)?.autoLines.metrics,
  })));
  text.autoLineSpacingPct = spacing.spacingPct;
  text.autoLineBeforePt = spacing.beforePt;
  text.autoLineGapsPt = spacing.wrappedGapsPt;
}

/** An editable shape ends at a page boundary. Its first inset, line
 * spacing and picture height depend only on the lines it contains. */
function setPageSpacing(rows: InlineRow[], first: number, end: number) {
  if (rows[first]?.manual) return setManualPageSpacing(rows.slice(first, end));
  for (let i = first; i < end;) {
    const { measured, plainLines, index = 0 } = rows[i];
    if (plainLines) {
      const count = Math.min(end - i, plainLines.length - index);
      rows[i].elements[0].autoLineSpacingPct = flowSpacing(plainLines.slice(index, index + count));
      i += count;
      continue;
    }
    if (!measured) {
      i++;
      continue;
    }
    const count = Math.min(end - i, measured.boxes.length - index);
    const metrics = measured.pageMetrics(index, index + count);
    // When this page contains only mixed-size text, use the same Hangul
    // widths as an ordinary text box on reimport. A drawing on another
    // page must not widen the spaces between these words.
    if (count < measured.boxes.length && !measured.boxes.slice(index, index + count).some(line => line.picture)) {
      const runs = rows.slice(i, i + count).flatMap(r => r.elements.flatMap(e => e.textRuns ?? []));
      if (runs.some(r => r.fontSizePt !== runs[0].fontSizePt)) matchHangulAdvance(runs);
    }
    for (let j = i; j < i + count; j++) {
      for (const element of rows[j].elements) {
        if (element.inlineRow) element.inlineRow.firstLineLeadingPt = metrics.firstLeadingPt;
        if (element.type === "text") {
          element.autoLineSpacingPct = metrics.spacingPct;
          element.autoLineGapPt = metrics.gapPt;
          element.breakBeforePicture = metrics.breakBeforePicture;
        }
      }
    }
    i += count;
  }
}

/** Only the last line of a multiline label shares the picture baseline.
 * Measure the entire group before changing any object or moving to a new page. */
function picturePrefixRow(
  parts: CanvasElement[], left: number, width: number, style: PartialParagraphStyle, limit: number
): InlineRow | undefined {
  const pitch = style.lineHeightPt;
  if (!pitch || style.lineHeightRule !== "exact" || (parts.length !== 2 && parts.length !== 3)) return;
  const [prefix, picture, suffix] = parts;
  if (prefix.type !== "text" || prefix.textRuns?.length !== 1 || picture.type !== "image" ||
      !picture.imageRef || picture.rotation || picture.bounds.height <= pitch) return;
  const run = prefix.textRuns[0];
  const lines = run.text.split(/\r\n?|\n/);
  if (lines.length < 2 || (suffix && (!suffix.textRuns?.length || suffix.bounds.height !== pitch ||
      suffix.textRuns.some(r => /[\r\n]/.test(r.text) || r.fontSizePt !== run.fontSizePt)))) return;
  const beforePt = picture.bounds.height - Math.min(pitch, run.fontSizePt ?? 10);
  const height = lines.length * pitch + beforePt;
  if (height > limit + 1e-6) return;
  const suffixWidth = suffix?.textRuns ? wordTextWidth(suffix.textRuns) : 0;
  const rightPt = picture.bounds.width + suffixWidth;
  const widths = lines.map(text => wordTextWidth([{ ...run, text }]));
  const lastWidth = widths[widths.length - 1];
  if (widths.some(w => !w || w > width + 1e-6) || lastWidth + rightPt > width + 1e-6) return;

  prefix.bounds.width = lastWidth;
  prefix.bounds.height = pitch;
  if (suffix) suffix.bounds.width = suffixWidth;
  layoutInlineRow(parts, left, width, style, undefined, false, true);
  const offset = (lines.length - 1) * pitch;
  picture.bounds.y += offset;
  prefix.bounds = { x: left, y: 0, width, height };
  prefix.firstLineLeadingPt = wordFirstLineLeading([run], lines[0].length);
  prefix.paragraphAlign = style.align ?? "left";
  if (suffix) {
    suffix.bounds.y += offset;
    suffix.firstLineLeadingPt = prefix.firstLineLeadingPt;
  }
  run.pictureOnLastLine = { rightPt, beforePt };
  return { elements: parts, height };
}

/** A standalone multiline run after a tall picture can stay in one text box.
 * Only the first line needs to reserve space for the preceding objects. */
function pictureSuffixMetrics(parts: CanvasElement[], width: number, pitch?: number, heightLimit?: number) {
  if (!pitch || !heightLimit || (parts.length !== 2 && parts.length !== 3)) return;
  const prefix = parts.length === 3 ? parts[0] : undefined;
  const picture = parts[parts.length - 2], suffix = parts[parts.length - 1];
  if (suffix.type !== "text" || suffix.textRuns?.length !== 1 || picture.type !== "image" ||
      !picture.imageRef || picture.rotation || picture.bounds.height <= pitch) return;
  const tail = suffix.textRuns[0];
  if (prefix && (!prefix.textRuns?.length || prefix.bounds.height !== pitch ||
      prefix.textRuns.some(r => /[\r\n]/.test(r.text) || r.fontSizePt !== tail.fontSizePt))) return;
  const lines = tail.text.split(/\r\n?|\n/);
  const height = lines.length * pitch;
  const ascent = Math.min(pitch, tail.fontSizePt ?? 10);
  if (lines.length < 2 || picture.bounds.height + height - ascent > heightLimit) return;
  const prefixWidth = prefix?.textRuns ? wordTextWidth(prefix.textRuns) : 0;
  const firstLinePt = prefixWidth + picture.bounds.width;
  // Keep the existing fallback for empty lines and additional soft wraps.
  const widths = lines.map(text => wordTextWidth([{ ...tail, text }]));
  if (widths.some((w, i) => !w || w + (i ? 0 : firstLinePt) > width)) return;
  return { prefix, suffix, prefixWidth, firstLinePt, firstWidth: widths[0], pitch, height,
    leading: wordFirstLineLeading([tail], lines[0].length) };
}

function* measureInlineRows(
  parts: CanvasElement[], left: number, width: number, style: PartialParagraphStyle, layout: InlineLayout
) {
  if (!parts.length) {
    if (layout.emptyHeight) yield { elements: [], height: layout.emptyHeight };
    return;
  }
  const suffixMetrics = layout.groupHeightLimit && pictureSuffixMetrics(parts, width, style.lineHeightPt, layout.groupHeightLimit);
  if (suffixMetrics) {
    // Align the mixed row using only the text before the break. The rest
    // of the box uses the paragraph width and starts one line lower.
    const { prefix, suffix, prefixWidth, firstLinePt, firstWidth, pitch, leading } = suffixMetrics;
    if (prefix) {
      prefix.bounds.width = prefixWidth;
      prefix.firstLineLeadingPt = leading;
    }
    suffix.bounds.width = firstWidth;
    suffix.bounds.height = pitch;
    const { height } = layoutInlineRow(parts, left, width, style, undefined, false, true);
    suffix.bounds = { x: left, y: suffix.bounds.y, width, height: suffixMetrics.height };
    suffix.firstLineLeadingPt = leading;
    suffix.paragraphIndent = { leftPt: 0, rightPt: 0, firstLinePt };
    suffix.paragraphAlign = style.align ?? "left";
    yield { elements: parts, height: height + suffixMetrics.height - pitch };
    return;
  }
  const box = wordTextBox(left, width, layout.indent);
  const { tabTokens } = layout;
  const measureTabs = (elements: CanvasElement[], firstLinePt = 0) => {
    if (!tabTokens?.size) return;
    const runs: CanvasTextRun[] = [];
    for (const part of elements) {
      if (part.type === "image" && part.imageRef) {
        runs.push({ text: "", inlinePicture: {
          imageRef: part.imageRef, widthPt: part.bounds.width, heightPt: part.bounds.height,
        } });
      } else if (part.textRuns) runs.push(...part.textRuns);
    }
    measureParagraphTabs(runs, tabTokens, { ...style, firstLineTwips: firstLinePt * 20 }, box.followingWidth);
    for (const part of elements) {
      if (!part.textRuns?.some(r => tabTokens.has(r))) continue;
      part.bounds.width = Math.min(width, Math.max(1, wordTextWidth(part.textRuns)));
      measureInlineTextBox(part, part.textRuns, style, layout.separatePictures);
    }
  };
  measureTabs(parts, layout.indent?.firstLinePt);
  // The renderer joins these fragments into one paragraph, even when its
  // first Korean run appears after a picture or a soft wrap.
  const splitHangul = parts.some(p => p.textRuns && breakHangulWords(style, p.textRuns));
  // A hard line without a drawing still uses the paragraph's font pitch.
  // Measure before pagination, even when this part spans multiple soft lines.
  if (layout.manual && layout.reflow && style.lineHeightRule === "auto" && parts.length === 1 &&
      parts[0].type === "text" && parts[0].textRuns?.length) {
    const runs = parts[0].textRuns;
    const lines = wordTextLines(runs, box.followingWidth, box.firstWidth, splitHangul);
    const auto = measureWordAutoLines(runs, lines, style.lineHeightPct ?? 120, "flow", splitHangul);
    if (auto?.metrics) {
      const take = wordRunSlicer(runs);
      const indent = measuredIndent(box.paragraphIndent, lines);
      const id = layout.id ?? parts[0].id;
      for (const [i, line] of lines.entries()) {
        const slice = wordTextRange(take, lines, i, i + 1, "row");
        const text: CanvasElement = {
          ...parts[0], ...slice, id: i ? parts[0].id + "_span_" + i : parts[0].id,
          bounds: { x: box.x, y: 0, width: box.width, height: line.height },
          paragraphAlign: style.align ?? "left", paragraphIndent: i ? continuedIndent(indent) : indent,
          breakHangulWords: splitHangul || undefined,
          inlineRow: { id, leftPt: box.x, widthPt: box.width, align: style.align,
            firstLineLeadingPt: slice.firstLineLeadingPt },
        };
        yield {
          elements: [text], height: line.height, extraAfterPt: line.extraAfterPt, index: i, plainLines: lines,
          baseIndent: i ? continuedIndent(box.paragraphIndent) : box.paragraphIndent,
        };
      }
      return;
    }
  }
  const wide = layout.reflow && parts.reduce((w, e) => w + e.bounds.width, 0) >= box.firstWidth;
  const wrapped = wide && !layout.separatePictures
    ? wrapInlineRow(parts, box.followingWidth, box.firstWidth, splitHangul, layout.manual) : undefined;
  const rows = wrapped?.rows ?? (wide ? objectRows(parts, box.followingWidth, box.firstWidth) : [parts]);
  const indent = measuredIndent(box.paragraphIndent, wrapped?.lines ?? []);
  for (const [i, elements] of rows.entries()) {
    // A wrap can move the start or end of a tab field to a different row.
    if (layout.separatePictures && rows.length > 1) measureTabs(elements, i ? 0 : layout.indent?.firstLinePt);
    const id = !wrapped && i > 0 && layout.id ? layout.id + "_line_" + i : layout.id;
    const lineWidth = i ? box.followingWidth : box.firstWidth;
    const x = box.x + (box.width - lineWidth);
    let advance = layoutInlineRow(elements, x, lineWidth, style, id, layout.manual || !!wrapped, rows.length === 1, layout.pictureMark);
    if (wrapped?.auto) advance = applyPictureLine(elements, wrapped.auto, i);
    // Objects use physical coordinates. The editable paragraph needs one common box across soft wraps.
    for (const element of elements) {
      if (layout.separatePictures && element.textRuns) {
        localizeTabStops(element.textRuns, element.bounds.x - left, style.decimalSymbol);
      }
      if (splitHangul && element.type === "text") element.breakHangulWords = true;
      if (!id || (!element.inlineRow && !wrapped)) continue;
      element.inlineRow = {
        id, leftPt: box.x, widthPt: box.width, align: style.align,
        firstLineLeadingPt: element.inlineRow?.firstLineLeadingPt ?? element.firstLineLeadingPt,
      };
      element.paragraphIndent = i ? continuedIndent(indent) : indent;
    }
    yield { elements, ...advance, measured: wrapped?.auto, nominal: wrapped?.nominal,
      index: i, wrapInsetPt: wrapped?.lines[i].wrapInsetPt,
      baseIndent: i ? continuedIndent(box.paragraphIndent) : box.paragraphIndent };
  }
}

function layoutInlineRow(
  row: CanvasElement[], left: number, width: number, style: PartialParagraphStyle,
  lineId: string | undefined, splitLines: boolean, singleRow: boolean, pictureMark?: CanvasTextRun
) {
  const first = row[0];
  if (splitLines && row.length === 1 && first.type === "text" && first.textRuns) {
    const lines = wordTextLines(first.textRuns, width, width, style.wordWrap === false);
    first.bounds = { x: left, y: 0, width, height: wordTextHeight(lines) };
    first.firstLineLeadingPt = wordFirstLineLeading(first.textRuns, lines[0].end);
    first.paragraphAlign = style.align ?? "left";
    return { height: first.bounds.height };
  }

  const free = Math.max(0, width - row.reduce((w, e) => w + e.bounds.width, 0));
  let x = left + (style.align === "right" ? free : style.align === "center" ? free / 2 : 0);
  for (const element of row) {
    element.bounds.x = x;
    x += element.bounds.width;
  }
  // A paragraph containing only inline pictures still advances by its
  // line height, whether it ends at a manual break or a paragraph mark.
  if (row.every(e => e.type === "image" && e.imageRef)) {
    const tallest = Math.max(...row.map(e => e.bounds.height));
    if (pictureMark) {
      const { baseline, height } = wordBarePictureLine(pictureMark, tallest);
      for (const image of row) image.bounds.y = baseline - image.bounds.height;
      return { height };
    }
    if (style.lineHeightPt && (style.lineHeightRule === "exact" || style.lineHeightRule === "atLeast")) {
      const baseline = wordInlineBaseline(style.lineHeightPt, tallest);
      for (const image of row) image.bounds.y = baseline - image.bounds.height;
      return { height: Math.max(baseline, style.lineHeightPt) };
    }
  }
  const line = lineId ? { id: lineId, leftPt: left, widthPt: width, align: style.align } : undefined;
  return positionInlineRow(row, line, singleRow);
}

/** Fragments on one visual line share its height and the paragraph spacing rule. */
function applyPictureLine(row: CanvasElement[], measured: NonNullable<ReturnType<typeof wordPictureLine>>, index = 0) {
  const { metrics } = measured.autoLines;
  const { heightPt, baseline, extraAfterPt } = measured.boxes[index];
  for (const e of row) {
    e.bounds.y = e.type === "image" ? baseline - e.bounds.height : 0;
    if (e.type === "text") {
      e.bounds.height = heightPt;
      if (measured.boxes.length === 1) e.autoLineSpacingPct = metrics.spacingPct;
    }
  }
  return { height: heightPt, extraAfterPt };
}

/** A Word inline picture rests on the text baseline. Text also needs room for descenders. */
function positionInlineRow(row: CanvasElement[], line: CanvasElement["inlineRow"], singleRow: boolean) {
  const text = row.find(e => e.type === "text")?.textRuns?.[0];
  const auto = singleRow && text?.lineHeightRule === "auto";
  const picture = row.reduce((h, e) => e.type === "image" ? Math.max(h, e.bounds.height) : h, 0);
  // Each fragment must occupy one line. A larger suffix after an image
  // can still fit even when it exceeds the first fragment's font height.
  const mixed = text && picture > 0 && row.every(e =>
    e.type === "image" ? !!e.imageRef && !e.rotation && e.imageScaleMode !== "FIT" :
    e.type === "text" && e.textRuns?.every(r => !/[\r\n]/.test(r.text)) &&
      e.bounds.height <= (auto ? e.textRuns.reduce((h, r) => Math.max(h, wordLineHeight(r)), 0) : wordLineHeight(text)));
  if (line && mixed && row.reduce((w, e) => w + e.bounds.width, 0) <= line.widthPt) {
    const exact = text.lineHeightRule === "exact" ? text.lineHeightPt : undefined;
    const runs = row.flatMap(e => e.textRuns ?? []);
    const measured = auto && wordPictureLine(runs, picture, text.lineHeightPct ?? 120);
    if (measured) {
      line.firstLineLeadingPt = measured.autoLines.metrics.firstLeadingPt;
      for (const e of row) e.inlineRow = line;
      return applyPictureLine(row, measured);
    }
    // Without reliable font metrics keep the original single-height limit.
    const tallest = runs.reduce((h, r) => Math.max(h, r.fontSizePt ?? 10), picture);
    const fitsFirst = !auto || row.every(e => e.type === "image" || e.bounds.height <= wordLineHeight(text));
    if (fitsFirst && (!exact || tallest <= exact)) {
      for (const element of row) element.inlineRow = line;
      if (exact) {
        // The image rests on the baseline within the fixed line, without increasing its advance.
        const baseline = wordInlineBaseline(exact, tallest);
        line.firstLineLeadingPt = baseline - tallest;
        for (const e of row) if (e.type === "image") e.bounds.y = baseline - e.bounds.height;
        return { height: exact };
      }
    }
  }

  const baselines = row.map(element => {
    const runs = element.textRuns;
    const last = runs?.at(-1);
    if (element.type !== "text" || !runs || !last) return element.bounds.height;
    const height = wordLineHeight(last);
    // On a single physical line, changing the order of font sizes must
    // not move a separate picture. Wrapped boxes still use the final line.
    const size = !line && mixed && last.lineHeightRule === "exact" && picture > height
      ? runs.reduce((max, run) => run.text ? Math.max(max, run.fontSizePt ?? 10) : max, 0)
      : last.fontSizePt ?? 10;
    return element.bounds.height - Math.max(0, height - size);
  });
  const baseline = Math.max(...baselines);
  let bottom = 0;
  for (const [i, element] of row.entries()) {
    element.bounds.y = baseline - baselines[i];
    bottom = Math.max(bottom, element.bounds.y + element.bounds.height);
  }
  return { height: bottom };
}

/** The last legal break before a paragraph kept with its successor.
 * A short heading travels as a whole. For a longer heading, keep only the
 * final widow group. Defer slicing until its successor actually overflows. */
interface KeptGroup {
  index: number;
  top: number;
  split?: () => CanvasElement | undefined;
}

function keptLineStart(style: PartialParagraphStyle, first: number, end: number) {
  const minimum = style.widowControl === false ? 1 : 2;
  return style.keepLines || end - first < 2 * minimum ? first : end - minimum;
}

function keptTextBreak(
  elements: CanvasElement[], previous: KeptGroup | undefined, style: PartialParagraphStyle,
  runs: CanvasTextRun[], lines: ReturnType<typeof wordTextLines>, first: number
): KeptGroup | undefined {
  if (!style.keepNext) return;
  const last = elements.at(-1)!;
  const cut = keptLineStart(style, first, lines.length);
  if (cut === first) return previous ?? { index: elements.length - 1, top: last.bounds.y };
  const height = wordTextHeight(lines.slice(cut));
  const top = last.bounds.y + last.bounds.height - height;
  return {
    index: elements.length, top,
    split() {
      const take = wordRunSlicer(runs);
      Object.assign(last, wordTextRange(take, lines, first, cut));
      last.bounds.height -= height;
      return {
        ...last, id: last.id + "_tail", bounds: { ...last.bounds, y: top, height },
        paragraphIndent: continuedIndent(last.paragraphIndent),
        ...wordTextRange(take, lines, cut, lines.length),
      };
    },
  };
}

interface WordStyleSheet {
  defaults: PartialParagraphStyle;
  styles: Map<string, PartialParagraphStyle>;
  tables: WordTableStyles<PartialParagraphStyle & WordBorderProperties & WordCellLayout & { backgroundColor?: string | null }>;
  theme: WordThemeColors;
  fonts: WordThemeFonts;
  defaultParagraphId?: string;
  hasTableVisibility?: boolean;
}

function parseStylesXml(stylesXml: string, theme: WordThemeColors, fonts: WordThemeFonts): WordStyleSheet {
  const defaults: PartialParagraphStyle = { fontSizePt: 10, color: "#000000" };
  const rawStyles = new Map<string, PartialParagraphStyle & { basedOn?: string }>();
  const tables: WordStyleSheet["tables"] = new WordTableStyles();
  if (!stylesXml) return { defaults, styles: new Map(), tables, theme, fonts };
  let defaultParagraphId: string | undefined;
  let hasTableVisibility = false;

  const extractStyleProps = (block: string): PartialParagraphStyle => {
    const out: PartialParagraphStyle = {};
    // A paragraph mark nested in pPr is not the run style. Keep its
    // visibility and character spacing out of both sets of defaults.
    const paragraph = block.match(/<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>)/)?.[0] ?? "";
    const runProps = /<w:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPr>)/;
    const rPr = block.replace(paragraph, "").match(runProps)?.[0] ?? "";
    const pPr = paragraph.replace(runProps, "");
    Object.assign(out, fonts.read(rPr));
    const scale = runTextScale(rPr)?.textScalePct;
    if (scale !== undefined) out.textScalePct = scale;
    const spacing = runLetterSpacingPt(rPr);
    if (spacing !== undefined) out.letterSpacingPt = spacing;
    const kern = kerningThreshold(rPr);
    if (kern !== undefined) out.kerningMinPt = kern;
    const sz = rPr.match(/<w:sz\b[\s\S]*?>/)?.[0];
    if (sz) {
      const val = parseInt(parseXmlAttributes(sz)["w:val"] || "", 10);
      if (!isNaN(val) && val > 0) out.fontSizePt = val / 2;
    }
    const colorTag = rPr.match(/<w:color\b[\s\S]*?>/)?.[0];
    if (colorTag) {
      const color = theme.resolve(parseXmlAttributes(colorTag), "val");
      if (color) out.color = color;
    }
    const vanish = isWordToggleEnabled(rPr, "w:vanish");
    if (vanish !== undefined) out.vanish = vanish;
    const b = isWordToggleEnabled(rPr, "w:b");
    if (b !== undefined) out.bold = b;
    const it = isWordToggleEnabled(rPr, "w:i");
    if (it !== undefined) out.italic = it;
    const underline = isWordToggleEnabled(rPr, "w:u");
    if (underline !== undefined) out.underline = underline;
    const strike = isWordToggleEnabled(rPr, "w:strike");
    if (strike !== undefined) out.strike = strike;
    const jc = resolveWordAlign(pPr);
    if (jc) out.align = jc;
    Object.assign(out, parseParagraphSpacing(pPr));
    Object.assign(out, paragraphBreakProperties(pPr));
    Object.assign(out, wordListProperties(pPr), wordIndentProperties(pPr));
    const tabs = wordTabStops(pPr);
    if (tabs) out.tabStops = tabs;
    return out;
  };

  const docDefMatch = stylesXml.match(/<w:docDefaults\b[\s\S]*?<\/w:docDefaults>/);
  if (docDefMatch) {
    Object.assign(defaults, extractStyleProps(docDefMatch[0]));
  }

  // An empty default style still has an identity. Do not consume the next
  // style's properties (including visibility) as its body.
  const styleRegex = /<w:style\b([^>]*?)(?:\/>|>([\s\S]*?)<\/w:style\s*>)/g;
  let m: RegExpExecArray | null;
  while ((m = styleRegex.exec(stylesXml)) !== null) {
    const attrs = parseXmlAttributes(`<w:style ${m[1]}>`);
    const styleId = attrs["w:styleId"];
    if (!styleId) continue;
    if (attrs["w:type"] === "paragraph" && /^(1|true|on)$/i.test(attrs["w:default"] || "")) {
      defaultParagraphId = styleId;
    }
    const body = m[2] ?? "";
    if (attrs["w:type"] === "table") {
      if (body.includes("<w:vanish")) hasTableVisibility = true;
      tables.add(styleId, body, /^(1|true|on)$/i.test(attrs["w:default"] ?? ""), xml => ({
        ...extractStyleProps(xml),
        ...wordCellLayout(xml),
        tableBorders: readWordBorders(xml, "tblBorders", theme),
        cellBorders: readWordBorders(xml, "tcBorders", theme),
        ...wordCellFill(xml.match(/<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>/)?.[0] ?? "", theme),
      }));
      continue;
    }
    const props = extractStyleProps(body);
    const basedOnTag = body.match(/<w:basedOn\b[\s\S]*?>/)?.[0];
    const basedOn = basedOnTag ? parseXmlAttributes(basedOnTag)["w:val"] : undefined;
    rawStyles.set(styleId, { ...props, basedOn });
  }

  const resolved = new Map<string, PartialParagraphStyle>();
  const resolveStyle = (id: string, visiting = new Set<string>()): PartialParagraphStyle => {
    if (resolved.has(id)) return resolved.get(id)!;
    if (visiting.has(id)) return {};
    visiting.add(id);
    const entry = rawStyles.get(id);
    if (!entry) return {};
    const base = entry.basedOn ? resolveStyle(entry.basedOn, visiting) : {};
    const merged: PartialParagraphStyle = { ...base, ...entry };
    if (entry.tabStops) merged.tabStops = mergeTabStops(base.tabStops, entry.tabStops);
    resolved.set(id, merged);
    return merged;
  };
  for (const id of rawStyles.keys()) resolveStyle(id);

  // Document defaults are applied before table formatting. Copying them into
  // the heading would override cell formatting, including hidden text.
  for (const [id, fontSizePt] of [["Heading1", 18], ["Heading2", 14], ["Heading3", 12]] as const) {
    const heading = resolved.get(id);
    if (!heading?.fontSizePt) resolved.set(id, { bold: true, fontSizePt, ...heading });
  }

  return { defaults, styles: resolved, tables, theme, fonts, defaultParagraphId, hasTableVisibility };
}

interface BodyBlock {
  kind: "p" | "tbl" | "sectPr";
  xml: string;
}

function hiddenVml(style: Record<string, string>) {
  return style.visibility?.toLowerCase() === "hidden" || style.display?.toLowerCase() === "none";
}

function imageReferences(xml: string, scope: "all" | "visible") {
  const ids = new Set<string>();
  for (const [tag] of xml.matchAll(/<(?:a:blip|asvg:svgBlip|v:imagedata|v:fill)\b[^>]*>/g)) {
    const attrs = parseXmlAttributes(tag);
    const vml = tag.startsWith("<v:imagedata");
    if (scope === "visible" && (vml || tag.startsWith("<a:blip"))) {
      const ref = vml ? vmlImageRelation(attrs) : drawingImageRelation(attrs);
      if (ref) ids.add(ref);
      continue;
    }
    for (const id of [attrs["r:embed"], attrs["r:link"], attrs["r:id"], attrs["o:relid"]]) {
      if (id) ids.add(id);
    }
    // Include the legacy candidate here so an overridden id cannot retain
    // image bytes unless another, visible use needs them.
    if (vml && !attrs["r:id"] && attrs.id) ids.add(attrs.id);
  }
  return ids;
}

/** Track relationship IDs within their own part. A header and the body can
 * use the same ID for different files, or different IDs for one file. */
function readWordStory(bodyContent: string, styles: WordStyleSheet, noteMarker?: string) {
  const selected = withoutHiddenVmlObjects(selectWordAlternatives(bodyContent), style => hiddenVml(parseVmlStyle(style)));
  const filtered = visibleWordContent(selected, styles,
    styles.hasTableVisibility ? xml => wordCellVisibility(xml, styles) : undefined);
  const visible = noteMarker ? markWordNote(filtered, noteMarker) : filtered;
  const blocks = outerWordElements<BodyBlock["kind"]>(visible, /<\/?w:(p|tbl|sectPr)(?:\s[^>]*?)?\/?>/g);
  // Read the original markup too. Selecting a shape can discard its entire
  // alternate representation, including references in a hidden fallback.
  const references = imageReferences(bodyContent, "all");
  // Even unchanged markup can declare multiple targets for one picture,
  // including a linked image superseded by an embedded copy.
  const reselect = visible !== bodyContent || visible.includes("<v:imagedata") || visible.includes("r:link");
  const visibleImages = references.size && reselect ? imageReferences(visible, "visible") : references;
  return { blocks, references, visibleImages, visible };
}

/** The layout cursor moves through equal-width columns within a physical page.
 * Unequal widths require measuring a continuation again at its destination. */
function wordColumns(properties: string, available: number, unsupported: boolean, warnings: string[]) {
  const tag = properties.match(/<w:cols\b[^>]*>/)?.[0] ?? "";
  const attrs = parseXmlAttributes(tag);
  const count = Number(attrs["w:num"] ?? 1);
  const unequal = /^(?:0|off|false)$/i.test(attrs["w:equalWidth"] ?? "");
  const single = { count: 1, width: available, pitch: 0 };
  if (count === 1 && !unequal) return single;
  const gap = Number(attrs["w:space"] ?? 720) / 20;
  const width = (available - (count - 1) * gap) / count;
  if (unsupported || unequal || !Number.isInteger(count) || count < 2 || count > 45 ||
      !Number.isFinite(gap) || gap < 0 || width < 40) {
    warnings.push("[COLUMN_LAYOUT] Unsupported column geometry or story. Using single-column flow.");
    return single;
  }
  if (/^(?:1|true|on)$/i.test(attrs["w:sep"] ?? "")) {
    warnings.push("[COLUMN_LAYOUT] The vertical column separator line is not drawn.");
  }
  return { count, width, pitch: width + gap };
}

function sectionStartType(xml: string): string {
  return parseXmlAttributes(xml.match(/<w:type\b[^>]*>/)?.[0] ?? "")["w:val"] ?? "nextPage";
}

function outerWordElements<K extends string>(bodyContent: string, tokenRegex: RegExp): { kind: K; xml: string; start: number }[] {
  const blocks: { kind: K; xml: string; start: number }[] = [];
  let depth = 0;
  let start = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(bodyContent)) !== null) {
    const tagStr = match[0];
    const kind = match[1] as K;
    if (tagStr.endsWith("/>")) {
      if (depth === 0) blocks.push({ kind, xml: tagStr, start: match.index });
    } else if (tagStr.startsWith("</")) {
      depth--;
      if (depth === 0) blocks.push({ kind, xml: bodyContent.slice(start, tokenRegex.lastIndex), start });
    } else {
      if (depth === 0) start = match.index;
      depth++;
    }
  }
  return blocks;
}

function wordTableGrid(tblXml: string) {
  const firstRow = tblXml.search(/<w:tr\b/);
  if (firstRow < 0) return null;
  const properties = tblXml.slice(0, firstRow);
  const tblPrXml = properties.match(/<w:tblPr\b[\s\S]*?<\/w:tblPr>/)?.[0] || "";
  const tblGridXml = properties.match(/<w:tblGrid\b[\s\S]*?<\/w:tblGrid>/)?.[0] || "";
  const rawColWidthsPt = Array.from(tblGridXml.matchAll(/<w:gridCol\b[\s\S]*?>/g))
    .map((m) => Number(parseXmlAttributes(m[0])["w:w"] ?? 0) / 20);

  const count = (properties: string, name: string, fallback: number) => {
    const tag = properties.match(new RegExp("<w:" + name + "\\b[^>]*>"))?.[0] ?? "";
    const n = Number(parseXmlAttributes(tag)["w:val"] ?? fallback);
    return Number.isSafeInteger(n) && n >= fallback ? n : fallback;
  };
  const rows = outerWordElements(tblXml, /<\/?w:(tr)(?:\s[^>]*?)?\/?>/g).map(({ xml, start: rowStart }) => {
    const firstCell = xml.search(/<w:tc\b/);
    const trPr = xml.slice(0, firstCell < 0 ? xml.length : firstCell);
    const cells = outerWordElements(xml, /<\/?w:(tc)(?:\s[^>]*?)?\/?>/g).map(({ xml, start }) => {
      const tcPr = xml.match(/^<w:tc\b[^>]*>\s*(<w:tcPr\b[^>]*\/>|<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>)/)?.[1] ?? "";
      return { xml, start: rowStart + start, tcPr, span: count(tcPr, "gridSpan", 1) };
    });
    return { trPr, before: count(trPr, "gridBefore", 0), after: count(trPr, "gridAfter", 0), cells };
  });

  const colCount = rows.reduce((n, row) => Math.max(n, row.before + row.after +
    row.cells.reduce((width, cell) => width + cell.span, 0)), rawColWidthsPt.length);
  if (colCount === 0) return null;
  return { tblPrXml, rows, colCount, rawColWidthsPt };
}

type WordGrid = NonNullable<ReturnType<typeof wordTableGrid>>;

function tableWidthHint(xml: string, tag: string) {
  const element = xml.match(new RegExp("<w:" + tag + "\\b[^>]*>"))?.[0];
  return element && parseXmlAttributes(element);
}

// OOXML accepts both fiftieths of a percent and literal percentages.
// Use integer arithmetic and decline the hint if it would require rounding.
function percentTwips(value: string, basis: number) {
  const literal = value.match(/^(\d+)(?:\.(\d{1,2}))?%$/);
  const units = literal ? Number(literal[1]) * 100 + Number((literal[2] ?? "").padEnd(2, "0"))
    : /^\d+$/.test(value) ? Number(value) * 2 : 0;
  // Page width and margins arrive in points. Only tolerate round-off
  // from subtracting whole twip measurements before converting back.
  const twips = Math.round(basis);
  if (Math.abs(basis - twips) > 1e-6) return;
  const product = units * twips;
  if (units > 0 && units <= 10000 && Number.isSafeInteger(product) && product % 10000 === 0) return product / 10000;
}

function absoluteTwips(value: string) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

/** For fixed tables an absolute width gives the distance between two grid
 * boundaries, even when the cell spans several columns. Resolve the boundaries
 * in integer twips before wrapping text. Only unmeasured tracks between
 * known boundaries need an estimate. */
function fixedGridWidths(grid: WordGrid, availablePt: number) {
  const { colCount, rows, rawColWidthsPt } = grid;
  if (rawColWidthsPt.length === colCount && rawColWidthsPt.every(w => w > 0 && Number.isFinite(w))) return;
  const properties = grid.tblPrXml.split(/<w:tblPrChange\b/, 1)[0];

  const declared = tableWidthHint(properties, "tblW");
  const total = declared && declared["w:type"] === "dxa" ? absoluteTwips(declared["w:w"]) : 0;
  // A conflict between preferred percentages must not discard usable
  // absolute widths. Retry with just those constraints if necessary.
  if (total && rows.some(r => r.trPr.includes("pct") || r.cells.some(c => c.tcPr.includes("pct")))) {
    const mixed = solveFixedGrid(grid, total, "mixed");
    if (mixed) return mixed;
  } else if (declared && declared["w:type"] === "pct" && !/<w:(?:tblInd|tblpPr|tblCellSpacing)\b/.test(properties)) {
    const relative = percentTwips(declared["w:w"] ?? "", availablePt * 20);
    if (relative) {
      const partition = solveFixedGrid(grid, relative, "partition");
      if (partition) return partition;
    }
  }
  return solveFixedGrid(grid, total, "absolute");
}

function solveFixedGrid(grid: WordGrid, total: number, mode: "absolute" | "mixed" | "partition") {
  const { colCount, rows, rawColWidthsPt } = grid;
  const edges = new Map<number, Map<number, number>>();
  function link(from: number, to: number, distance: number) {
    let adjacent = edges.get(from);
    if (!adjacent) {
      adjacent = new Map();
      edges.set(from, adjacent);
    }
    const previous = adjacent.get(to);
    if (previous !== undefined && previous !== distance) return false;
    adjacent.set(to, distance);
    return true;
  }
  function add(start: number, span: number, twips: number | undefined) {
    return twips === 0 || (twips !== undefined && link(start, start + span, twips) && link(start + span, start, -twips));
  }
  function width(xml: string, tag: string) {
    const attrs = tableWidthHint(xml, tag);
    if (mode !== "absolute" && attrs && attrs["w:type"] === "pct") return percentTwips(attrs["w:w"] ?? "", total);
    if (mode === "partition") return;
    return attrs && attrs["w:type"] === "dxa" ? absoluteTwips(attrs["w:w"]) : 0;
  }

  for (const [i, pt] of rawColWidthsPt.entries()) {
    const twips = Math.round(pt * 20);
    if (pt > 0 && (twips / 20 !== pt || !add(i, 1, twips))) return;
  }
  if (!add(0, colCount, total)) return;
  for (const row of rows) {
    const trPr = row.trPr.split(/<w:trPrChange\b/, 1)[0];
    if (row.before && !add(0, row.before, width(trPr, "wBefore"))) return;
    let col = row.before;
    for (const cell of row.cells) {
      const tcPr = cell.tcPr.split(/<w:tcPrChange\b/, 1)[0];
      if (!add(col, cell.span, width(tcPr, "tcW"))) return;
      col += cell.span;
    }
    if (row.after && !add(col, row.after, width(trPr, "wAfter"))) return;
    // Omitted edges count only with explicit percentages, checked by
    // width() above. Require full coverage as well as a sum of 100%.
    if (mode === "partition" && col + row.after !== colCount) return;
  }
  if (!edges.has(0) || !edges.has(colCount)) return;

  const positions = new Map([[0, 0]]);
  const pending = [0];
  while (pending.length) {
    const from = pending.pop()!;
    for (const [to, delta] of edges.get(from)!) {
      const x = positions.get(from)! + delta;
      if (x < 0 || !Number.isSafeInteger(x)) return;
      if (positions.has(to)) {
        if (positions.get(to) !== x) return;
      } else {
        positions.set(to, x);
        pending.push(to);
      }
    }
  }
  // Never interpolate across a disconnected width constraint. Missing
  // interior boundaries with no constraint share only their own residual,
  // keeping fractions until gridTrackSizes rounds the cumulative positions.
  if (positions.size !== edges.size) return;
  if (!total && positions.size !== colCount + 1) {
    // Without an absolute total, infer the extent only if every visible
    // cell edge is known. Another row may expose a merged interior.
    const declared = tableWidthHint(grid.tblPrXml, "tblW");
    if (declared && declared["w:type"] !== "auto") return;
    for (const row of rows) {
      let col = row.before;
      if (!positions.has(col)) return;
      for (const cell of row.cells) {
        col += cell.span;
        if (!positions.has(col)) return;
      }
    }
  }
  const widths: number[] = [];
  let start = 0;
  for (let end = 1; end <= colCount; end++) {
    const x = positions.get(end);
    if (x === undefined) continue;
    const distance = x - positions.get(start)!;
    const span = end - start;
    if (distance < span) return;
    const size = distance / (20 * span);
    for (let c = start; c < end; c++) widths.push(size);
    start = end;
  }
  return widths;
}

type WordGridCell = NonNullable<ReturnType<typeof wordTableGrid>>["rows"][number]["cells"][number];
type LogicalWordCell = WordGridCell & { continuations?: WordGridCell[] };

function emptyMergeContinuation(cell: WordGridCell) {
  // Only drop a single empty paragraph. Spaces in text nodes, fields, breaks,
  // nested tables, drawings and unknown markup may all carry visible content.
  const body = cell.xml.replace(cell.tcPr, "");
  if (/<w:(?:numPr|sectPr|framePr)\b|<w:t\b(?![^>]*\/>)[^>]*>[^<]/.test(body)) return false;
  if (body.match(/<w:p\b/g)?.length !== 1) return false;
  return !body.replace(/<w:(pPr|rPr)\b(?:[^>]*?\/>|[^>]*>[\s\S]*?<\/w:\1>)/g, "")
    .replace(/<\/?w:(?:tc|p|r|t)\b[^>]*>/g, "").trim();
}

/** Legacy hMerge uses separate physical cells, each with its own preferred
 * width. Combine them only for style resolution and content layout, after
 * fixedGridWidths has seen every original track. */
function logicalWordCells(cells: WordGridCell[], empty = emptyMergeContinuation): LogicalWordCell[] {
  if (!cells.some(c => c.tcPr.includes("<w:hMerge"))) return cells;
  const merge = (cell: WordGridCell, tag: RegExp) => {
    const element = cell.tcPr.split(/<w:tcPrChange\b/, 1)[0].match(tag)?.[0];
    return element ? parseXmlAttributes(element)["w:val"] ?? "continue" : undefined;
  };
  const horizontal = cells.map(cell => merge(cell, /<w:hMerge\b[^>]*>/));
  const vertical = (cell: WordGridCell) => merge(cell, /<w:vMerge\b[^>]*>/);
  const result: LogicalWordCell[] = [];
  for (let i = 0; i < cells.length; i++) {
    const first = cells[i];
    if (horizontal[i] === "restart" && horizontal[i + 1] === "continue") {
      const v = vertical(first);
      let valid = first.span === 1 && (v === undefined || v === "restart" ||
        (v === "continue" && empty(first)));
      let end = i;
      while (horizontal[end + 1] === "continue") {
        const next = cells[++end];
        valid = valid && next.span === 1 && vertical(next) === v && empty(next);
      }
      if (valid) {
        result.push({ ...first, span: end - i + 1, continuations: cells.slice(i + 1, end + 1) });
        i = end;
        continue;
      }
    }
    result.push(first);
  }
  return result;
}

/** Resolve each table independently before text boxes and nested tables
 * are flattened. Offsets refer to the story after tracked deletions. */
function wordCellVisibility(xml: string, styles: WordStyleSheet) {
  const cells = new Map<number, boolean>();
  const starts: number[] = [];
  for (const match of xml.matchAll(/<(\/?)w:tbl\b[^>]*>/g)) {
    if (match[0].endsWith("/>")) continue;
    if (!match[1]) {
      starts.push(match.index);
      continue;
    }
    const start = starts.pop();
    if (start === undefined) continue;
    const grid = wordTableGrid(xml.slice(start, match.index + match[0].length));
    if (!grid) continue;
    const { cellStyleAt: styleAt } = styles.tables.forTable(grid.tblPrXml, grid.rows.length, grid.colCount);
    for (const [r, row] of grid.rows.entries()) {
      let col = row.before;
      for (const cell of row.cells) {
        const hidden = styleAt(r, col, cell.span).vanish;
        if (hidden !== undefined) cells.set(start + cell.start, hidden);
        col += cell.span;
      }
      // Layout sees the cells after hidden runs are removed. Preview just
      // the continuation candidates with their physical cell styles, keeping
      // original offsets for the story pass and any visible overrides.
      const logical = logicalWordCells(row.cells, cell => {
        if (emptyMergeContinuation(cell)) return true;
        const hidden = cells.get(start + cell.start);
        const xml = visibleWordContent(cell.xml, styles, hidden === undefined ? undefined : () => new Map([[0, hidden]]));
        return emptyMergeContinuation({ ...cell, xml });
      });
      if (logical === row.cells) continue;
      col = row.before;
      for (const cell of logical) {
        if (cell.continuations) {
          const hidden = styleAt(r, col, cell.span).vanish;
          if (hidden === undefined) cells.delete(start + cell.start);
          else cells.set(start + cell.start, hidden);
        }
        col += cell.span;
      }
    }
  }
  return cells;
}

function parsePageSizeAndMargins(
  sectXml: string,
  fallbackSize: { width: number; height: number },
  fallbackMargin: { top: number; right: number; bottom: number; left: number }
): {
  size: { width: number; height: number };
  margin: { top: number; right: number; bottom: number; left: number };
} {
  let size = { ...fallbackSize };
  const pgSzMatch = sectXml.match(/<w:pgSz\b[\s\S]*?>/);
  if (pgSzMatch) {
    const pgAttrs = parseXmlAttributes(pgSzMatch[0]);
    const wTwips = parseInt(pgAttrs["w:w"] || "0", 10);
    const hTwips = parseInt(pgAttrs["w:h"] || "0", 10);
    if (wTwips > 0 && hTwips > 0) {
      size = {
        width: Math.round((wTwips / 20) * 100) / 100,
        height: Math.round((hTwips / 20) * 100) / 100,
      };
    }
  }
  let margin = { ...fallbackMargin };
  const pgMarMatch = sectXml.match(/<w:pgMar\b[\s\S]*?>/);
  if (pgMarMatch) {
    const mAttrs = parseXmlAttributes(pgMarMatch[0]);
    const top = parseInt(mAttrs["w:top"] || "", 10);
    const right = parseInt(mAttrs["w:right"] || "", 10);
    const bottom = parseInt(mAttrs["w:bottom"] || "", 10);
    const left = parseInt(mAttrs["w:left"] || "", 10);
    margin = {
      top: !isNaN(top) ? Math.round((top / 20) * 100) / 100 : margin.top,
      right: !isNaN(right) ? Math.round((right / 20) * 100) / 100 : margin.right,
      bottom: !isNaN(bottom) ? Math.round((bottom / 20) * 100) / 100 : margin.bottom,
      left: !isNaN(left) ? Math.round((left / 20) * 100) / 100 : margin.left,
    };
  }
  return { size, margin };
}

function parseCoordPair(coordStr?: string): [number, number] {
  if (!coordStr) return [0, 0];
  const parts = coordStr.split(",");
  const x = parsePt(parts[0]);
  const y = parsePt(parts[1]);
  return [x, y];
}

type AnchorPage = { width: number; height: number; margin: Required<CanvasPadding> };
type AnchorAxis = { relativeTo: string; alignment?: string; offset?: number };

function drawingAxis(xml: string, axis: "H" | "V"): AnchorAxis | undefined {
  const position = xml.match(axis === "H"
    ? /(<wp:positionH\b[^>]*>)([\s\S]*?)<\/wp:positionH>/
    : /(<wp:positionV\b[^>]*>)([\s\S]*?)<\/wp:positionV>/);
  if (!position) return;
  const offset = position[2].match(/<wp:posOffset>\s*(-?\d+)\s*<\/wp:posOffset>/);
  return {
    relativeTo: parseXmlAttributes(position[1]).relativeFrom,
    alignment: position[2].match(/<wp:align>\s*(\w+)\s*<\/wp:align>/)?.[1],
    offset: offset ? Number(offset[1]) / 12700 : undefined,
  };
}

function vmlAxis(style: Record<string, string>, axis: "horizontal" | "vertical", start = 0): AnchorAxis {
  const key = "mso-position-" + axis;
  const side = axis === "horizontal" ? "left" : "top";
  // Legacy exports can omit either origin. Preserve their page coordinates.
  const relativeTo = style[key + "-relative"]?.toLowerCase() ?? "page";
  const alignment = style[key]?.toLowerCase();
  const aligned = (relativeTo === "margin" || relativeTo === "page") &&
    (alignment === "center" || alignment === side || alignment === (axis === "horizontal" ? "right" : "bottom"));
  return {
    relativeTo, alignment,
    offset: aligned ? undefined : start + parsePt(style[side]) + parsePt(style["margin-" + side]),
  };
}

function pageAxis(axis?: AnchorAxis) {
  return axis?.relativeTo === "page" || axis?.relativeTo === "margin";
}

function anchorPosition(
  { relativeTo, offset, alignment }: AnchorAxis, pageSize: number, startMargin: number, endMargin: number,
  objectSize: number, flowPosition: number
): number {
  let origin = flowPosition;
  let extent = 0;
  switch (relativeTo) {
    case "page": origin = 0; extent = pageSize; break;
    case "margin":
    case "column": origin = startMargin; extent = pageSize - startMargin - endMargin; break;
    case "leftMargin":
    case "topMargin": origin = 0; extent = startMargin; break;
    case "rightMargin":
    case "bottomMargin": origin = pageSize - endMargin; extent = endMargin; break;
  }
  if (offset !== undefined) return origin + offset;
  if (extent && alignment === "center") return origin + (extent - objectSize) / 2;
  if (extent && (alignment === "right" || alignment === "bottom")) return origin + extent - objectSize;
  return origin;
}

type CellBox = { xml: string; run: number; behind: boolean };
type CellBoxes = WeakMap<CanvasCellParagraph, CellBox[]>;
type NativeTable = WordTableSource & { boxes: CellBoxes; inline?: WordCellTextBoxes };

function floatingVmlObject(shape: string) {
  return shape.startsWith("<v:line") || shape.includes("<v:imagedata") || shape.includes("<v:textbox");
}

/** A VML picture can contain several shapes. Inside a text box there is
 * no table to own floating shapes, but inline images still belong to the run. */
function collectCellBoxes(
  xml: string, kind: "pict" | "drawing", runs: CanvasTextRun[], boxes: CellBox[] | undefined, inline: (shape: string) => void
) {
  if (kind === "pict") {
    if (xml.includes("<v:group")) return xml;
    let rest = "", cursor = 0;
    for (const { xml: shape, start } of outerVmlShapes(xml)) {
      if (!floatingVmlObject(shape)) continue;
      if (isInlineVmlShape(shape)) {
        if (!vmlPicture(shape) && !(boxes && shape.includes("<v:textbox"))) continue;
        inline(shape);
      } else {
        if (!boxes) continue;
        const st = parseVmlStyle(parseXmlAttributes(shape.match(/^<[^>]+>/)?.[0] ?? "").style ?? "");
        if (!pageAxis(vmlAxis(st, "horizontal")) || !pageAxis(vmlAxis(st, "vertical"))) continue;
        boxes.push({ xml: shape, run: runs.length, behind: Number(st["z-index"]) < 0 });
      }
      rest += xml.slice(cursor, start);
      cursor = start + shape.length;
    }
    return rest + xml.slice(cursor);
  }
  if (!boxes) return xml;
  const anchor = xml.match(/<wp:anchor\b[^>]*>/)?.[0];
  if (!anchor || inlineDrawing(xml) || xml.includes("<wpg:wgp")) return xml;
  if (!xml.includes("<wps:txbx") && !xml.includes("<pic:pic") && !isWordLine(xml)) return xml;
  if (!pageAxis(drawingAxis(xml, "H")) || !pageAxis(drawingAxis(xml, "V"))) return xml;
  boxes.push({ xml, run: runs.length, behind: /^(1|true|on)$/i.test(parseXmlAttributes(anchor).behindDoc ?? "") });
  return "";
}

function wordTableElement(table: WordTableSource, part: WordTableFragment,
  block: number, y: number, zIndex: number): CanvasElement {
  const first = part.data.cells[0][0];
  return {
    id: `flow_tbl_${block}` + (part.start ? `_row_${part.start}` : "") +
      (part.continuation ? `_part_${part.continuation}` : ""),
    name: `Table ${block}`,
    type: "table",
    bounds: {
      x: Math.round(table.x * 100) / 100,
      y: Math.round((y + part.above) * 100) / 100,
      width: table.width,
      height: part.height,
    },
    zIndex,
    style: { strokeColor: first?.borderColor, strokeWidth: first?.borderWidth },
    tableData: part.data,
  };
}

interface PageTotals {
  pages: number;
  sections: number[];
  bodyFields?: string[];
}

interface PageStart {
  number: number;
  index: number;
  displayed: number;
  first: boolean;
}

function visibleOutsideBlock(gap: string) {
  return /<w:(?:sym|drawing|pict|footnoteReference|endnoteReference)\b|<m:oMath\b/.test(gap) ||
    Array.from(gap.matchAll(/<w:t\b[^>]*>([^<]+)<\/w:t>/g)).some(([, t]) => unescapeXmlEntities(t).trim());
}

/** Check the selected story after visibility filtering, before a malformed
 * grid can be skipped. Content controls and revision wrappers are transparent.
 * Only a paragraph in a cell can consume runs. Its internal drawings belong
 * to the paragraph reader, not to the surrounding table. */
function unplacedTableContent(xml: string) {
  const path: string[] = [];
  let paragraphDepth = 0;
  let start = 0;
  for (const match of xml.matchAll(/<(\/?)w:(tbl|tr|tc|p)(?:\s[^>]*?)?\/?>/g)) {
    const [tag, closing, kind] = match;
    if (paragraphDepth) {
      if (kind === "p" && !tag.endsWith("/>")) paragraphDepth += closing ? -1 : 1;
      if (!paragraphDepth) start = match.index + tag.length;
      continue;
    }
    if (visibleOutsideBlock(xml.slice(start, match.index))) return true;
    start = match.index + tag.length;
    if (tag.endsWith("/>")) continue;
    if (closing) {
      if (path.pop() !== kind) return true;
      continue;
    }
    const parent = path.at(-1);
    if (kind === "p" && parent === "tc") {
      paragraphDepth = 1;
      continue;
    }
    if (parent === undefined && kind !== "tbl") return true;
    if (parent === "tbl" && kind !== "tr") return true;
    if (parent === "tr" && kind !== "tc") return true;
    if (parent === "tc" && kind !== "tbl") return true;
    path.push(kind);
  }
  return !!(path.length || paragraphDepth) || visibleOutsideBlock(xml.slice(start));
}

/** A second, valid paragraph must not mask an unplaced run. */
function hasUnplacedContent(story: ReturnType<typeof readWordStory>) {
  let start = 0;
  for (const block of story.blocks) {
    if (visibleOutsideBlock(story.visible.slice(start, block.start))) return true;
    if (block.kind === "tbl" && unplacedTableContent(block.xml)) return true;
    start = block.start + block.xml.length;
  }
  return visibleOutsideBlock(story.visible.slice(start));
}

export class DocxCanvasParser {
  public async parse(input: Buffer | Uint8Array | ArrayBuffer | string, options?: { requireResolvedParts?: boolean }): Promise<CanvasDocument> {
    let buffer: Buffer | Uint8Array | ArrayBuffer;
    const MAX_INPUT_SIZE = 100 * 1024 * 1024; // 100 MB

    if (typeof input === "string") {
      if (input.includes("\0")) {
        throw new Error("Invalid DOCX path: Null byte detected.");
      }
      const fs = await import("fs");
      const stat = await fs.promises.stat(input);
      if (stat.size > MAX_INPUT_SIZE) {
        throw new Error(`DOCX file exceeds maximum allowed size of 100MB: ${stat.size} bytes`);
      }
      buffer = await fs.promises.readFile(input);
    } else {
      buffer = input;
      const byteLength = "byteLength" in buffer ? buffer.byteLength : (buffer as any).length;
      if (byteLength > MAX_INPUT_SIZE) {
        throw new Error(`DOCX buffer exceeds maximum allowed size of 100MB: ${byteLength} bytes`);
      }
    }

    // ZIP Bomb & entry count protection
    const MAX_ZIP_ENTRIES = 5000;
    const MAX_TOTAL_UNCOMPRESSED_SIZE = 250 * 1024 * 1024; // 250 MB

    const zip = await JSZip.loadAsync(buffer);
    const entries = Object.keys(zip.files);
    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error(`DOCX package contains excessive entry count (${entries.length} > ${MAX_ZIP_ENTRIES}). Possible ZIP bomb.`);
    }

    let totalDecompressedBytes = 0;
    for (const filename of entries) {
      const fileEntry = zip.files[filename];
      if (fileEntry && (fileEntry as any)._data && typeof (fileEntry as any)._data.uncompressedSize === "number") {
        totalDecompressedBytes += (fileEntry as any)._data.uncompressedSize;
        if (totalDecompressedBytes > MAX_TOTAL_UNCOMPRESSED_SIZE) {
          throw new Error(`DOCX package uncompressed size exceeds safety limit of 250MB. Possible ZIP bomb.`);
        }
      }
    }

    return this.layoutDocument(zip, !!options?.requireResolvedParts);
  }

  private async layoutDocument(zip: JSZip, requireResolvedParts: boolean, totals?: PageTotals, pass = 1): Promise<CanvasDocument> {
    const docXmlFile = zip.file("word/document.xml");
    if (!docXmlFile) {
      throw new Error("Invalid DOCX package: word/document.xml missing.");
    }

    const readXml = async (part: JSZip.JSZipObject | null) =>
      part ? canonicalWordNames(wordXmlMarkup(await part.async("string"))) : "";
    const docXml = await readXml(docXmlFile);

    const warnings: string[] = [];
    const notices: string[] = [];
    const missingParts = new Set<string>();

    // 1. Load relationships for images with attribute-order agnostic XML parsing
    const resources: Record<string, CanvasResource> = Object.create(null);
    const inlineBoxes = new WordCellTextBoxes(resources);
    const trialBoxes = new WordCellTextBoxes({});
    const resourcesByPart = new Map<string, string>();
    const partTypes = new Map<string, string>();
    const extensionTypes = new Map<string, string>();
    const contentTypes = await readXml(zip.file("[Content_Types].xml"));
    for (const [tag] of contentTypes.matchAll(/<(?:Override|Default)\b[^>]*>/g)) {
      const attrs = parseXmlAttributes(tag);
      if (attrs.PartName) partTypes.set(attrs.PartName, attrs.ContentType);
      if (attrs.Extension) extensionTypes.set(attrs.Extension.toLowerCase(), attrs.ContentType);
    }
    let duplicateNameIndex = 0;
    let hasChartRel = false;
    let numberingPart = "word/numbering.xml";
    let settingsPart = "word/settings.xml";
    let stylesPart = "word/styles.xml";
    let themePart: string | undefined;
    const runningParts = new Map<string, string>();
    const runningKinds = new Map<string, string>();
    const noteParts = { footnote: "word/footnotes.xml", endnote: "word/endnotes.xml" };
    const readRelationships = async (sourcePart: string, measureOnly = false, usedImages?: Set<string>) => {
      const relsMap = new Map<string, string>();
      const folder = sourcePart.slice(0, sourcePart.lastIndexOf("/") + 1);
      const filename = sourcePart.slice(folder.length);
      const relsFile = zip.file(folder + "_rels/" + filename + ".rels");
      if (!relsFile) return relsMap;
      const relsXml = await readXml(relsFile);
      const relTagRegex = /<Relationship\b[\s\S]*?>/g;
      const ids = new Set<string>();
      const duplicates = new Set<string>();
      for (const [tag] of relsXml.matchAll(relTagRegex)) {
        const { Id } = parseXmlAttributes(tag);
        if (ids.has(Id)) duplicates.add(Id);
        ids.add(Id);
      }
      let rMatch: RegExpExecArray | null;
      while ((rMatch = relTagRegex.exec(relsXml)) !== null) {
        const attrs = parseXmlAttributes(rMatch[0]);
        if (attrs.Type?.includes("drawingml/2006/chart")) {
          hasChartRel = true;
        }
        if (attrs.Id && attrs.Target) {
          if (duplicates.has(attrs.Id)) continue;
          // Security & Scope: Skip external relationships
          if (attrs.TargetMode && attrs.TargetMode !== "Internal") {
            if (!measureOnly) notices.push("Skipped external relationship.");
            continue;
          }
          const target = attrs.Target.replace(/\\/g, "/");
          const kind = attrs.Type?.split("/").pop();
          const parts = target.startsWith("/") ? [] : folder.split("/").filter(Boolean);
          for (const segment of target.split("/")) {
            if (!segment || segment === ".") continue;
            if (segment === "..") parts.pop();
            else parts.push(segment);
          }
          let part = parts.join("/");
          if (!zip.file(part) && target.startsWith("word/")) part = target;
          if (part.includes("%") && !zip.file(part)) {
            // Some producers escape URI path segments but store decoded ZIP
            // names. Never turn an encoded slash or dot into a path step.
            try {
              const segments = part.split("/").map(decodeURIComponent);
              if (segments.every(s => s !== "." && s !== ".." && !/[\\/\0]/.test(s))) part = segments.join("/");
            } catch { /* Invalid escapes stay unresolved. */ }
          }
          if (sourcePart === "word/document.xml") {
            if (kind === "footnotes") noteParts.footnote = part;
            if (kind === "endnotes") noteParts.endnote = part;
            if (kind === "numbering") numberingPart = part;
            if (kind === "settings") settingsPart = part;
            if (kind === "styles") stylesPart = part;
            if (kind === "theme") themePart = part;
            if (kind === "header" || kind === "footer") {
              runningParts.set(attrs.Id, part);
              runningKinds.set(attrs.Id, kind);
            }
          }
          if (kind !== "image" && !(attrs.Type === undefined && target.includes("media/"))) continue;
          if (usedImages && !usedImages.has(attrs.Id)) continue;
          const file = zip.file(part);
          if (measureOnly) {
            // Measuring a possible even/first page needs only the picture extents.
            // Do not import resources from stories that never appear in the document.
            if (file) relsMap.set(attrs.Id, attrs.Id);
            continue;
          }
          if (!file) continue;
          let id = resourcesByPart.get(part);
          if (!id) {
            const name = part.slice(part.lastIndexOf("/") + 1);
            id = name;
            while (Object.hasOwn(resources, id)) id = `${++duplicateNameIndex}_${name}`;
            const ext = name.split(".").pop()?.toLowerCase() ?? "";
            const data = await file.async("uint8array");
            if (!data.byteLength) continue;
            const { mimeType } = imageFormat(data, partTypes.get("/" + part) ?? extensionTypes.get(ext), name);
            resources[id] = { id, name, mimeType, data };
            resourcesByPart.set(part, id);
          }
          relsMap.set(attrs.Id, id);
        }
      }
      return relsMap;
    };
    const bodyImages = await readRelationships("word/document.xml", false, imageReferences(docXml, "all"));
    const [stylesXml, themeXml, settings] = await Promise.all([
      readXml(zip.file(stylesPart)), readXml(themePart ? zip.file(themePart) : null), readXml(zip.file(settingsPart)),
    ]);
    const defaultLanguages = wordDefaultLanguages(stylesXml);
    const styleSheet = parseStylesXml(currentWordProperties(stylesXml),
      new WordThemeColors(themeXml, settings),
      new WordThemeFonts(themeXml, settings, defaultLanguages.eastAsia));
    const wordDefaultTabPt = defaultTabStopPt(settings);
    if (wordDefaultTabPt) styleSheet.defaults.defaultTabPt = wordDefaultTabPt;
    const wordDecimalSymbol = decimalTabSymbol(settings);
    if (wordDecimalSymbol) styleSheet.defaults.decimalSymbol = wordDecimalSymbol;
    const numberingXml = currentWordProperties(await readXml(zip.file(numberingPart)));
    const numbering = new WordNumbering(numberingXml, styleSheet.theme);
    // Diagnostic Scope Checks (F-14):
    if (docXml.includes("<w:tbl")) {
      warnings.push("[SCOPE_NOTICE] Document contains native Word tables (<w:tbl>). Flow tables are converted into editable Canvas tables via flow-to-canvas layout.");
    }
    if (docXml.includes("<c:chart") || hasChartRel) {
      warnings.push("[SCOPE_NOTICE] Document contains embedded ChartML (<c:chart>). Embedded office charts are outside Canvas IR shape scope.");
    }
    if (docXml.includes("<w:object") || docXml.includes("<o:OLEObject")) {
      warnings.push("[SCOPE_NOTICE] Document contains embedded OLE objects. OLE binary packages are outside Canvas IR scope.");
    }

    // 3. Parse top-level w:body blocks (<w:p> and <w:tbl>) in strict document order
    const pages: CanvasPage[] = [];
    const bodyMatch = docXml.match(/<w:body\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:body>)/);
    if (!bodyMatch) throw new Error("Invalid DOCX: missing or unreadable Word body.");
    const bodyContent = bodyMatch[1] ?? "";

    if (bodyContent.includes("<w:drawing") || bodyContent.includes("<wp:anchor") || bodyContent.includes("<wp:inline")) {
      warnings.push("DrawingML (<w:drawing>) processed for Canvas IR; embedded raster images are preserved while non-image DrawingML diagrams remain outside shape scope.");
    }

    const readStoryPart = async (xml: string, source: string, marker?: string) => {
      const story = readWordStory(xml, styleSheet, marker);
      if (/<m:oMath\b/.test(story.visible)) {
        warnings.push("[EQUATION] HWPX uses editable linear text for Word equations. Math typesetting is approximate.");
      }
      for (const [tag] of story.visible.matchAll(/<w:sym\b[^>]*>/g)) {
        if (/[\ue000-\uf8ff]/.test(readWordSymbol(tag).text)) {
          warnings.push("[SYMBOL_FONT] Private character preserved. Display depends on the original symbol font.");
          break;
        }
      }
      if (/<w:altChunk\b/.test(story.visible)) {
        story.visible = await expandWordImports(story.visible, source, zip, readXml,
          part => partTypes.get("/" + part) ?? extensionTypes.get(part.split(".").at(-1)!.toLowerCase()));
        story.blocks = outerWordElements(story.visible, /<\/?w:(p|tbl|sectPr)(?:\s[^>]*?)?\/?>/g);
      }
      if (hasUnplacedContent(story)) throw new Error("[CONTENT_LOSS] Word content cannot be placed in its paragraph or table structure.");
      return story;
    };
    const body = await readStoryPart(bodyContent, "word/document.xml");
    const bodyBlocks = body.blocks;
    // Both renderers package every resource. Drop only files used exclusively
    // by omitted content, after resolving all stories that actually ran.
    const hiddenImages = new Set<string>();
    const visibleImages = new Set<string>();
    const recordImages = (story: ReturnType<typeof readWordStory>, images: Map<string, string>) => {
      for (const ref of story.visibleImages) if (!images.has(ref)) missingParts.add("image");
      for (const ref of story.references) {
        const id = images.get(ref);
        if (id) (story.visibleImages.has(ref) ? visibleImages : hiddenImages).add(id);
      }
    };
    recordImages(body, bodyImages);

    // A section's paper and margins are declared at its end, after the text they govern.
    const defaultSize = { width: 595.28, height: 841.89 };
    const defaultMargin = { top: 72, right: 72, bottom: 72, left: 72 };
    const finalProperties = bodyBlocks.at(-1)?.kind === "sectPr" ? bodyBlocks.pop()!.xml : "";
    const noteImages = new Map<BodyBlock, Map<string, string>>();
    const wordNotes: NonNullable<CanvasDocument["wordNotes"]> = [];
    const groups = await collectWordNotes(bodyBlocks, kind => readXml(zip.file(noteParts[kind])));
    for (const { kind, entries } of groups) {
      const used = new Set<string>();
      const blocks = [];
      for (const { note, body: noteXml } of entries) {
        const story = await readStoryPart(noteXml, noteParts[kind], note.marker);
        for (const id of story.visibleImages) used.add(id);
        for (const block of story.blocks) if (block.kind !== "sectPr") blocks.push(block);
        wordNotes.push(note);
      }
      const images = await readRelationships(noteParts[kind], false, used);
      for (const ref of used) if (!images.has(ref)) missingParts.add("note image");
      for (const block of blocks) {
        noteImages.set(block, images);
        bodyBlocks.push(block);
      }
      warnings.push("[NOTE_PLACEMENT] " + entries.length + " " + kind +
        "(s) preserved as numbered paragraphs at document end. Native note placement and numbering may differ.");
    }
    let inherited = { size: defaultSize, margin: defaultMargin };
    let running: RunningContent | undefined;
    const sections: (typeof inherited & {
      properties: string;
      end: number; running: RunningContent; startType: ReturnType<typeof sectionStartType>;
    })[] = [];
    for (const [end, block] of bodyBlocks.entries()) {
      if (block.kind !== "p") continue;
      const properties = paragraphProperties(block.xml);
      const section = properties.match(/<w:sectPr\b[^>]*\/>|<w:sectPr\b[\s\S]*?<\/w:sectPr>/)?.[0];
      if (section) {
        inherited = parsePageSizeAndMargins(section, inherited.size, inherited.margin);
        running = sectionRunningContent(section, running);
        sections.push({ end, ...inherited, properties: section, running, startType: sectionStartType(section) });
      }
    }
    sections.push({ end: bodyBlocks.length, ...parsePageSizeAndMargins(finalProperties, inherited.size, inherited.margin),
      properties: finalProperties, running: sectionRunningContent(finalProperties, running), startType: sectionStartType(finalProperties) });
    const columns = sections.map((s, i) => {
      const mixedFlow = (i > 0 && s.startType === "continuous") || sections[i + 1]?.startType === "continuous" ||
        isWordToggleEnabled(s.properties, "w:bidi") === true ||
        bodyBlocks.slice(i ? sections[i - 1].end + 1 : 0, s.end + 1).some(b => /<wp:anchor\b|<w:pict\b/.test(b.xml));
      return wordColumns(s.properties, s.size.width - s.margin.left - s.margin.right, mixedFlow, warnings);
    });
    const bodyFlow: CanvasWordParagraph[] = [];
    const bodyTables: CanvasWordTableBlock[] = [];
    // Word resolves automatic widths against both text and nested grids.
    // Keep each complete table in the body when all blocks are accounted
    // for. Positioned and fragmented grids stay on the canvas.
    const mixedTables = bodyBlocks.some(b => b.kind === "tbl") &&
      !/<w:(?:tblpPr|tblInd|bidiVisual|drawing|pict)\b/.test(bodyContent);
    const textBody = bodyBlocks.every(b => b.kind === "p") &&
      !/<w:(?:drawing|pict|ptab|br|cr|object)\b/.test(bodyContent);
    const canFlow = !groups.length && sections.length === 1 && columns[0].count === 1 && !runningParts.size && bodyBlocks.length > 1 &&
      bodyBlocks.every(b => b.kind === "p" || (mixedTables && b.kind === "tbl")) &&
      supportsBodyFlow(bodyContent, finalProperties, sections[0].size, sections[0].margin, bodyImages);
    const evenOdd = isWordToggleEnabled(settings, "w:evenAndOddHeaders");
    const stories = new Map<string, ReturnType<typeof readWordStory> & { images: Map<string, string> }>();
    const storyErrors = new Map<string, Error>();
    const kinds = ["header", "footer"] as const;
    for (const { running } of sections) {
      for (const kind of kinds) {
        for (const [variant, id] of Object.entries(running[kind])) {
          if ((variant === "even" && !evenOdd) || (variant === "first" && !running.firstPageDifferent)) continue;
          const part = runningParts.get(id);
          if (!part || runningKinds.get(id) !== kind || stories.has(part) || storyErrors.has(part)) continue;
          const file = zip.file(part);
          if (!file) continue;
          // Measuring candidates must not reject an even or first-page
          // story that pagination never selects. Defer only input errors.
          try {
            const xml = await readXml(file);
            const root = xml.match(/^\s*<w:(hdr|ftr)\b/)?.[1];
            if (root !== (kind === "header" ? "hdr" : "ftr")) continue;
            stories.set(part, {
              ...await readStoryPart(xml, part), images: await readRelationships(part, true),
            });
          } catch (err) {
            if (!(err instanceof Error) || !/^(?:\[CONTENT_LOSS\]|Invalid DOCX XML)/.test(err.message)) throw err;
            storyErrors.set(part, err);
          }
        }
      }
    }

    // Measure and render the same variant. A continuous section shares its
    // opening sheet with the preceding section, including both running stories.
    const variantOf = (start: PageStart) => start.first && sections[start.index].running.firstPageDifferent
      ? "first" : evenOdd && start.displayed % 2 === 0 ? "even" : "default";
    const bodyFields = new BodyPageFields(totals?.bodyFields);
    const fieldsFor = (index: number, displayed: number, counts?: PageTotals) => ({
      PAGE: displayed, NUMPAGES: counts?.pages ?? 1, SECTION: index + 1, SECTIONPAGES: counts?.sections[index] ?? 1,
    });
    const layoutPage = (start: PageStart, counts?: PageTotals, page?: CanvasPage) => {
      const { index, displayed, number } = start;
      const { size, running, margin } = sections[index];
      const fields = fieldsFor(index, displayed, counts);
      const variant = variantOf(start);
      let top = Math.abs(margin.top);
      let bottom = Math.abs(margin.bottom);
      for (const kind of kinds) {
        const id = running[kind][variant];
        if (!id) continue;
        const story = stories.get(runningParts.get(id) ?? "");
        if (!story) {
          if (page && start.first) warnings.push("Missing " + kind + " part for relationship " + id);
          continue;
        }
        const blocks = story.blocks.map(b => ({ ...b, xml: expandPageFields(b.xml, fields, running.format) }));
        const { elements, extent } = this.layoutRunningContent(
          blocks, number, size, margin, kind, running, styleSheet, numberingXml, story.images,
          page ? inlineBoxes : trialBoxes
        );
        page?.elements.push(...elements);
        // Negative Word margins specify an exact inset and permit overlap.
        if (kind === "header" && margin.top >= 0) top = Math.max(top, extent);
        if (kind === "footer" && margin.bottom >= 0) bottom = Math.max(bottom, extent);
      }
      return { top, bottom: size.height - bottom, height: Math.max(0, size.height - top - bottom) };
    };
    const measured = new Map<number, { index: number; area: ReturnType<typeof layoutPage> }>();
    const areaFor = (start: PageStart) => {
      const cached = measured.get(start.number);
      if (cached?.index === start.index) return cached.area;
      const area = layoutPage(start, totals);
      measured.set(start.number, { index: start.index, area });
      return area;
    };
    let sectionIndex = 0;
    let section = sections[sectionIndex];

    let pageStart: PageStart = { number: 1, index: 0, first: true, displayed: section.running.start ?? 1 };
    const pageStarts: (PageStart | undefined)[] = [];
    const sectionPageCounts = sections.map(() => 0);
    const continuation = (start: PageStart, offset = 1): PageStart => ({
      number: start.number + offset, displayed: start.displayed + offset, index: sectionIndex, first: false,
    });
    const bodyArea = () => areaFor(pageStart);
    let column = 0;
    let finishedColumns: CanvasElement[] = [];
    const nextHeight = () => column + 1 < columns[sectionIndex].count ? bodyArea().height : areaFor(continuation(pageStart)).height;
    // The iterator asks about later pages before the caller flushes the current one.
    const lineHeights = (start: PageStart, first = column, count = columns[sectionIndex].count) => (offset: number) => {
      const pagesAhead = Math.floor((first + offset) / count);
      return areaFor(pagesAhead ? continuation(start, pagesAhead) : start).height;
    };
    let currentElements: CanvasElement[] = [];
    let currentBgColor: string | undefined;
    let flowCursorY = bodyArea().top;
    // Blank lines and paragraphs consume space without producing canvas elements.
    // Keep that space even when a heading at element zero moves to the next page.
    let firstEmptyBottom: number | undefined;
    const pageOccupied = () => firstEmptyBottom !== undefined || currentElements.length > 0;
    // Keep the cursor at the content bottom until we know the next block and its page.
    let previousParagraph: PartialParagraphStyle | undefined;
    let kept: KeptGroup | undefined;
    let nextFlowZ = 10;

    // Page-relative anchors use the declared margins even when the body moves.
    const getActivePageSpec = () => ({ ...section.size,
      width: columns[sectionIndex].count === 1 ? section.size.width :
        section.margin.left + columns[sectionIndex].width + section.margin.right, margin: {
      ...section.margin, top: Math.abs(section.margin.top), bottom: Math.abs(section.margin.bottom),
    } });

    // All measurements use the first column's local origin. Shift only once
    // after a column is final, so kept groups can still move intact.
    const finishColumn = () => {
      const shift = column * columns[sectionIndex].pitch;
      for (const element of currentElements) {
        if (shift) element.bounds.x = Math.round((element.bounds.x + shift) * 100) / 100;
        finishedColumns.push(element);
      }
      currentElements = [];
      firstEmptyBottom = undefined;
      kept = undefined;
      previousParagraph = undefined;
    };
    const flushPage = (forceEmpty = false, blank = false) => {
      kept = undefined;
      if (forceEmpty || column > 0 || pageOccupied() || currentBgColor || pages.length === 0) {
        if (column > 0) {
          finishColumn();
          currentElements = finishedColumns;
          finishedColumns = [];
          column = 0;
        }
        const reconstructed = this.reconstructVmlTables(currentElements);
        pageStarts.push(blank ? undefined : pageStart);
        if (!blank) for (let i = pageStart.index; i <= sectionIndex; i++) sectionPageCounts[i]++;
        pages.push({
          pageNumber: pageStart.number,
          bounds: { x: 0, y: 0, ...section.size },
          backgroundColor: currentBgColor,
          elements: [...reconstructed].sort((a, b) => a.zIndex - b.zIndex),
        });
        currentElements = [];
        firstEmptyBottom = undefined;
        currentBgColor = undefined;
        pageStart = continuation(pageStart);
        flowCursorY = bodyArea().top;
        previousParagraph = undefined;
        nextFlowZ = 10;
      }
    };

    const advanceFlow = (forceEmpty = false) => {
      if (column + 1 >= columns[sectionIndex].count) return flushPage(forceEmpty);
      finishColumn();
      column++;
      flowCursorY = bodyArea().top;
    };

    const ensureVerticalSpace = (blockHeightPt: number, nextMinimum?: () => number) => {
      const maxBottom = bodyArea().bottom;
      if (pageOccupied() && flowCursorY + blockHeightPt > maxBottom + 1e-6) {
        // Move only the measured suffix. Replaying source paragraphs here
        // would advance list counters and table numbering a second time.
        // A blank inside a kept group is no reason to move the entire
        // group off an otherwise empty page just to drop its leading gap.
        const hasPrefix = kept && (kept.index > 0 || (firstEmptyBottom !== undefined && firstEmptyBottom <= kept.top));
        if (kept && hasPrefix && flowCursorY - kept.top + (nextMinimum?.() ?? blockHeightPt) <= nextHeight() + 1e-6) {
          const { index, top, split } = kept;
          const moving = currentElements.splice(index);
          const tail = split?.();
          if (tail) moving.unshift(tail);
          const advance = flowCursorY - top;
          advanceFlow();
          kept = { index: 0, top: flowCursorY };
          for (const element of moving) {
            element.bounds.y += flowCursorY - top;
            element.zIndex = nextFlowZ++;
            currentElements.push(element);
          }
          flowCursorY += advance;
          if (!moving.length) firstEmptyBottom = flowCursorY;
          // The following block still needs its gap from the moved heading.
          return false;
        }
        advanceFlow();
        return true;
      }
      return false;
    };

    for (let bIdx = 0; bIdx < bodyBlocks.length; bIdx++) {
      const block = bodyBlocks[bIdx];
      const relsMap = noteImages.get(block) ?? bodyImages;
      const content = bodyFields.expand(block.xml, fieldsFor(sectionIndex, pageStart.displayed, totals), section.running.format);

      if (block.kind === "tbl") {
        const spec = getActivePageSpec();
        const contentW = Math.max(columns[sectionIndex].count > 1 ? 40 : 100, spec.width - spec.margin.left - spec.margin.right);
        const table = this.parseNativeWordTable(content, spec.margin.left, contentW, styleSheet, numbering, relsMap, inlineBoxes,
          bodyFields.present ? (run, offset) => bodyFields.repeatedRun(run,
            pageStart.displayed + Math.floor((column + offset) / columns[sectionIndex].count)) : undefined);
        if (!table) continue;
        flowCursorY += previousParagraph?.spaceAfterPt ?? 0;
        previousParagraph = undefined;
        const remaining = (required: (room: number, next: boolean) => number) => {
          const current = bodyArea().bottom - flowCursorY;
          if (!kept) return current;
          const caption = flowCursorY - kept.top;
          const minimum = required(current, false);
          ensureVerticalSpace(minimum, () => required(nextHeight() - caption, true));
          kept = undefined;
          // Subtracting a caption in twips can leave the first row a
          // fraction of a twip short even when the group fits exactly.
          const space = bodyArea().bottom - flowCursorY;
          return Math.abs(space - minimum) < 1e-6 ? minimum : space;
        };
        const tableHeight = (offset: number) => lineHeights(pageStart)(offset);
        for (const part of wordTableFragments(table, remaining, tableHeight)) {
          if (part.newPage && pageOccupied()) advanceFlow();
          if (part.extent > bodyArea().height + 1e-6) {
            warnings.push(`Table ${bIdx}, rows ${part.start + 1}–${part.end} exceed the page height as an indivisible row group.`);
          }
          const elements = this.tableElements(table, part, bIdx, flowCursorY, nextFlowZ,
            pageStart.number, getActivePageSpec(), relsMap, styleSheet);
          if (canFlow && !pages.length && elements.length === 1 && elements[0].tableData &&
              bodyFlow.length + bodyTables.length === bIdx) {
            bodyTables.push({ index: bIdx, id: elements[0].id, bounds: { ...elements[0].bounds },
              abovePt: part.above, extentPt: part.extent });
          }
          currentElements.push(...elements);
          nextFlowZ += elements.length;
          flowCursorY += part.extent;
        }
        continue;
      }

      const rawParagraph = content;
      const outer = paragraphContent(rawParagraph);
      const paragraphStyle = this.resolveParagraphStyle(outer.text, styleSheet);
      if (paragraphStyle.pageBreakBefore && (column || pageOccupied())) flushPage();
      const listLabel = numbering.next(paragraphStyle);
      const start = currentElements.length;
      const columnBreaks = columns[sectionIndex].count > 1 ? new Set<number>() : undefined;
      const pSegments = splitParagraphAtPageBreaks(rawParagraph, columnBreaks);
      for (let segIdx = 0; segIdx < pSegments.length; segIdx++) {
        if (segIdx > 0) {
          if (columnBreaks?.has(segIdx)) advanceFlow(true);
          else flushPage(true);
        }

        const pStr = pSegments[segIdx];
        let before = segIdx === 0 ? paragraphGap(previousParagraph, paragraphStyle) : 0;
        const segment = pStr === rawParagraph ? outer : paragraphContent(pStr);
        const shapes = outerVmlShapes(segment.picts).map(s => s.xml);
        const inlineShapes = shapes.filter(s => !s.includes('id="bg_') && isInlineVmlShape(s));
        const hasInlineVml = inlineShapes.length > 0;

        if (hasInlineVml || segment.inline) {
          const spec = getActivePageSpec();
          const contentW = Math.max(40, spec.width - spec.margin.left - spec.margin.right);
          const pStyle = paragraphStyle;
          let row: CanvasElement[] = [];
          let rowWidth = 0;
          let placedInline = false;
          let partIdx = 0;
          const nextPartId = (index = partIdx++) => `inline_${bIdx}_${segIdx}_${index}`;

          // A floating sibling must keep its anchor without disabling line
          // layout for inline pictures, even inside the same w:pict.
          const reflowVml = hasInlineVml && !pStr.includes("<v:group") && inlineShapes.every(s => inlineVmlObject(s, relsMap));
          const imageRow = reflowVml && inlineShapes.every(vmlPicture);
          const fixedVml = hasInlineVml && !imageRow;
          const { anchored, reflow, separatePictures, splitLines, groupedText } =
            inlineParagraphLayout(pStr, pStyle, !hasInlineVml || reflowVml, listLabel, reflowVml ? inlineShapes : [], shapes.length);
          // Anchored objects use the live cursor. Only defer rows that can move as one paragraph.
          const pending: InlineRow[] | undefined = reflow && !anchored ? [] : undefined;
          if (!pending) kept = undefined;
          const initialIndent = pending ? wordIndent(pStyle, listLabel, contentW, segIdx > 0) : undefined;
          let indent = initialIndent;
          const tabTokens = pending && /<w:p?tab/.test(pStr) ? new Set<CanvasTextRun>() : undefined;
          // The image and its text must fit together on a single page.
          const groupHeightLimit = groupedText ? Math.max(bodyArea().bottom - flowCursorY - before,
            pageOccupied() ? nextHeight() : 0) : undefined;
          const layout = {
            manual: splitLines, reflow: !!pending, separatePictures, tabTokens, groupHeightLimit,
            pictureMark: pictureParagraphMark(segment.text, pStyle, styleSheet, listLabel),
          };
          const appendRow = (elements: CanvasElement[], height: number) => {
            for (const element of elements) {
              element.bounds.y += flowCursorY + before;
              element.zIndex = nextFlowZ++;
              currentElements.push(element);
            }
            flowCursorY += before + height;
            if (!elements.length && height > 0) firstEmptyBottom ??= flowCursorY;
            before = 0;
            placedInline = true;
          };
          const placeRow = (line: InlineRow) => {
            if (ensureVerticalSpace(before + line.height)) before = 0;
            appendRow(line.elements, line.height);
          };
          const finishRow = (emptyHeight = 0, breakRun?: CanvasTextRun) => {
            // Merging a styled picture into a text run would drop its frame.
            const decorated = imageRow && row.some(e => e.imageRef &&
              (e.rotation || Object.values(e.style).some(v => v !== undefined)));
            const rows = measureInlineRows(row, spec.margin.left, contentW, pStyle, {
              ...layout, id: fixedVml || decorated || separatePictures ? undefined : row[0]?.id, indent, emptyHeight,
            });
            for (const line of rows) {
              if (pending && !line.elements.length && breakRun) {
                pending.push({ ...line, emptyRun: { ...breakRun, text: "", listTabWidthPt: undefined },
                  baseIndent: wordTextBox(spec.margin.left, contentW, indent).paragraphIndent });
              } else if (pending) pending.push(line);
              else placeRow(line);
            }
            indent = continuedIndent(indent);
            row = [];
            rowWidth = 0;
          };
          const addInline = (element: CanvasElement) => {
            // A multiline box can be wider than the text sharing the picture line.
            if (!pending && rowWidth + element.bounds.width > contentW &&
                !(groupHeightLimit && pictureSuffixMetrics([...row, element], contentW, pStyle.lineHeightPt, groupHeightLimit))) finishRow();
            row.push(element);
            rowWidth += element.bounds.width;
          };
          // The last line may fit even when the entire label plus picture
          // would exceed the width. Defer the split until the tail is known.
          const group: CanvasElement[] | undefined = groupedText && pStyle.lineHeightRule === "exact" ? [] : undefined;
          const collect = group ? (element: CanvasElement) => group.push(element) : addInline;
          const label = segIdx === 0 ? listLabel : undefined;
          for (const part of this.inlineParts(pStr, pStyle, styleSheet, label, contentW, layout, indent?.firstLinePt)) {
            if (part.kind === "break") {
              finishRow(part.height, part.breakRun);
            } else if (part.kind === "text") {
              part.element.id = nextPartId();
              collect(part.element);
            } else if (part.kind === "drawing") {
              const elements = this.parseDrawingElements(
                part.xml, spec, flowCursorY, relsMap, nextFlowZ, bIdx, styleSheet, part.inlinePictureStyle
              );
              for (const element of elements) {
                element.id = nextPartId();
                if (inlineDrawing(part.xml)) collect(element);
                else {
                  nextFlowZ++;
                  currentElements.push(element);
                }
              }
            } else {
              for (const { xml: shape } of outerVmlShapes(part.xml)) {
                if (shape.includes('id="bg_')) {
                  const attrs = parseXmlAttributes(shape);
                  if (attrs.fillcolor && attrs.filled !== "f") currentBgColor = vmlColor(attrs.fillcolor);
                  continue;
                }
                const index = partIdx++;
                const element = this.parseVmlShape(shape, relsMap, pageStart.number, index, styleSheet, spec);
                if (!element) continue;
                if (!isInlineVmlShape(shape)) currentElements.push(element);
                else if (reflowVml && element.imageRef) {
                  element.id = nextPartId(index);
                  fitVmlPicture(element, contentW);
                  element.inlinePictureStyle = part.inlinePictureStyle;
                  collect(element);
                } else addInline(reflowVml ? asInlineBox(element) : element);
              }
            }
          }
          const prefixRow = group && groupHeightLimit && picturePrefixRow(group, spec.margin.left, contentW, pStyle, groupHeightLimit);
          if (prefixRow) placeRow(prefixRow);
          else {
            group?.forEach(addInline);
            finishRow();
          }
          if (pending?.length) {
            if (ensureVerticalSpace(before + wordMinimumHeight(pending, nextHeight(), pStyle))) before = 0;
            const available = bodyArea().bottom - flowCursorY - before;
            // A page cut can isolate a blank line or change the spacing of
            // a wrapped picture. Only join those runs when the whole group fits.
            if (splitLines && pStyle.lineHeightRule === "auto" &&
                (!pending.some(r => r.emptyRun || r.measured || r.nominal) ||
                  (!pStyle.keepNext && wordTextHeight(pending) <= available))) {
              linkManualRows(pending, nextPartId);
            } else if (splitLines && tabTokens?.size && pStyle.lineHeightRule === "exact" && pStyle.lineHeightPt &&
                !pStyle.keepNext && !listLabel && wordTextHeight(pending) <= available) {
              linkFixedTabRows(pending, wordTextBox(spec.margin.left, contentW, initialIndent), pStyle.lineHeightPt);
            }
            for (const { first, end } of wordLinePages(pending, available, lineHeights(pageStart), pStyle.widowControl ?? true)) {
              if (first > 0) advanceFlow(true);
              setPageSpacing(pending, first, end);
              const cut = pStyle.keepNext && end === pending.length ? keptLineStart(pStyle, first, end) : end;
              for (let i = first; i < end; i++) {
                if (i === cut && (i > first || !kept)) {
                  kept = { index: currentElements.length, top: flowCursorY + before };
                  if (i > first) kept.split = () => {
                    setPageSpacing(pending, first, cut);
                    setPageSpacing(pending, cut, end);
                    return undefined;
                  };
                }
                appendRow(pending[i].elements, pending[i].height);
              }
            }
          }
          if (!placedInline || !pStyle.keepNext) kept = undefined;
          if (placedInline) previousParagraph = pStyle;
        } else {
          // Fixed page objects must not be swept into a movable text group.
          const plainText = !shapes.length && !segment.drawings;
          if (!plainText) kept = undefined;
          // 3a. Absolute VML shapes (<w:pict>)
          for (const sStr of shapes) {
            if (sStr.includes('id="bg_')) {
              const bgAttrs = parseXmlAttributes(sStr);
              if (bgAttrs["fillcolor"] && bgAttrs["filled"] !== "f") {
                currentBgColor = vmlColor(bgAttrs["fillcolor"]);
              }
              continue;
            }
            const elem = this.parseVmlShape(sStr, relsMap, pageStart.number, currentElements.length, styleSheet, getActivePageSpec());
            if (elem) {
              currentElements.push(elem);
            }
          }

          // 3b. DrawingML images (<w:drawing>)
          if (segment.drawings) {
            const spec = getActivePageSpec();
            const drawings = this.parseDrawingElements(segment.drawings, spec, flowCursorY, relsMap, nextFlowZ, bIdx, styleSheet);
            currentElements.push(...drawings);
            nextFlowZ += drawings.length;
          }

          // 3c. Flow text outside <w:pict> / <w:drawing> (including when mixed with absolute VML shapes)
          const pFlowOnly = segment.text;
          const spec = getActivePageSpec();
          const contentW = Math.max(40, spec.width - spec.margin.left - spec.margin.right);
          const parsedFlow = this.parseFlowParagraph(
            pFlowOnly,
            paragraphStyle,
            spec.margin.left,
            contentW,
            flowCursorY,
            nextFlowZ,
            styleSheet,
            pageStart.number,
            bIdx * 100 + segIdx,
            listLabel, segIdx > 0
          );
          if (parsedFlow.element) {
            const element = parsedFlow.element;
            const height = element.bounds.height;
            const widowControl = paragraphStyle.widowControl ?? true;
            const lines = parsedFlow.lines;
            let firstOnPage = 0;
            const minimum = wordMinimumHeight(lines, nextHeight(), paragraphStyle);
            if (ensureVerticalSpace(before + minimum)) before = 0;
            const bottom = bodyArea().bottom;
            if (flowCursorY + before + height <= bottom + 1e-6 || lines.length === 1) {
              element.bounds.y = flowCursorY + before;
              element.zIndex = nextFlowZ++;
              currentElements.push(element);
              flowCursorY += before + height;
            } else {
              flowCursorY += before;
              let index = 0;
              for (const part of wordTextPages(element.textRuns!, lines, bottom - flowCursorY, lineHeights(pageStart), widowControl)) {
                if (index > 0) advanceFlow();
                firstOnPage = part.first;
                currentElements.push({
                  ...element, id: index ? element.id + "_part_" + index : element.id,
                  paragraphIndent: index ? continuedIndent(element.paragraphIndent) : element.paragraphIndent,
                  bounds: { ...element.bounds, y: flowCursorY, height: part.height },
                  zIndex: nextFlowZ++, textRuns: part.runs, firstLineLeadingPt: part.firstLineLeadingPt,
                  autoLineSpacingPct: part.autoLineSpacingPct,
                });
                flowCursorY += part.height;
                index++;
              }
            }
            kept = plainText ? keptTextBreak(currentElements, kept, paragraphStyle, element.textRuns!, lines, firstOnPage) : undefined;
            previousParagraph = paragraphStyle;
          } else if (
            shapes.length === 0 &&
            !pStr.includes("<w:drawing") &&
            pSegments.length === 1 &&
            bIdx !== section.end &&
            bIdx < bodyBlocks.length - 1 &&
            parsedFlow.emptyAdvancePt > 0
          ) {
            if (ensureVerticalSpace(before + parsedFlow.emptyAdvancePt)) before = 0;
            kept = paragraphStyle.keepNext ? kept ?? { index: currentElements.length, top: flowCursorY + before } : undefined;
            flowCursorY += before + parsedFlow.emptyAdvancePt;
            firstEmptyBottom ??= flowCursorY;
            previousParagraph = paragraphStyle;
          }
        }
      }

      if (canFlow && !pages.length && bodyFlow.length + bodyTables.length === bIdx && pSegments.length === 1 && !listLabel) {
        const width = section.size.width - section.margin.left - section.margin.right;
        const paragraph = bodyParagraph(rawParagraph, currentElements.slice(start), paragraphStyle, width, mixedTables || textBody);
        if (paragraph) bodyFlow.push(paragraph);
      }

      if (bIdx === section.end && bIdx < bodyBlocks.length - 1) {
        kept = undefined;
        const next = sections[sectionIndex + 1];
        const continuous = next.startType === "continuous" &&
          next.size.width === section.size.width && next.size.height === section.size.height;
        if (!continuous) {
          flushPage(true);
          // A facing-page section may need an entirely blank sheet, including its running content.
          if ((next.startType === "evenPage" && pageStart.number % 2 === 1) ||
              (next.startType === "oddPage" && pageStart.number % 2 === 0)) flushPage(true, true);
          pageStart = { ...pageStart, index: sectionIndex + 1, first: true, displayed: next.running.start ?? pageStart.displayed };
          flowCursorY = bodyArea().top;
        }
        sectionIndex++;
        section = next;
      }
    }

    // Flush last page
    flushPage(true);

    const hasRunningReferences = sections.some(s => kinds.some(kind => Object.keys(s.running[kind]).length));
    if (hasRunningReferences || bodyFields.present) {
      const actual = { pages: pages.length, sections: sectionPageCounts, bodyFields: bodyFields.values };
      const loaded = new Set<string>();
      let changed = false;
      for (const [i, page] of pages.entries()) {
        const start = pageStarts[i];
        if (!start) continue;
        if (bodyFields.present) bodyFields.resolve(page, start.displayed, actual);
        if (!hasRunningReferences) continue;
        for (const kind of kinds) {
          const variants = sections[start.index].running[kind];
          const variant = variantOf(start);
          if (!Object.hasOwn(variants, variant)) continue;
          const id = variants[variant];
          const part = runningParts.get(id);
          if (part && storyErrors.has(part)) throw storyErrors.get(part);
          if (!part || runningKinds.get(id) !== kind || !stories.has(part)) {
            missingParts.add(kind);
            continue;
          }
          if (loaded.has(part)) continue;
          const story = stories.get(part)!;
          story.images = await readRelationships(part, false, story.visibleImages);
          recordImages(story, story.images);
          loaded.add(part);
        }
        const area = layoutPage(start, actual, page);
        const original = areaFor(start);
        changed ||= area.top !== original.top || area.bottom !== original.bottom;
      }
      // Field widths can change a line or table break. Remeasure using the
      // destination pages, retaining the existing bound for pagination cycles.
      if (changed || bodyFields.changed) {
        if (pass < 4) return this.layoutDocument(zip, requireResolvedParts, actual, pass + 1);
        if (changed) warnings.push("Page count fields changed the running area after repeated pagination.");
        if (bodyFields.changed) warnings.push("Body page fields changed after repeated pagination.");
      }
    }

    if (missingParts.size) {
      const message = "[CONTENT_LOSS] Cannot resolve required Word parts (" + [...missingParts].join(", ") + ").";
      if (requireResolvedParts) throw new Error(message);
      warnings.push(message);
    }
    for (const id of hiddenImages) if (!visibleImages.has(id)) delete resources[id];
    // Only compare the selected, visible story. Blank forms and documents
    // containing solely deletions or hidden runs are legitimate inputs.
    const hasText = pages.some(p => p.elements.some(e => e.textRuns?.some(r => r.text.trim()) ||
      e.tableData?.cells.some(row => row.some(c => c.textRuns.some(r => r.text.trim())))));
    if (!hasText && Array.from(body.visible.matchAll(/<[wm]:t(?:\s[^>]*)?>([^<]+)<\/[wm]:t>/g))
      .some(([, value]) => unescapeXmlEntities(value).trim())) {
      throw new Error("[CONTENT_LOSS] Visible Word body text produced no Canvas text.");
    }
    const firstPage = pages[0];
    const only = firstPage.elements[0];
    if (pages.length === 1 && sections.length === 1 && columns[0].count === 1 && !runningParts.size &&
        bodyBlocks.length === 1 && bodyBlocks[0].kind === "tbl" && firstPage.elements.length === 1 &&
        only?.tableData?.cells.some(row => row.some(cell => cell.paragraphLayouts?.some(p => p.nestedTable)))) {
      firstPage.wordTableBody = { id: only.id, bounds: { ...only.bounds }, marginsPt: section.margin,
        compatibilityMode: wordCompatibilityMode(settings) };
    }
    // Preserve plain text stories too. A default or exact line height
    // does not by itself require absolute placement.
    if (canFlow && pages.length === 1 && bodyFlow.length && bodyFlow.length + bodyTables.length === bodyBlocks.length &&
        (bodyTables.length || textBody ? firstPage.elements.length === bodyBlocks.length :
          firstPage.elements.some(e => e.autoLineSpacingPct) &&
          firstPage.elements.some(e => !e.inlineRow && e.id !== bodyFlow[0].id))) {
      firstPage.wordBody = {
        ...(bodyTables.length && { tables: bodyTables }),
        marginsPt: section.margin, paragraphs: bodyFlow, compatibilityMode: wordCompatibilityMode(settings),
      };
    }
    const docWidthPt = firstPage.bounds.width;
    const docHeightPt = firstPage.bounds.height;
    const docOrientation = docWidthPt > docHeightPt ? "landscape" : "portrait";

    return {
      title: (await wordDocumentTitle(zip)) ?? "Extracted Canvas Document",
      wordNotes: wordNotes.length ? wordNotes : undefined,
      defaultLanguages,
      wordDefaultTabPt,
      wordDecimalSymbol,
      pageSize: {
        name:
          (Math.abs(docWidthPt - 595.28) < 2 && Math.abs(docHeightPt - 841.89) < 2) ||
          (Math.abs(docWidthPt - 841.89) < 2 && Math.abs(docHeightPt - 595.28) < 2)
            ? "A4"
            : "Custom",
        widthPt: docWidthPt,
        heightPt: docHeightPt,
        orientation: docOrientation,
        unit: "pt",
      },
      marginsPt: { top: 0, right: 0, bottom: 0, left: 0 },
      pages,
      resources,
      diagnostics: { notices, warnings },
    };
  }

  private parseVmlShape(
    shapeXml: string,
    relsMap: Map<string, string>,
    pageIdx: number,
    elemIdx: number,
    styleSheet: WordStyleSheet,
    page?: AnchorPage,
    objectId?: string
  ): VmlElement | null {
    const tagMatch = shapeXml.match(/<v:(rect|roundrect|shape|line|oval|polyline)\b/);
    if (!tagMatch) return null;
    const tag = tagMatch[1];

    const openTagMatch = shapeXml.match(/<v:[a-zA-Z0-9_:-]+[^>]*>/);
    const openTagStr = openTagMatch ? openTagMatch[0] : shapeXml;
    const attrs = parseXmlAttributes(openTagStr);
    const styleStr = attrs["style"] || "";
    const styleMap = parseVmlStyle(styleStr);
    if (hiddenVml(styleMap)) return null;

    // Attribute values are already decoded, including literal entity text in layer names.
    const altText = objectId ?? attrs.alt ?? "";
    const titleText = attrs["o:title"] ?? "";
    const vmlId = attrs.id ?? "";
    const elementId = altText || vmlId || `elem_p${pageIdx}_e${elemIdx}`;
    // Word keeps the exported shape id and alt text but drops o:title on save.
    // A cell-like suffix alone isn't enough to promote an isolated label.
    const savedRect = tag === "rect" && !!attrs["o:spid"];
    const cellAddress = tag === "rect" ? altText?.match(cellIdPattern) : undefined;
    const heightHint = readLineHeightHint(vmlId);
    const widthHint = readWordWidthHint(heightHint?.shapeId ?? vmlId);
    const shapeId = widthHint?.shapeId ?? heightHint?.shapeId ?? vmlId;
    const cellShape = cellAddress
      ? shapeId.match(/^s_\d+_\d+(?:_inset(?<inset>\d+))?(?:_wrap(?<wrap>[nhfumb0]{2}))?(?:_hdr(?<header>\d+)(?:_grid_(?<grid>.*))?)?$/)?.groups
      : undefined;
    const savedCell = savedRect && cellShape && cellAddress;
    const exportedShapeId = /^s_\d+_\d+$/.test(shapeId);
    // Use the story position in alt only for exported shapes, including
    // Word's saved form with o:spid in place of the title.
    const wordStory = (cellShape || exportedShapeId) && (titleText || attrs["o:spid"])
      ? runningStory(cellAddress?.[1] ?? altText, pageIdx) : undefined;
    // Word omits single spacing in both the paragraph and document defaults
    // on save. Restore native flow defaults only for our exported text.
    const savedExport = savedRect && exportedShapeId;
    const paragraphTitle = wordParagraphTitle(altText);
    const inlineLabel = paragraphTitle !== undefined && paragraphTitle === altText;
    const savedInline = savedExport && inlineLabel;
    // Word assigns o:spid when saving our VML. On subsequent exports
    // the shape id records that Word has already sized the paragraph.
    const savedParagraph = paragraphTitle !== undefined &&
      (savedExport || /^s_\d+_\d+_flow$/.test(vmlId));
    // Our unedited export still has the matching title and its width
    // allowance, but Word has not fitted the text to that width yet.
    const exportedParagraph = exportedShapeId && paragraphTitle !== undefined && titleText === paragraphTitle;
    const elementName = titleText || attrs.name ||
      (savedCell ? `Table_Cell_${savedCell[2]}_${savedCell[3]}` : undefined);

    const zIndex = parseInt(styleMap["z-index"] || "1", 10);
    // Child pictures have their own styles and relationships. Read the
    // frame separately, and keep the original paragraphs for the text runs.
    const frame = shapeXml.includes("<w:pict") ? paragraphContent(shapeXml).text : shapeXml;
    const strokeDashed = frame.includes('dashstyle="dash"') || frame.includes('dashstyle="dot"') || undefined;

    const position = (width: number, height: number, left = 0, top = 0) => {
      const h = vmlAxis(styleMap, "horizontal", left);
      const v = vmlAxis(styleMap, "vertical", top);
      const x = page && pageAxis(h)
        ? anchorPosition(h, page.width, page.margin.left, page.margin.right, width, 0) : h.offset ?? left;
      const y = page && pageAxis(v)
        ? anchorPosition(v, page.height, page.margin.top, page.margin.bottom, height, 0) : v.offset ?? top;
      return { x, y };
    };

    // 1. Line shape (<v:line from="..." to="..."/>)
    if (tag === "line") {
      let [x1, y1] = parseCoordPair(attrs["from"]);
      let [x2, y2] = parseCoordPair(attrs["to"]);
      // Word may sort each axis independently on save and encode its direction in style.
      const flip = (styleMap.flip ?? "").toLowerCase();
      if (flip.includes("x")) [x1, x2] = [x2, x1];
      if (flip.includes("y")) [y1, y2] = [y2, y1];

      const gridLine = /^s_\d+_\d+_edge\d+$/.test(vmlId) &&
        /_edge_[hv]_\d+_\d+_\d+$/.test(altText ?? "");
      const strokeColor = attrs.strokecolor ? vmlColor(attrs.strokecolor) : gridLine ? "#000000" : undefined;
      const strokeWidth = attrs.strokeweight ? parsePt(attrs.strokeweight) : gridLine ? 0.75 : 1;

      // Translate the whole segment, retaining its direction and zero-length
      // axes. Alignment uses the extent between the two endpoints.
      const { bounds, lineDirection } = lineFromEndpoints(x1, y1, x2, y2);
      const origin = position(bounds.width, bounds.height, bounds.x, bounds.y);
      return {
        id: elementId,
        wordStory,
        name: elementName || "Line",
        type: "line",
        gridBorder: gridLine ? readGridBorder(frame, strokeColor!, strokeWidth) : undefined,
        bounds: { ...bounds, ...origin }, lineDirection,
        zIndex,
        style: {
          strokeColor,
          strokeWidth,
          strokeDashed,
        },
      };
    }

    // Coordinates for Rect / Shape / Roundrect
    const width = parsePt(styleMap["width"]);
    const height = parsePt(styleMap["height"]);
    const { x, y } = position(width, height);

    const filled = attrs["filled"] !== "f" && attrs["filled"] !== "false";
    const stroked = !/^(?:f|false|0|off)$/i.test(attrs.stroked ?? "");

    const fillColor = filled && attrs.fillcolor ? vmlColor(attrs.fillcolor) : undefined;
    // Word omits the black stroke color and the default 0.75pt weight independently.
    const strokeColor = stroked && (attrs.strokecolor || savedRect) ? vmlColor(attrs.strokecolor || "#000000") : undefined;
    const weight = attrs.strokeweight ?? (savedRect ? "0.75pt" : undefined);
    const strokeWidth = stroked && weight ? parsePt(weight) : undefined;
    // A uniform Word grid uses the rectangle's own outline instead of
    // separate lines. Read the current VML, including edits made in Word.
    // Older exports have no header marker. Leave generic canvas cells alone.
    const wordCell = cellShape && cellAddress && (wordStory || wordTableId.test(cellAddress[1])) &&
      (savedRect || cellShape.header !== undefined || /_Cell_\d+_\d+$/.test(titleText ?? ""));
    const cellInfo: Pick<VmlElement, "tableHeaderRows" | "tableGrid" | "cellOutline"> = {};
    if (cellShape?.header !== undefined) cellInfo.tableHeaderRows = Number(cellShape.header);
    if (wordCell) {
      if (cellShape.grid) cellInfo.tableGrid = cellShape.grid;
      cellInfo.cellOutline = strokeWidth && strokeWidth > 0
        ? readGridBorder(frame, strokeColor ?? "#000000", strokeWidth)
        : { color: "#000000", widthPt: 0, style: "NONE" };
    }

    let cornerRadius: number | undefined;
    if (tag === "roundrect" && attrs["arcsize"]) {
      const arcText = attrs["arcsize"].trim();
      const arc = parseFloat(arcText) / (arcText.endsWith("f") ? 65536 : arcText.endsWith("%") ? 100 : 1);
      if (!isNaN(arc) && arc > 0) {
        const minSide = Math.max(1, Math.min(width, height));
        // Phase 31.1 Empirical Verification: Word for Mac native rendering renders
        // corner radius R = arcsize * minSide
        cornerRadius = Math.round(Math.min(0.5, arc) * minSide * 100) / 100;
      }
    }

    // 1b. Shadow (<v:shadow>)
    let shadow: CanvasStyle["shadow"] = undefined;
    const shadowMatch = frame.match(/<v:shadow\b[^>]*>/);
    if (shadowMatch) {
      const sAttrs = parseXmlAttributes(shadowMatch[0]);
      if (sAttrs["on"] === "t" || sAttrs["on"] === "true") {
        const sColor = sAttrs["color"]
          ? sAttrs["color"].startsWith("#")
            ? sAttrs["color"]
            : `#${sAttrs["color"]}`
          : undefined;
        let sOffX = 0;
        let sOffY = 0;
        if (sAttrs["offset"]) {
          const parts = sAttrs["offset"].split(",");
          if (parts.length >= 2) {
            sOffX = parsePt(parts[0]);
            sOffY = parsePt(parts[1]);
          }
        }
        const sOpacity = sAttrs["opacity"] ? parseFloat(sAttrs["opacity"]) : undefined;
        shadow = {
          color: sColor && vmlColor(sColor),
          offsetX: sOffX,
          offsetY: sOffY,
          opacity: sOpacity,
        };
      }
    }

    let fillOpacity: number | undefined;
    let gradient: CanvasStyle["gradient"];
    const vFillMatch = frame.match(/<v:fill\b[^>]*>/);
    if (vFillMatch) {
      const fAttrs = parseXmlAttributes(vFillMatch[0]);
      if (filled && fAttrs.type === "gradient") {
        const stops = [];
        for (const entry of (fAttrs.colors ?? "").split(";")) {
          const stop = entry.trim().match(/^([\d.]+)(%|f)?\s+(#(?:[a-f\d]{3}){1,2})$/i);
          if (!stop) continue;
          const unit = stop[2] === "%" ? 100 : stop[2] === "f" ? 65536 : 1;
          const position = Number(stop[1]) / unit;
          if (position >= 0 && position <= 1) stops.push({ position, color: vmlColor(stop[3]) });
        }
        stops.sort((a, b) => a.position - b.position);
        const first = fAttrs.color || fillColor;
        if (first && stops[0]?.position !== 0) stops.unshift({ position: 0, color: vmlColor(first) });
        if (fAttrs.color2 && stops.at(-1)?.position !== 1) stops.push({ position: 1, color: vmlColor(fAttrs.color2) });
        if (stops.length >= 2) gradient = { type: "linear", angle: Number(fAttrs.angle ?? 0), stops };
      }
      if (fAttrs["opacity"]) {
        const op = parseFloat(fAttrs["opacity"]);
        if (!isNaN(op)) fillOpacity = op;
      }
    }

    let rotation: number | undefined;
    if (styleMap["rotation"]) {
      const rot = parseFloat(styleMap["rotation"]);
      if (!isNaN(rot) && rot !== 0) rotation = rot;
    }

    const style: CanvasStyle = {
      fillColor,
      gradient,
      fillOpacity,
      strokeColor,
      strokeWidth,
      strokeDashed,
      cornerRadius,
      shadow,
    };

    // 2. Check imagedata
    const imgTagMatch = frame.match(/<v:imagedata\b[^>]*>/);
    if (imgTagMatch) {
      const imgAttrs = parseXmlAttributes(imgTagMatch[0]);
      const rId = vmlImageRelation(imgAttrs);
      if (rId) {
        const resId = relsMap.get(rId);

        const imageCrop = wordImageCrop(imgAttrs, "vml");

        return {
          id: elementId,
          wordStory,
          name: elementName || imgAttrs["o:title"] || "image",
          type: "image",
          bounds: { x, y, width, height },
          zIndex,
          rotation,
          style,
          imageRef: resId,
          imageScaleMode: imageCrop ? "CROP" : "STRETCH",
          imageCrop,
        };
      }
    }

    // 3. Check textbox, padding & vertical alignment
    let innerPaddingPt: CanvasPadding | undefined;
    let verticalAlign: "top" | "center" | "bottom" | undefined;
    const textboxTagMatch = frame.match(/<v:textbox\b[^>]*>/);
    let autoFit: boolean | undefined;
    if (textboxTagMatch) {
      const tbAttrs = parseXmlAttributes(textboxTagMatch[0]);
      if (tbAttrs["inset"]) {
        const parts = tbAttrs["inset"].split(",").map((p) => parsePt(p));
        if (parts.length >= 4) {
          innerPaddingPt = {
            left: parts[0],
            top: parts[1],
            right: parts[2],
            bottom: parts[3],
          };
        }
      } else if (savedRect) {
        // The omitted VML textbox inset is 0.1in horizontally and 0.05in vertically.
        innerPaddingPt = { left: 7.2, top: 3.6, right: 7.2, bottom: 3.6 };
      }
      // Restore the Word grid margin before measuring soft wraps. Older
      // exports use unadjusted insets and have no correction in their id.
      if (innerPaddingPt && cellShape?.inset) {
        const correction = twipToPt(Number(cellShape.inset));
        if (correction <= width) {
          innerPaddingPt.right = Math.round(((innerPaddingPt.right ?? 0) + correction) * 10000) / 10000;
        }
      }
      const tbStyle = parseVmlStyle(tbAttrs.style ?? "");
      const fit = tbStyle["mso-fit-shape-to-text"];
      if (/^(?:f|false|0|off|t|true|1|on)$/i.test(fit ?? "")) autoFit = /^(?:t|true|1|on)$/i.test(fit);
      const anchor = (tbStyle["v-text-anchor"] ?? styleMap["v-text-anchor"])?.toLowerCase();
      if (anchor === "middle") verticalAlign = "center";
      else if (anchor === "bottom") verticalAlign = "bottom";
      else if (anchor === "top") verticalAlign = "top";
    }

    const nestedCell = tag === "rect" && cellIdPattern.test(elementId) && /<w:tbl\b/.test(shapeXml);
    const paragraphs = outerWordElements(shapeXml, nestedCell ? /<\/?w:(p|tbl)(?:\s[^>]*?)?\/?>/g :
      /<\/?w:(p)(?:\s[^>]*?)?\/?>/g).map(p => p.xml);
    // Measure the actual Word layout first. Only restore a matching, single
    // Figma paragraph for downstream renderers, never inherited spacing.
    const authored = heightHint && (cellShape || exportedShapeId) && paragraphs.length === 1
      ? heightHint.restore(parseParagraphSpacing(paragraphProperties(paragraphs[0])))
      : undefined;
    // Older canvas exports use a single flat label with manual breaks.
    // Preserve those while retaining true cell paragraphs and paragraph marks.
    if (tag === "rect" && cellIdPattern.test(elementId) && paragraphs.length &&
        (nestedCell || savedCell || (wordCell && cellShape.wrap) || paragraphs.length > 1 || /<wp:inline\b|<w:ind\b/.test(shapeXml) ||
          /<w:rPr\b/.test(paragraphProperties(paragraphs[0])))) {
      const innerWidth = Math.max(1, width - (innerPaddingPt?.left ?? 0) - (innerPaddingPt?.right ?? 0));
      const { content } = this.parseCellParagraphs(paragraphs, innerWidth, styleSheet, relsMap, undefined,
        wordCell ? cellShape.wrap : undefined);
      if (authored) {
        for (const run of content.textRuns) Object.assign(run, authored);
        for (const layout of content.paragraphLayouts) Object.assign(layout, authored);
      }
      return {
        id: elementId, wordStory, name: elementName, type: "text", bounds: { x, y, width, height }, zIndex,
        rotation, style, innerPaddingPt, verticalAlign, textRuns: content.textRuns,
        paragraphAlign: content.align, cellContent: content, ...cellInfo,
      };
    }
    const parasToProcess = paragraphs.length > 0 ? paragraphs : [shapeXml];
    const plainBox = tag === "rect" && !filled && !stroked && (!verticalAlign || verticalAlign === "top") &&
      !innerPaddingPt?.top && !innerPaddingPt?.bottom;
    const wrap = styleMap["mso-wrap-style"]?.toLowerCase();
    const wordBoxWrap = (savedParagraph || exportedParagraph) && plainBox && autoFit && !rotation && !innerPaddingPt?.left &&
      !innerPaddingPt?.right && paragraphs.length === 1 && !/<wp:inline\b/.test(shapeXml) &&
      (wrap === "none" || wrap === "square") ? wrap : undefined;
    const vmlTextBox: CanvasElement["vmlTextBox"] = textboxTagMatch && !wordBoxWrap && !cellShape
      ? { wrap: wrap === "none" || wrap === "square" ? wrap : undefined, fitShapeToText: autoFit }
      : undefined;
    const textRuns: CanvasTextRun[] = [];
    let paragraphIndent: CanvasParagraphIndent | undefined;
    let firstLineLeadingPt: number | undefined;
    let autoLineSpacingPct: number[] | undefined;
    let autoLineGapPt: number | undefined;
    let autoLineGapsPt: number[] | undefined;
    let autoLineBeforePt: number[] | undefined;
    let breakBeforePicture: boolean | undefined;
    let splitHangul: boolean | undefined;
    let hwpxFitSingleLine: boolean | undefined;
    let singleLine: boolean | undefined;
    let unfittedWordWrap: boolean | undefined;

    const shapeStyles = this.shapeParagraphStyles(parasToProcess, styleSheet, savedInline || !!wordBoxWrap);
    for (let pIdx = 0; pIdx < parasToProcess.length; pIdx++) {
      const pXml = parasToProcess[pIdx];
      const pStyle = shapeStyles[pIdx];
      if (vmlTextBox && parasToProcess.length === 1) vmlTextBox.wordWrap = pStyle.wordWrap;
      if (wordBoxWrap && !savedParagraph) unfittedWordWrap = pStyle.wordWrap ?? true;
      const innerWidth = Math.max(1, width - (innerPaddingPt?.left ?? 0) - (innerPaddingPt?.right ?? 0));
      const indent = wordIndent(pStyle, undefined, innerWidth);
      const pRuns = this.paragraphRunsWithPictures(pXml, pStyle, styleSheet,
        wordTextBox(0, innerWidth, indent).followingWidth, relsMap);
      finishShapeParagraph(pXml, pRuns, pStyle, styleSheet, pIdx === parasToProcess.length - 1,
        parasToProcess.length > 1 ? indent : undefined, !!wordBoxWrap);
      if (pRuns.length === 0) continue;
      const hasPicture = pRuns.some(r => r.inlinePicture);
      // Direct and inherited indents survive a resize even when we cannot
      // infer the first baseline from the height of the shape.
      if (parasToProcess.length === 1) {
        paragraphIndent = pRuns.some(r => r.listTabWidthPt) ? indent : nonzeroIndent(indent);
      }
      const plainLineBox = plainBox && (pStyle.lineHeightRule === "exact" || pStyle.lineHeightRule === "auto" ||
        (wordBoxWrap && pStyle.lineHeightRule === "atLeast"));
      if (parasToProcess.length === 1 && (hasPicture || plainLineBox)) {
        // Restore leading on plain text boxes only if their height matches
        // the measured paragraph. Keep arbitrary shape geometry intact.
        const layout = measurePictureParagraph(pRuns, pStyle, innerWidth, indent, "flow");
        if (hasPicture || Math.abs(layout.height - height) < 0.05) {
          paragraphIndent = layout.paragraphIndent;
          // Word export uses wordWrap=0 for fitted one-line shapes too.
          splitHangul = layout.multiline ? layout.breakHangulWords : undefined;
          hwpxFitSingleLine = layout.hwpxFitSingleLine;
          firstLineLeadingPt = layout.singleLineOffsetPt ?? layout.firstLineLeadingPt ?? layout.autoLines?.metrics?.firstLeadingPt;
          autoLineSpacingPct = layout.autoLines?.metrics?.spacingPct;
          autoLineGapPt = layout.autoLines?.metrics?.gapPt;
          autoLineGapsPt = layout.autoLines?.metrics?.wrappedGapsPt;
          autoLineBeforePt = layout.autoLines?.metrics?.beforePt;
          breakBeforePicture = layout.autoLines?.metrics?.breakBeforePicture;
          // A page cut can leave a text-only fragment of an inline picture
          // paragraph. Recover its measured Hangul advance even when no word
          // would move, still respecting the width cap of every soft line.
          if (inlineLabel && exportedParagraph && !hasPicture &&
              autoFit && !rotation && wrap === "square" && !innerPaddingPt?.left && !innerPaddingPt?.right &&
              layout.autoLines?.metrics && layout.multiline && !splitHangul &&
              !(wordHangulProjection(pRuns)?.runs ?? pRuns).some(r => r.hwpxHangulRatioPct || /[^가-힣 ]/u.test(r.text))) {
            fitHangulWords(pRuns, layout.lines, true);
          }
          // Word saves fitted labels at their actual text width. A viewer
          // with slightly wider glyphs can wrap the last word out of the box.
          if ((savedRect || (savedParagraph && wordBoxWrap)) && plainLineBox && !rotation && !hasPicture &&
              autoFit && layout.singleLineOffsetPt !== undefined &&
              wrap === "none" && isWordToggleEnabled(pXml, "w:wordWrap") === false) {
            singleLine = true;
          }
        }
      }
      textRuns.push(...pRuns);
    }

    if (plainBox && !rotation && parasToProcess.length > 1) {
      const inner = width - (innerPaddingPt?.left ?? 0) - (innerPaddingPt?.right ?? 0);
      firstLineLeadingPt = fixedShapeLeading(textRuns, inner, height);
    }
    if (authored) for (const run of textRuns) Object.assign(run, authored);
    const hasText = textRuns.length > 0;
    let type: CanvasElementType = hasText ? "text" : "card";
    if (tag === "oval") {
      type = "oval";
    } else if (tag === "shape" && attrs["path"]) {
      type = "vector";
    }

    let vectorPoints: { x: number; y: number }[] | undefined;
    let vectorSubpaths: { points: { x: number; y: number }[]; closed: boolean }[] | undefined;
    let vectorPath: string | undefined;
    let originalBounds: CanvasBounds | undefined;
    let clipBounds: CanvasBounds | undefined;
    if (type === "vector" && attrs["path"]) {
      const parsed = SvgPath.fromVml(attrs["path"]);
      const extent = parsed.getBounds();
      const [originX, originY] = parseCoordPair(attrs.coordorigin);
      const [coordW, coordH] = parseCoordPair(attrs.coordsize);
      let space = extent;
      if (coordW > 0 && coordH > 0 && width > 0 && height > 0) {
        const minX = Math.min(originX, extent.minX);
        const minY = Math.min(originY, extent.minY);
        const maxX = Math.max(originX + coordW, extent.maxX);
        const maxY = Math.max(originY + coordH, extent.maxY);
        space = { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
        if (space.width > coordW || space.height > coordH) {
          // Keep the full path in its original coordinate system. Both renderers
          // already use originalBounds and clipBounds for a cropped vector.
          originalBounds = {
            x: x + (minX - originX) * width / coordW,
            y: y + (minY - originY) * height / coordH,
            width: space.width * width / coordW, height: space.height * height / coordH,
          };
          clipBounds = { x, y, width, height };
        }
      }
      vectorPath = parsed.commands.length ? parsed.toVmlPath(1000, 1000, space) : attrs["path"];
      const wHwpu = Math.max(10, Math.round((originalBounds?.width ?? width) * 100));
      const hHwpu = Math.max(10, Math.round((originalBounds?.height ?? height) * 100));
      vectorSubpaths = parsed.toHwpxSubpathsWithClosed(wHwpu, hHwpu, 6, space);
      vectorPoints = vectorSubpaths.flatMap(subpath => subpath.points);
    }

    return {
      id: elementId,
      wordStory,
      name: elementName,
      ...cellInfo,
      type,
      bounds: { x, y, width, height },
      zIndex,
      rotation,
      style,
      innerPaddingPt,
      textRuns: hasText ? textRuns : undefined,
      paragraphAlign: shapeStyles[0]?.align ?? "left",
      paragraphIndent,
      firstLineLeadingPt,
      autoLineSpacingPct,
      autoLineGapPt,
      autoLineGapsPt,
      autoLineBeforePt,
      breakBeforePicture,
      breakHangulWords: splitHangul,
      hwpxFitSingleLine,
      vmlTextBox: hasText ? vmlTextBox : undefined,
      wordBoxWrap,
      wordLineWidth: wordBoxWrap && !savedParagraph && widthHint &&
        ptToHwpu(width) === ptToHwpu(widthHint.lineWidth.boxPt) ? widthHint.lineWidth : undefined,
      unfittedWordWrap,
      singleLine,
      verticalAlign,
      vectorPath,
      originalBounds,
      clipBounds,
      vectorPoints,
      vectorSubpaths,
    };
  }

  /** Keep paragraph spacing outside manual lines, including the empty line after a final break. */
  private *inlineParts(
    xml: string, style: PartialParagraphStyle, sheet: WordStyleSheet, label: WordListLabel | undefined,
    width: number, layout: Omit<InlineLayout, "emptyHeight">, firstLinePt = 0
  ) {
    const { manual: splitLines, reflow, separatePictures, tabTokens } = layout;
    const textPart = (runs: CanvasTextRun[]) => {
      // Only independent boxes need extra room. On an editable line the
      // next object starts exactly where the preceding glyphs end.
      const w = Math.min(width, Math.max(1, wordTextWidth(runs) + (reflow ? 0 : 4)));
      const element: CanvasElement = {
        id: "", type: "text", style: {}, zIndex: 0,
        bounds: { x: 0, y: 0, width: w, height: 0 },
        textRuns: runs, verticalAlign: "top", textAutoResize: "HEIGHT",
      };
      measureInlineTextBox(element, runs, style, separatePictures);
      return { kind: "text" as const, element };
    };
    let trailingBreak = 0;
    for (const part of paragraphParts(xml, style, sheet)) {
      if (part.kind !== "text") {
        if (part.kind === "drawing" ? inlineDrawing(part.xml)
          : outerVmlShapes(part.xml).some(s => vmlPicture(s.xml) && isInlineVmlShape(s.xml))) trailingBreak = 0;
        yield part;
        continue;
      }
      const runs = this.extractRunsFromParagraphXml(part.xml, style, sheet, width, tabTokens);
      prependListLabel(runs, label, firstLinePt, () => wordRunStyle(paragraphMark(xml).mark ?? "", style, sheet));
      label = undefined;
      if (!runs.length) continue;
      if (!splitLines) {
        yield textPart(runs);
        continue;
      }
      let line: CanvasTextRun[] = [];
      for (const run of runs) {
        const pieces = run.text.split(/\r\n?|\n/);
        for (const [index, text] of pieces.entries()) {
          if (index) {
            if (line.length) yield textPart(line);
            line = [];
            trailingBreak = wordLineHeight(run);
            const height = reflow && style.lineHeightRule === "auto" ? emptyWordLineHeight(run) : trailingBreak;
            yield { kind: "break" as const, height, breakRun: run };
          }
          if (text) {
            line.push(pieces.length === 1 ? run : { ...run, text });
            trailingBreak = 0;
          }
        }
      }
      if (line.length) yield textPart(line);
    }
    if (trailingBreak) {
      // A final empty line uses the paragraph mark, not the preceding glyph.
      if (reflow && (style.lineHeightRule === "auto" || style.lineHeightRule === "atLeast")) {
        const { mark } = paragraphMark(xml);
        const breakRun = { ...wordRunStyle(mark ?? "", style, sheet), text: "", paragraphMark: true };
        const height = style.lineHeightRule === "auto" ? emptyWordLineHeight(breakRun) : wordLineHeight(breakRun);
        yield { kind: "break" as const, height, breakRun };
      } else {
        yield { kind: "break" as const, height: trailingBreak };
      }
    }
  }

  private paragraphRunsWithPictures(
    xml: string, style: PartialParagraphStyle, sheet: WordStyleSheet, width: number, images: Map<string, string>,
    tabTokens?: Set<CanvasTextRun>, boxes?: CellBox[], inline?: WordCellTextBoxes
  ): CanvasTextRun[] {
    if (!boxes && !tabTokens && !xml.includes("<w:drawing") && !xml.includes("<v:imagedata")) {
      return this.extractRunsFromParagraphXml(xml, style, sheet, width);
    }
    if (/<w:p?tab/.test(xml)) tabTokens ??= new Set();
    const runs: CanvasTextRun[] = [];
    const box = { width, height: 0, margin: { left: 0, right: 0, top: 0, bottom: 0 } };
    const addPicture = (inlinePicture: NonNullable<CanvasTextRun["inlinePicture"]>, properties?: Partial<CanvasTextRun>) => {
      runs.push({
        text: "", fontSizePt: style.fontSizePt, lineHeightRule: style.lineHeightRule,
        lineHeightPct: style.lineHeightPct, lineHeightPt: style.lineHeightPt, ...properties, inlinePicture,
      });
    };
    const addVml = (shape: string, properties?: Partial<CanvasTextRun>) => {
      const element = this.parseVmlShape(shape, images, 0, runs.length, sheet, undefined, "inline_box");
      if (element?.imageRef && vmlPicture(shape)) {
        fitVmlPicture(element, width);
        addPicture({ imageRef: element.imageRef, widthPt: element.bounds.width,
          heightPt: element.bounds.height, crop: element.imageCrop }, properties);
      } else if (inline && element?.textRuns?.some(r => r.text || r.inlinePicture)) {
        addPicture(inline.reserve(element));
      }
    };
    for (const part of paragraphParts(xml, style, sheet)) {
      const content = part.kind !== "text"
        ? collectCellBoxes(part.xml, part.kind, runs, boxes, shape => addVml(shape, part.inlinePictureStyle)) : part.xml;
      if (!content) continue;
      if (part.kind !== "drawing") {
        runs.push(...this.extractRunsFromParagraphXml(content, style, sheet, width, tabTokens));
      } else if (inlineDrawing(content)) {
        const textBox = inline && content.includes("<wps:txbx") && !content.includes("<wpg:wgp");
        for (const picture of this.parseDrawingElements(content, box, 0, images, 0, 0, sheet)) {
          const inlinePicture = picture.imageRef ? {
            imageRef: picture.imageRef, widthPt: picture.bounds.width, heightPt: picture.bounds.height, crop: picture.imageCrop,
          } : textBox && picture.textRuns?.some(r => r.text || r.inlinePicture) ? inline.reserve(picture) : undefined;
          if (inlinePicture) addPicture(inlinePicture, part.inlinePictureStyle);
        }
      }
    }
    if (tabTokens?.size) measureParagraphTabs(runs, tabTokens, style, width);
    return runs;
  }

  private extractRunsFromParagraphXml(
    pXml: string,
    paragraphStyle: PartialParagraphStyle,
    styleSheet: WordStyleSheet,
    width?: number,
    tabTokens?: Set<CanvasTextRun>
  ): CanvasTextRun[] {
    const out: CanvasTextRun[] = [];
    const rRegex = /<w:r\b[^>]*?(?:\/>|>[\s\S]*?<\/w:r>)|<m:oMath\b[^>]*?(?:\/>|>[\s\S]*?<\/m:oMath>)/g;
    const runs = Array.from(pXml.matchAll(rRegex)).map((m) => m[0]);
    if (pXml.includes("<m:oMath") && (pXml.match(/<m:oMath\b/g)?.length ?? 0) !==
        runs.filter(r => r.startsWith("<m:oMath")).length) {
      throw new Error("[CONTENT_LOSS] Word equation missing or malformed in paragraph.");
    }
    const tabSpaces = "    ";
    const stops = /<w:p?tab/.test(pXml) ? leftTabStops(paragraphStyle) : undefined;
    const tabs = stops && new Set<number>();
    let firstTab: { run: number; offset: number } | undefined;

    for (const rXml of runs) {
      if (rXml.startsWith("<m:oMath")) {
        const equation = parseWordEquation(rXml);
        const text = equationText(equation);
        if (text) out.push({ ...wordRunStyle("", paragraphStyle, styleSheet), text, equation,
          fontFamily: "Cambria Math", highAnsiFontFamily: "Cambria Math" });
        continue;
      }
      const tokenRegex = /<w:t\b[^>]*\/>|<w:t\b[^>]*>([^<]*)<\/w:t>|<w:(?:br|cr|p?tab|sym|noBreakHyphen|softHyphen)\b[^>]*>/g;
      let text = "";
      let tokenMatch: RegExpExecArray | null;
      let style: ReturnType<typeof wordRunStyle> | undefined;
      while ((tokenMatch = tokenRegex.exec(rXml)) !== null) {
        if (tokenMatch[1] !== undefined) {
          const field = tokenMatch[0].match(/^<w:t f2wPageField="(\d+)">/);
          if (field) {
            style ??= wordRunStyle(rXml, paragraphStyle, styleSheet);
            if (text) out.push({ text, ...style });
            out.push(bodyFieldRun({ text: tokenMatch[1], ...style }, Number(field[1])));
            text = "";
          } else {
            text += unescapeXmlEntities(tokenMatch[1]);
          }
        } else if (tokenMatch[0].startsWith("<w:sym")) {
          style ??= wordRunStyle(rXml, paragraphStyle, styleSheet);
          if (text) out.push({ text, ...style });
          out.push({ ...style, ...readWordSymbol(tokenMatch[0]) });
          text = "";
        } else if (tokenMatch[0].startsWith("<w:noBreakHyphen")) {
          text += "\u2011";
        } else if (tokenMatch[0].startsWith("<w:softHyphen")) {
          text += "\u00ad";
        } else if (/^<w:p?tab/.test(tokenMatch[0])) {
          if (tabs) {
            style ??= wordRunStyle(rXml, paragraphStyle, styleSheet);
            if (text) out.push({ text, ...style });
            tabs.add(out.length);
            const token: CanvasTextRun = { text: tabSpaces, ...style };
            if (tokenMatch[0].startsWith("<w:ptab")) token.wordPositionTab = wordPositionTab(tokenMatch[0]);
            tabTokens?.add(token);
            out.push(token);
            text = "";
          } else {
            firstTab ??= { run: out.length, offset: text.length };
            text += tabSpaces;
          }
        } else if (!tokenMatch[0].startsWith("<w:t") && !/w:type\s*=\s*["'](?:page|column)["']/i.test(tokenMatch[0])) {
          text += "\n";
        }
      }

      if (text) out.push({ text, ...(style ?? wordRunStyle(rXml, paragraphStyle, styleSheet)) });
    }

    if (!tabTokens && tabs?.size && stops) measureLeftTabs(out, tabs, stops, width, breakHangulWords(paragraphStyle, out));
    // Word can split the tab into a separate run or join it with the body.
    if (firstTab) {
      const { run, offset } = firstTab;
      const current = out[run];
      const prefix = current.text.slice(0, offset);
      const label = [...out.slice(0, run), { ...current, text: prefix }];
      const gap = hangingTabGap(pXml, paragraphStyle, label);
      if (gap !== undefined) {
        const rest = current.text.slice(offset + tabSpaces.length);
        if (rest) out.splice(run + 1, 0, { ...current, text: rest });
        current.text = prefix + " ";
        current.listTabWidthPt = gap;
      }
    }
    return out;
  }

  /** Apply contextual spacing while the original style ids are available.
   * Shape paragraphs retain both sides of a gap for editing and export. */
  private shapeParagraphStyles(paragraphs: string[], sheet: WordStyleSheet, nativeFlow = false) {
    const styles = paragraphs.map(xml => this.resolveParagraphStyle(xml, sheet, nativeFlow || paragraphs.length > 1));
    for (let i = 1; i < styles.length; i++) {
      const { after, before } = paragraphSpacing(styles[i - 1], styles[i]);
      styles[i - 1].spaceAfterPt = after;
      styles[i].spaceBeforePt = before;
    }
    return styles;
  }

  private resolveParagraphStyle(
    pXml: string,
    styleSheet: WordStyleSheet,
    nativeFlow = true,
    tableStyle?: PartialParagraphStyle
  ): PartialParagraphStyle {
    const pPrXml = paragraphProperties(pXml);
    const pStyleTag = pPrXml.match(/<w:pStyle\b[\s\S]*?>/)?.[0];
    const styleId = pStyleTag ? parseXmlAttributes(pStyleTag)["w:val"] : "";
    const namedStyle = styleSheet.styles.get(styleId) ?? styleSheet.styles.get(styleSheet.defaultParagraphId ?? "");
    const base: PartialParagraphStyle = { ...styleSheet.defaults, ...tableStyle, ...namedStyle };

    const jc = resolveWordAlign(pPrXml);
    if (jc) base.align = jc;
    else if (pXml.includes("<m:oMath") && !/<w:(?:t|drawing|pict|sym|tab|ptab)\b/.test(pXml)) {
      const mathAlign = parseXmlAttributes(pXml.match(/<m:jc\b[^>]*>/)?.[0] ?? "")["m:val"];
      base.align = mathAlign === "left" || mathAlign === "right" ? mathAlign : "center";
    }
    const spacing = parseParagraphSpacing(pPrXml);
    const style = { ...base, ...spacing, ...paragraphBreakProperties(pPrXml), ...wordListProperties(pPrXml), ...wordIndentProperties(pPrXml),
      paragraphStyleId: styleId || styleSheet.defaultParagraphId };
    // Automatic spacing inherits separately. Retain the twip estimate for
    // automatic or nonzero line spacing until a line metric is available.
    if (style.zeroBeforeLines && !style.autoBefore) style.spaceBeforePt = 0;
    if (style.zeroAfterLines && !style.autoAfter) style.spaceAfterPt = 0;
    const tabs = wordTabStops(pPrXml);
    if (base.tabStops || tabs) {
      style.tabStops = mergeTabStops(styleSheet.defaults.tabStops, tableStyle?.tabStops, namedStyle?.tabStops, tabs);
      // Count actual tab tokens before pictures split a paragraph into fragments.
      if ((style.firstLineTwips ?? 0) < 0 && (style.tabStops?.length ?? 0) > 1) {
        style.multipleTabs = (pXml.match(/<w:tab\s*\/?>/g)?.length ?? 0) > 1;
      }
    }
    if (nativeFlow && !style.lineHeightRule && style.lineHeightPt === undefined) {
      style.lineHeightRule = "auto";
      style.lineHeightPct = 120;
    }
    // A direct line rule replaces the inherited unit as well as the value.
    if (style.lineHeightRule === "auto") delete style.lineHeightPt;
    else if (style.lineHeightRule) delete style.lineHeightPct;
    return style;
  }

  private layoutRunningContent(
    blocks: BodyBlock[], pageNumber: number, size: { width: number; height: number },
    margin: Required<CanvasPadding>, kind: "header" | "footer",
    running: RunningContent, styles: WordStyleSheet, numberingXml: string, images: Map<string, string>,
    inlineBoxes: WordCellTextBoxes
  ) {
    const elements: CanvasElement[] = [];
    const width = Math.max(24, size.width - margin.left - margin.right);
    const numbering = new WordNumbering(numberingXml, styles.theme);
    const spec = { ...size, margin: { ...margin, top: Math.abs(margin.top), bottom: Math.abs(margin.bottom) } };
    const fixed = new Set<CanvasElement>();
    let cursor = 0;
    let previous: PartialParagraphStyle | undefined;
    let bottom = 0;
    for (const [i, block] of blocks.entries()) {
      if (block.kind === "tbl") {
        cursor += previous?.spaceAfterPt ?? 0;
        previous = undefined;
        const table = this.parseNativeWordTable(block.xml, margin.left, width, styles, numbering, images, inlineBoxes);
        if (!table) continue;
        for (const part of wordTableFragments(table)) {
          elements.push(...this.tableElements(table, part, i, cursor, 0, pageNumber, spec, images, styles, fixed));
          cursor += part.extent;
          bottom = cursor;
        }
        continue;
      }
      const outer = paragraphContent(block.xml);
      const paragraph = outer.text;
      const style = this.resolveParagraphStyle(paragraph, styles);
      const label = numbering.next(style);
      const shapes = outer.picts && !outer.picts.includes("<v:group")
        ? outerVmlShapes(outer.picts).map(s => s.xml) : [];
      const inlineObject = (shape: string) => inlineVmlObject(shape, images);
      const inlineShapes = shapes.filter(inlineObject);
      const inline = outer.inline || inlineShapes.length > 0;
      const top = cursor + paragraphGap(previous, style);
      if (!inline) {
        const flow = this.parseFlowParagraph(paragraph, style, margin.left, width, top, 0, styles, pageNumber, i, label);
        if (flow.element) {
          elements.push(flow.element);
          bottom = flow.element.bounds.y + flow.element.bounds.height;
          cursor = bottom;
          previous = style;
        } else if (!block.xml.includes("<w:drawing") && !block.xml.includes("<w:pict")) {
          cursor = top + flow.emptyAdvancePt;
          previous = style;
          bottom = cursor;
        }
      }
      if (!block.xml.includes("<w:drawing") && !block.xml.includes("<w:pict")) continue;
      let row: CanvasElement[] = [];
      const { anchored, reflow, separatePictures, splitLines, groupedText } =
        inlineParagraphLayout(block.xml, style, inline, label, inlineShapes, shapes.length);
      const initialIndent = reflow ? wordIndent(style, label, width) : undefined;
      let indent = initialIndent;
      const tabTokens = reflow && /<w:p?tab/.test(block.xml) ? new Set<CanvasTextRun>() : undefined;
      const layout = {
        manual: splitLines, reflow, separatePictures, tabTokens, groupHeightLimit: groupedText ? size.height : undefined,
        pictureMark: pictureParagraphMark(paragraph, style, styles, label),
      };
      const fixedRows: InlineRow[] | undefined = splitLines && tabTokens && !label && !anchored &&
        !separatePictures && style.lineHeightRule === "exact" ? [] : undefined;
      let y = top;
      let line = 0;
      const placeRow = (emptyHeight = 0) => {
        const prefixRow = groupedText && picturePrefixRow(row, margin.left, width, style, size.height);
        const rows = prefixRow ? [prefixRow] : [...measureInlineRows(row, margin.left, width, style, {
          ...layout, id: separatePictures ? undefined : `${kind}_${i}_${line++}`, indent, emptyHeight,
        })];
        setPageSpacing(rows, 0, rows.length);
        for (const measured of rows) {
          fixedRows?.push(measured);
          for (const element of measured.elements) element.bounds.y += y;
          elements.push(...measured.elements);
          y += measured.height;
          cursor = y;
          bottom = y;
          previous = style;
        }
        indent = continuedIndent(indent);
        row = [];
      };
      for (const part of this.inlineParts(block.xml, style, styles, label, width, layout, indent?.firstLinePt)) {
        if (part.kind === "drawing") {
          const pictures = this.parseDrawingElements(part.xml, spec, cursor, images, 0, i, styles, part.inlinePictureStyle);
          if (inlineDrawing(part.xml)) row.push(...pictures);
          else for (const picture of pictures) {
            elements.push(picture);
            const v = drawingAxis(part.xml, "V");
            if (pageAxis(v) || v?.relativeTo === "topMargin" || v?.relativeTo === "bottomMargin") fixed.add(picture);
          }
        } else if (part.kind === "pict" && !part.xml.includes("<v:group")) {
          // Floating objects have their own coordinates. They neither
          // reserve space for the story nor move with its final offset.
          for (const { xml: shape } of outerVmlShapes(part.xml)) {
            if (!floatingVmlObject(shape) || (isInlineVmlShape(shape) && !inlineObject(shape))) continue;
            const box = this.parseVmlShape(shape, images, pageNumber, elements.length, styles, spec);
            if (!box || (box.type === "image" && !box.imageRef)) continue;
            if (isInlineVmlShape(shape)) {
              if (box.type === "image") {
                fitVmlPicture(box, width);
                box.inlinePictureStyle = part.inlinePictureStyle;
              }
              row.push(asInlineBox(box));
              continue;
            }
            elements.push(box);
            fixed.add(box);
          }
        } else if (inline && part.kind === "text") {
          row.push(part.element);
        } else if (part.kind === "break") {
          placeRow(part.height);
        }
      }
      placeRow();
      if (fixedRows && tabTokens?.size && style.lineHeightPt) {
        // Running content receives its final element ids only after every block is placed.
        linkFixedTabRows(fixedRows, wordTextBox(margin.left, width, initialIndent), style.lineHeightPt, `${kind}_${i}_0`);
      }
    }
    // Word anchors the bottom of the footer after its final paragraph gap.
    const height = bottom + (previous?.spaceAfterPt ?? 0);
    const offset = kind === "header" ? running.headerPt : size.height - running.footerPt - height;
    for (const [index, element] of elements.entries()) {
      element.id = kind + "_" + pageNumber + "_" + index;
      element.wordStory = { kind, index };
      if (!fixed.has(element)) element.bounds.y += offset;
    }
    const inset = kind === "header" ? running.headerPt : running.footerPt;
    return { elements, extent: height > 0 ? inset + height : 0 };
  }

  private parseFlowParagraph(
    pXml: string,
    style: PartialParagraphStyle,
    marginLeftPt: number,
    contentWidthPt: number,
    cursorY: number,
    zIndex: number,
    styleSheet: WordStyleSheet,
    pageNumber: number,
    blockIdx: number,
    listLabel?: WordListLabel, continuation = false
  ): {
    element: CanvasElement | null;
    lines: ReturnType<typeof wordTextLines>;
    emptyAdvancePt: number;
  } {
    const indent = wordIndent(style, listLabel, contentWidthPt, continuation);
    const box = wordTextBox(marginLeftPt, contentWidthPt, indent);
    const lineStyle = continuation && style.firstLineTwips ? { ...style, firstLineTwips: 0 } : style;
    const runs = this.extractRunsFromParagraphXml(pXml, lineStyle, styleSheet, box.followingWidth);
    if (!continuation) prependListLabel(runs, listLabel, indent.firstLinePt,
      () => wordRunStyle(paragraphMark(pXml).mark ?? "", lineStyle, styleSheet));

    const mark = endMarkRun(pXml, runs, style, styleSheet);
    if (runs.length === 0) {
      return {
        element: null,
        lines: [],
        emptyAdvancePt: mark && style.lineHeightRule === "auto" ? emptyWordLineHeight(mark)
          : wordLineHeight(mark ?? { ...style, text: "" }),
      };
    }

    const split = breakHangulWords(style, runs);
    const lines = wordTextLines(runs, box.followingWidth, box.firstWidth, split);
    const auto = style.lineHeightRule === "auto"
      ? measureWordAutoLines(runs, lines, style.lineHeightPct ?? 120, "flow", split)?.metrics : undefined;
    const estH = wordTextHeight(lines);

    return {
      lines,
      element: {
        id: `flow_p_${pageNumber}_${blockIdx}`,
        name: `Flow Paragraph ${blockIdx}`,
        type: "text",
        bounds: { x: box.x, y: cursorY, width: box.width, height: estH },
        paragraphIndent: measuredIndent(box.paragraphIndent, lines),
        breakHangulWords: split,
        zIndex,
        style: {},
        textRuns: runs,
        firstLineLeadingPt: auto?.firstLeadingPt ?? wordFirstLineLeading(runs, lines[0].end),
        autoLineSpacingPct: auto?.spacingPct,
        hwpxFitSingleLine: auto && lines[0].fitSingleLine,
        singleLine: style.lineHeightRule === "auto" && lines.length > 1 ? false : undefined,
        paragraphAlign: style.align || "left",
        verticalAlign: "top",
        textAutoResize: "HEIGHT",
      },
      emptyAdvancePt: 0,
    };
  }

  private parseDrawingElements(
    pXml: string,
    page: AnchorPage,
    cursorY: number,
    relsMap: Map<string, string>,
    zIndexBase: number,
    blockIdx: number,
    sheet: WordStyleSheet,
    inlinePictureStyle?: CanvasElement["inlinePictureStyle"]
  ): CanvasElement[] {
    const drawings = outerWordElements(pXml, /<\/?w:(drawing)(?:\s[^>]*?)?\/?>/g).map(d => d.xml);
    const elements: CanvasElement[] = [];
    const contentWidthPt = page.width - page.margin.left - page.margin.right;

    for (let dIdx = 0; dIdx < drawings.length; dIdx++) {
      const dXml = drawings[dIdx];
      const blipMatch = dXml.match(/<a:blip\b[\s\S]*?>/);
      const blipAttrs = parseXmlAttributes(blipMatch?.[0] ?? "");
      const rId = drawingImageRelation(blipAttrs);
      const resId = relsMap.get(rId);
      if (!resId && !dXml.includes("<wps:wsp")) continue;

      const extMatch = dXml.match(/<wp:extent\b[\s\S]*?>/);
      let widthPt = 180;
      let heightPt = 120;
      if (extMatch) {
        const extAttrs = parseXmlAttributes(extMatch[0]);
        const cx = parseInt(extAttrs["cx"] || "0", 10);
        const cy = parseInt(extAttrs["cy"] || "0", 10);
        const line = isWordLine(dXml);
        if (cx > 0 || (line && cx === 0)) widthPt = Math.round((cx / 12700) * 100) / 100;
        if (cy > 0 || (line && cy === 0)) heightPt = Math.round((cy / 12700) * 100) / 100;
      }

      const anchorTag = dXml.match(/<wp:anchor\b[^>]*>/)?.[0];
      if (!anchorTag && widthPt > contentWidthPt && contentWidthPt > 10) {
        const ratio = contentWidthPt / widthPt;
        widthPt = Math.round(contentWidthPt * 100) / 100;
        heightPt = Math.round(heightPt * ratio * 100) / 100;
      }

      const source = dXml.match(/<a:srcRect\b[^>]*>/)?.[0];
      const imageCrop = source ? wordImageCrop(parseXmlAttributes(source), "drawing", /<a:tile\b/.test(dXml)) : undefined;

      let xPt = page.margin.left;
      let yPt = cursorY;
      if (anchorTag) {
        const h = drawingAxis(dXml, "H");
        const v = drawingAxis(dXml, "V");
        if (h) xPt = anchorPosition(h, page.width, page.margin.left, page.margin.right, widthPt, xPt);
        if (v) yPt = anchorPosition(v, page.height, page.margin.top, page.margin.bottom, heightPt, yPt);
      }

      const bounds = { x: xPt, y: yPt, width: widthPt, height: heightPt };
      const anchor = parseXmlAttributes(anchorTag ?? "");
      const zIndex = /^(1|true|on)$/i.test(anchor.behindDoc ?? "") ? 1 :
        Number(anchor.relativeHeight) > 0 ? Number(anchor.relativeHeight) : zIndexBase + dIdx;
      const shape = wordDrawingShape(dXml, bounds, sheet.theme);
      if (shape) {
        const content = dXml.match(/<w:txbxContent\b[^>]*>([\s\S]*?)<\/w:txbxContent>/)?.[1] ?? "";
        const runs: CanvasTextRun[] = [];
        let paragraphAlign: CanvasElement["paragraphAlign"];
        let paragraphIndent: CanvasParagraphIndent | undefined;
        let vmlTextBox: CanvasElement["vmlTextBox"];
        const paragraphs = outerWordElements(content, /<\/?w:(p)(?:\s[^>]*?)?\/?>/g);
        const shapeStyles = this.shapeParagraphStyles(paragraphs.map(p => p.xml), sheet);
        const inner = Math.max(1, widthPt - (shape.innerPaddingPt?.left ?? 0) - (shape.innerPaddingPt?.right ?? 0));
        for (const [i, paragraph] of paragraphs.entries()) {
          const paragraphStyle = shapeStyles[i];
          if (!i) paragraphAlign = paragraphStyle.align;
          const indent = wordIndent(paragraphStyle, undefined, inner);
          if (paragraphs.length === 1) {
            paragraphIndent = nonzeroIndent(indent);
            // The Word writer emits this DrawingML text box as VML. Keep
            // its paragraph rule and wordWrap even on a tight single line.
            vmlTextBox = { wordWrap: paragraphStyle.wordWrap };
          }
          const pRuns = this.paragraphRunsWithPictures(paragraph.xml, paragraphStyle, sheet,
            wordTextBox(0, inner, indent).followingWidth, relsMap);
          finishShapeParagraph(paragraph.xml, pRuns, paragraphStyle, sheet, i === paragraphs.length - 1,
            paragraphs.length > 1 ? indent : undefined);
          runs.push(...pRuns);
        }
        const plain = shape.type === "card" && !shape.rotation && !shape.style.cornerRadius &&
          !shape.style.fillColor && !shape.style.strokeColor && shape.verticalAlign === "top" &&
          !shape.innerPaddingPt?.top && !shape.innerPaddingPt?.bottom;
        const firstLineLeadingPt = plain ? fixedShapeLeading(runs, inner, heightPt, paragraphIndent) : undefined;
        const info = parseXmlAttributes(dXml.match(/<wp:docPr\b[^>]*>/)?.[0] ?? "");
        elements.push({ ...shape, id: "drawing_shape_" + (info.id ?? blockIdx + "_" + dIdx),
          name: info.name, firstLineLeadingPt, vmlTextBox,
          bounds: shape.bounds ?? bounds, zIndex, textRuns: runs.length ? runs : undefined, paragraphAlign, paragraphIndent });
        continue;
      }
      if (!resId) continue;
      elements.push({
        id: `drawing_img_${blockIdx}_${dIdx}`,
        name: `Image ${resId}`,
        type: "image",
        bounds, zIndex,
        style: {},
        imageRef: resId,
        inlinePictureStyle,
        imageScaleMode: imageCrop ? "CROP" : /<a:stretch\b/.test(dXml) ? "STRETCH" : "FIT",
        imageCrop,
      });
    }

    return elements;
  }

  /** The paragraph layout survives row fit trials. Emit only the anchors
   * present on the selected fragment, including repeated headers. */
  private tableElements(
    table: NativeTable, part: WordTableFragment, block: number, y: number, z: number,
    pageNumber: number, page: AnchorPage,
    images: Map<string, string>, sheet: WordStyleSheet, fixed?: Set<CanvasElement>
  ) {
    const grid = wordTableElement(table, part, block, y, z);
    const behind: CanvasElement[] = [];
    const front: CanvasElement[] = [];
    for (const row of part.data.cells) for (const cell of row) {
      for (const layout of cell.paragraphLayouts ?? []) for (const box of table.boxes.get(layout) ?? []) {
        const index = behind.length + front.length;
        const id = grid.id + "_box_" + pageNumber + "_" + index;
        const element = box.xml.startsWith("<v:")
          ? this.parseVmlShape(box.xml, images, pageNumber, index, sheet, page, id)
          : this.parseDrawingElements(box.xml, page, 0, images, 0, block, sheet)[0];
        if (!element || (element.type === "image" && !element.imageRef)) continue;
        element.id = id;
        fixed?.add(element);
        (box.behind ? behind : front).push(element);
      }
    }
    const inline = table.inline?.place(part.data, grid.bounds) ?? [];
    for (const [i, element] of inline.entries()) {
      element.id = grid.id + "_box_" + pageNumber + "_" + (behind.length + front.length + i);
    }
    if (!front.length && !behind.length && !inline.length) return [grid];
    const byLayer = (a: CanvasElement, b: CanvasElement) => a.zIndex - b.zIndex;
    const elements = [...behind.sort(byLayer), grid, ...inline, ...front.sort(byLayer)];
    elements.forEach((element, i) => { element.zIndex = z + i; });
    return elements;
  }

  /** Native table cells and their VML representation use the same paragraph and baseline rules. */
  private parseCellParagraphs(
    tcParaXmls: string[], innerWidth: number, styleSheet: WordStyleSheet, images: Map<string, string>,
    native?: {
      depth: number;
      numbering: WordNumbering;
      boxes: CellBoxes;
      inline?: WordCellTextBoxes;
      tableTextStyle?: PartialParagraphStyle;
      repeatRun?: (run: CanvasTextRun, offset: number) => CanvasTextRun;
    },
    wrap?: string
  ) {
    const parts: MeasuredCellParagraph[] = [];
    let previous: PartialParagraphStyle | undefined;
    let kept: MeasuredCellParagraph | undefined;

    for (let pIdx = 0; pIdx < tcParaXmls.length; pIdx++) {
      const pXml = tcParaXmls[pIdx];
      if (/^<w:tbl\b/.test(pXml)) {
        // Keep the child grid indivisible while fitting its parent's rows.
        // Use the same numbering context, but measure the child in cell space.
        const child = this.parseNativeWordTable(pXml, 0, innerWidth, styleSheet,
          native?.numbering ?? new WordNumbering(""), images, new WordCellTextBoxes({}),
          undefined, (native?.depth ?? 0) + 1);
        const fragments = child && [...wordTableFragments(child)];
        if (fragments?.length !== 1) throw new Error("[CONTENT_LOSS] Nested table cannot be placed as one grid.");
        const [fragment] = fragments;
        if (child?.inline || fragment.data.cells.some(row =>
          row.some(c => c.paragraphLayouts?.some(layout => child?.boxes.has(layout))))) {
          throw new Error("[CONTENT_LOSS] Nested table contains a floating object or text box that cannot be placed.");
        }
        const runs: CanvasTextRun[] = [];
        for (const row of fragment.data.cells) for (const cell of row) {
          if (!cell.textRuns.length) continue;
          if (runs.length) runs.push({ text: "\n" });
          runs.push(...cell.textRuns);
        }
        const heightPt = fragment.extent;
        if (kept) kept.keepHeightPt = (kept.keepHeightPt ?? kept.heightPt) + heightPt;
        parts.push({ runs, heightPt, keepLines: true, layout: {
          nestedTable: fragment.data, align: "left", spaceBeforePt: 0, spaceAfterPt: 0, lineHeightPt: heightPt,
        } });
        previous = kept = undefined;
        continue;
      }
      const pStyle = this.resolveParagraphStyle(pXml, styleSheet, true, native?.tableTextStyle);
      // Word uses individual character advances in cells without w:kern.
      pStyle.kerningMinPt ??= 0;
      const { mark: markXml, markSize } = paragraphMark(pXml);
      const spaceBeforePt = paragraphGap(previous, pStyle);
      previous = pStyle;
      const spaceAfterPt = pIdx === tcParaXmls.length - 1 ? Math.max(0, pStyle.spaceAfterPt ?? 0) : 0;
      const label = native?.numbering.next(pStyle);
      const indent = wordIndent(pStyle, label, innerWidth);
      const box = wordTextBox(0, innerWidth, indent);
      const repeat = pXml.includes("f2wPageField=") ? native?.repeatRun : undefined;
      const stops = repeat && leftTabStops(pStyle);
      const tabTokens = stops && new Set<CanvasTextRun>();
      const boxes: CellBox[] | undefined = native && /<w:(pict|drawing)\b/.test(pXml) ? [] : undefined;
      const pRuns = this.paragraphRunsWithPictures(pXml, pStyle, styleSheet, box.followingWidth, images, tabTokens, boxes, native?.inline);
      prependListLabel(pRuns, label, indent.firstLinePt, () => wordRunStyle(markXml ?? "", pStyle, styleSheet));
      const mark = endMarkRun(pXml, pRuns, pStyle, styleSheet);
      // Inline text boxes reserve transparent pictures but have their own
      // baseline. Use the mark only for actual picture paragraphs.
      const auto = pStyle.lineHeightRule === "auto";
      const hint = captionContinuation(wrap, pIdx === 0, pIdx === tcParaXmls.length - 1);
      const pictureOnly = !label && pRuns.every(r => !/[^\r\n]/.test(r.text)) && !pXml.includes("<w:txbxContent");
      // A page of empty lines can still belong to a picture paragraph.
      // If the user has inserted text or removed the mark, use the new content.
      const blankEdge = hint?.start === "blank" || hint?.end === "blank";
      const useHint = blankEdge ? mark && pictureOnly && (auto || pStyle.lineHeightRule === "atLeast") : auto;
      const saved = useHint ? hint : undefined;
      const bare = pictureOnly && (saved ? blankEdge : pRuns.some(r => r.inlinePicture));
      const explicitFonts = /<w:(?:rFonts|rStyle)\b/.test(markXml ?? "");
      const markedEdge = saved?.start === "mark" || saved?.end === "mark";
      const pictureMark = (bare || markedEdge) && (auto || explicitFonts)
        ? { ...wordRunStyle(markXml ?? "", pStyle, styleSheet), text: "" } : undefined;
      // A trailing blank line inherits the paragraph defaults even when
      // the preceding break has a different typeface or size.
      const minimum = bare && pStyle.lineHeightRule === "atLeast" && pStyle.lineHeightPt;
      const captionMark = (auto || minimum) && !mark && /[\r\n]$/.test(pRuns.at(-1)?.text ?? "") &&
        pRuns.some(r => r.inlinePicture) && !pXml.includes("<w:txbxContent")
        ? { ...wordRunStyle(markXml ?? "", pStyle, styleSheet), text: "", paragraphMark: true } : undefined;
      const measuredStyle = !pRuns.length && mark ? { ...pStyle, ...mark } : pStyle;
      const measure = (
        runs: CanvasTextRun[], first: boolean, last: boolean, target: "flow" | "cell" = "cell",
        continuation?: CaptionContinuation, captionText?: CanvasTextRun
      ) => {
        let measuredRuns = runs;
        if (!pRuns.length && mark && (auto || minimum)) measuredRuns = [mark];
        else if (last && captionMark && !runs.at(-1)?.paragraphMark) measuredRuns = [...runs, captionMark];
        const fragmentIndent = first ? indent : continuedIndent(indent)!;
        // When a small picture ends up alone, its line still uses the
        // caption's text face. Store that face on the editable Word mark.
        let lineMark: CanvasTextRun | undefined = pictureMark;
        const blank = continuation?.start === "blank" || continuation?.end === "blank";
        // The consumed break sizes the last empty line. Preserve the
        // original picture metrics on the first break after a picture,
        // leaving the picture's own editable run untouched.
        if (blank && bare && auto) {
          const picture = runs.findIndex(r => r.inlinePicture);
          if (picture >= 0) {
            if (native && pictureMark) markCaptionBreak(runs, pictureMark, picture);
            else lineMark = runs.find((r, i) => i > picture && !r.inlinePicture && r.text) ?? pictureMark;
          }
        }
        if (captionText) {
          lineMark = { ...captionText, fontFamily: captionFace(captionText), text: "" };
          if (runs.every(r => r.inlinePicture)) continuation = undefined;
        }
        let pictureFonts: WordFonts | undefined;
        if (lineMark && (lineMark !== pictureMark || explicitFonts ||
            pStyle.fontFamily || pStyle.eastAsiaFontFamily || pStyle.highAnsiFontFamily)) {
          const { fontFamily, eastAsiaFontFamily, highAnsiFontFamily } = lineMark;
          pictureFonts = { fontFamily, eastAsiaFontFamily, highAnsiFontFamily };
        }
        // A paragraph minimum fixes the baseline of bare pictures without
        // using the editing font. Keep the original Word rule in the layout.
        const layout = measurePictureParagraph(measuredRuns, measuredStyle, innerWidth, fragmentIndent, target,
          auto ? lineMark : minimum ? { ...pStyle, text: "" } : undefined, blank ? undefined : continuation,
          last && pIdx + 1 < tcParaXmls.length);
        if (layout.autoLines?.metrics && ((last && captionMark) || blank)) runs = measuredRuns;
        const before = first ? spaceBeforePt : 0;
        const after = last ? spaceAfterPt : 0;
        const part: MeasuredCellParagraph = {
          runs, heightPt: before + layout.height + after, keepLines: pStyle.keepLines, keepNext: pStyle.keepNext,
          firstLineLeadingPt: layout.firstLineLeadingPt,
          layout: {
            paragraphIndent: layout.paragraphIndent,
            // Only a single-line VML label can carry a synthetic wordWrap=0.
            breakHangulWords: native || tcParaXmls.length > 1 || layout.multiline ? layout.breakHangulWords : undefined,
            singleLineOffsetPt: layout.singleLineOffsetPt,
            autoLines: layout.autoLines,
            captionContinuation: auto || blank ? continuation : undefined,
            wrappedLines: layout.wrappedLines,
            align: pStyle.align ?? "left", spaceBeforePt: before, spaceAfterPt: after,
            lineHeightPt: pStyle.lineHeightPt, lineHeightRule: pStyle.lineHeightRule,
            lineHeightPct: pStyle.lineHeightPct, pictureFonts,
            fontSizePt: pictureFonts ? lineMark?.fontSizePt : markSize > 0 ? markSize : pStyle.fontSizePt,
          },
        };
        if (native && boxes?.length && first && last) native.boxes.set(part.layout, boxes);
        native?.inline?.measure(part, layout.lines, innerWidth, fragmentIndent);
        return { part, lines: layout.lines };
      };
      const { part, lines } = measure(pRuns, true, true, saved ? "flow" : "cell", saved);
      if (repeat) {
        // The displayed PAGE can move past a stop or make it reachable again.
        // Keep the original tokens, including tabs that fell back to spaces.
        const tabs = new Set(pRuns.flatMap((r, i) => tabTokens?.has(r) ? [i] : []));
        part.repeat = offset => {
          const runs = pRuns.map(run => repeat(run, offset));
          if (tabs.size && stops) {
            for (const i of tabs) runs[i] = { ...runs[i], text: "    ", tabStopPt: undefined, listTabWidthPt: undefined };
            measureLeftTabs(runs, tabs, stops, box.followingWidth, breakHangulWords(pStyle, runs));
          }
          return measure(runs, true, true).part;
        };
      }
      if (native && lines.length > 1) {
        // Match the offsets used by measurePictureParagraph without replacing
        // the original picture run's formatting. Each trial can revisit a cut.
        const tokens = pRuns.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" + r.text } : r);
        // A terminal blank can be the only line on the next page.
        // Supply its actual mark so the slicer never borrows the last break.
        if (bare && captionMark) tokens.push(captionMark);
        // Anchor offsets use the same picture tokens as the line splitter.
        // A list marker was prepended after the run indices were recorded.
        const offsets = boxes?.map(box => tokens.slice(0, box.run + (label?.text ? 1 : 0))
          .reduce((n, run) => n + run.text.length, 0));
        // A cut can leave the picture on another page. Its text-only lines
        // still need the same font metrics as in the unsplit paragraph.
        const caption = auto && !bare && pRuns.some(r => r.inlinePicture);
        const mixed = caption && !!part.layout.autoLines?.metrics;
        const unmeasured = caption && !mixed && !boxes?.length;
        const wraps = unmeasured && lines.some((line, i) => line.start === lines[i - 1]?.end);
        part.takeLines = cellLineFragments(lines.length, pStyle.widowControl ?? true, (first, end) => {
          const { textRuns } = wordTextRange(wordRunSlicer(tokens), lines, first, end);
          for (const run of textRuns) if (run.inlinePicture) run.text = run.text.slice(1);
          let continuation: CaptionContinuation | undefined;
          let captionText: CanvasTextRun | undefined;
          const cutBlank = end < lines.length && lines[end - 1].start === lines[end - 1].end;
          if (bare && (auto || minimum) && ((auto && cutBlank) || !textRuns.some(r => r.inlinePicture))) {
            continuation = end < lines.length ? { end: "blank" } : { start: "blank" };
          } else if (unmeasured && (wraps || !textRuns.some(r => r.inlinePicture) ||
              !textRuns.some(r => /[^\r\n]/.test(r.text)))) {
            // Keep the original line boxes if the complete caption could
            // not be measured. A single-script slice may look measurable.
            continuation = first ? { start: "unmeasured" } : { end: "unmeasured" };
          } else if (mixed) {
            const headMark = first + 1 === end || lines[first].end !== lines[first + 1].start
              ? lines[first].captionText : undefined;
            const tailMark = first + 1 === end || lines[end - 2].end !== lines[end - 1].start
              ? lines[end - 1].captionText : undefined;
            if (headMark && tailMark && end > first + 1) markCaptionBreak(textRuns, headMark);
            captionText = tailMark ?? headMark;
            const start = headMark ? "mark" : lines[first].captionPitch;
            const tail = tailMark ? "mark" : lines[end]?.captionPitch;
            if (start || tail) continuation = { start, end: tail };
            else if (!textRuns.some(r => r.inlinePicture)) {
              continuation = first ? { start: "flow" } : { end: "flow" };
            }
          }
          const fragment = measure(textRuns, first === 0, end === lines.length,
            mixed ? "flow" : "cell", continuation, captionText).part;
          if (boxes?.length && offsets) {
            const anchored = boxes.filter((_, i) => offsets[i] >= lines[first].start &&
              offsets[i] < (lines[end]?.start ?? Infinity));
            if (anchored.length) native.boxes.set(fragment.layout, anchored);
          }
          return fragment;
        });
      }
      // Attach the measured total to the first paragraph only. The final
      // paragraph contributes its height even though it releases the chain.
      if (kept) kept.keepHeightPt = (kept.keepHeightPt ?? kept.heightPt) + part.heightPt;
      kept = pStyle.keepNext ? kept ?? part : undefined;
      parts.push(part);
    }
    return { content: wordCellContent(parts), height: parts.reduce((sum, p) => sum + p.heightPt, 0), parts };
  }

  private parseNativeWordTable(
    tblXml: string,
    marginLeftPt: number,
    maxWidthPt: number,
    styleSheet: WordStyleSheet,
    numbering: WordNumbering,
    images: Map<string, string>,
    inlineBoxes: WordCellTextBoxes,
    repeatRun?: (run: CanvasTextRun, offset: number) => CanvasTextRun,
    depth = 0
  ): NativeTable | null {
    if (depth > 12) throw new Error("[CONTENT_LOSS] Word table nesting exceeds the supported depth.");
    const grid = wordTableGrid(tblXml);
    if (!grid) return null;
    const { tblPrXml, rows, colCount, rawColWidthsPt } = grid;
    const rtl = isWordToggleEnabled(tblPrXml, "w:bidiVisual") ?? false;
    const tableMargins = wordCellMargins(tblPrXml, "tblCellMar", rtl);

    const borders = wordBorderGrid(readWordBorders(tblPrXml, "tblBorders", styleSheet.theme), rows.length, colCount, rtl);
    const { cellStyleAt, fixed } = styleSheet.tables.forTable(tblPrXml, rows.length, colCount);
    // Reject an unrepresentable grid before allocating rectangular occupancy arrays in the renderers.
    if (colCount * rows.length > 1_000_000) throw new Error("Word table grid exceeds the supported size.");
    const knownWidths = rawColWidthsPt.filter(w => Number.isFinite(w) && w > 0);
    const typicalWidth = knownWidths.length ? knownWidths.reduce((a, b) => a + b, 0) / knownWidths.length : maxWidthPt / colCount;
    // A child table's tcW cannot turn its parent's auto grid into a fixed grid.
    const wordAutoWidth = !fixed && !/<w:tblW\b/.test(tblPrXml) &&
      !rows.some(row => row.cells.some(cell => /<w:tcW\b/.test(cell.tcPr)));
    const widths = (fixed ? fixedGridWidths(grid, maxWidthPt) : undefined) ??
      Array.from({ length: colCount }, (_, c) => rawColWidthsPt[c] > 0 ? rawColWidthsPt[c] : typicalWidth);
    const totalRawW = widths.reduce((a, b) => a + b, 0);
    const colWidthsPt = gridTrackSizes(widths, totalRawW > maxWidthPt ? maxWidthPt / totalRawW : 1);

    const activeVMerge: Array<CanvasTableCell | null> = Array(colCount).fill(null);
    const mergeBorders = new Map<CanvasTableCell, CanvasCellBorders[]>();
    const splitParagraphs = new Map<CanvasTableCell, MeasuredCellParagraph[]>();
    const boxes: CellBoxes = new WeakMap();
    const inline = (tblXml.includes("<wp:inline") && tblXml.includes("<wps:txbx")) ||
      tblXml.includes("<v:textbox") ? inlineBoxes : undefined;
    const cells: CanvasTableCell[][] = [];
    const rowHeightsPt: number[] = [];
    const firstBodyRow = rows.findIndex(row => !isWordToggleEnabled(row.trPr, "w:tblHeader"));
    const headerRowCount = firstBodyRow < 0 ? rows.length : firstBodyRow;
    const headerMinima: number[] = [];
    const dynamicCells = new Map<CanvasTableCell, MeasuredCellParagraph[]>();
    const rowMarginsPt: WordTableSource["rowMarginsPt"] = [];
    const rowRules: NonNullable<WordTableSource["rowRules"]> = [];
    const fixedRows = new Set<number>();
    const splittableRows = new Set<number>();

    for (const [r, row] of rows.entries()) {
      const trPrXml = row.trPr;
      const rowMargins = wordCellMargins(trPrXml, "tblCellMar", rtl);
      const trHeight = parseXmlAttributes(trPrXml.match(/<w:trHeight\b[^>]*>/)?.[0] ?? "");
      const requested = Number(trHeight["w:val"]) / 20;
      const explicitRowHPt = trHeight["w:hRule"] !== "auto" && Number.isFinite(requested) && requested > 0
        ? requested : 0;
      if (r < headerRowCount) headerMinima.push(explicitRowHPt);
      if (explicitRowHPt && trHeight["w:hRule"] === "exact") fixedRows.add(r);
      const cantSplit = isWordToggleEnabled(trPrXml, "w:cantSplit");
      if (!fixedRows.has(r) && !cantSplit) splittableRows.add(r);
      rowRules.push({ heightPt: explicitRowHPt || undefined, exact: fixedRows.has(r), cantSplit });

      const rowCells: CanvasTableCell[] = [];
      let colCursor = row.before;
      activeVMerge.fill(null, 0, colCursor);
      let rowHeight = explicitRowHPt;
      const vertical = { top: 0, bottom: 0 };

      for (const { xml: tcXml, tcPr: tcPrXml, span: colSpan, continuations } of logicalWordCells(row.cells)) {
        const inherited = cellStyleAt(r, colCursor, colSpan);
        const edges = borders.forCell(r, colCursor, colSpan, inherited, readWordBorders(tcPrXml, "tcBorders", styleSheet.theme));
        if (continuations) {
          const last = readWordBorders(continuations.at(-1)!.tcPr, "tcBorders", styleSheet.theme);
          edges.right = borders.forCell(r, colCursor, colSpan, inherited, last).right;
        }
        const vMergeMatch = tcPrXml.match(/<w:vMerge\b([^>]*)\/?>/);
        const vMergeVal = vMergeMatch ? parseXmlAttributes(`<w:vMerge ${vMergeMatch[1]}>`)["w:val"] : undefined;
        const isVMergeContinue = Boolean(vMergeMatch && vMergeVal !== "restart");

        // Word shares the largest top and bottom margins independently across
        // a row, including the otherwise empty cells of a vertical merge.
        const insets = { left: 5.4, right: 5.4, top: 0, bottom: 0 };
        for (const rule of inherited.marginRules ?? []) Object.assign(insets, rtl ? rule.rtl : rule.ltr);
        Object.assign(insets, tableMargins, rowMargins);
        const local = wordCellMargins(tcPrXml, "tcMar", rtl);
        if (continuations) {
          // Inner left/right margins disappear at the join. Each physical
          // cell can still contribute to the row's vertical margins.
          for (const cell of continuations) {
            const margin = wordCellMargins(cell.tcPr, "tcMar", rtl);
            vertical.top = Math.max(vertical.top, margin.top ?? insets.top);
            vertical.bottom = Math.max(vertical.bottom, margin.bottom ?? insets.bottom);
            local.right = margin.right ?? insets.right;
          }
        }
        Object.assign(insets, local);
        vertical.top = Math.max(vertical.top, insets.top);
        vertical.bottom = Math.max(vertical.bottom, insets.bottom);

        if (isVMergeContinue && activeVMerge[colCursor]?.col === colCursor &&
          (activeVMerge[colCursor]?.colSpan ?? 1) === colSpan) {
          const anchor = activeVMerge[colCursor]!;
          const parts = mergeBorders.get(anchor) ?? [{ ...anchor.borders! }];
          parts.push(edges);
          mergeBorders.set(anchor, parts);
          anchor.rowSpan = (anchor.rowSpan || 1) + 1;
          anchor.borders!.bottom = edges.bottom;
          colCursor += colSpan;
          continue;
        }

        let spannedW = 0;
        for (let dc = 0; dc < colSpan && colCursor + dc < colCount; dc++) {
          spannedW += colWidthsPt[colCursor + dc];
        }

        const { backgroundColor, tableBorders, cellBorders, marginRules, verticalAlign: styledAlign, ...tableTextStyle } =
          { ...inherited, ...wordCellFill(tcPrXml, styleSheet.theme) };

        const verticalAlign = wordCellAlign(tcPrXml) ?? styledAlign ?? "top";
        const tcParaXmls = outerWordElements(tcXml, /<\/?w:(p|tbl)(?:\s[^>]*?)?\/?>/g).map(p => p.xml);
        const innerWidth = Math.max(1, spannedW - insets.left - insets.right);
        const { content, height, parts } = this.parseCellParagraphs(tcParaXmls, innerWidth, styleSheet, images, {
          depth, numbering, boxes, inline, tableTextStyle, repeatRun: r < headerRowCount ? repeatRun : undefined,
        });
        const neededCellH = Math.max(1, height);
        if (!fixedRows.has(r) && !vMergeMatch) rowHeight = Math.max(rowHeight, neededCellH);

        const cellObj: CanvasTableCell = {
          row: r,
          col: colCursor,
          colSpan: colSpan > 1 ? colSpan : undefined,
          rowSpan: undefined,
          widthPt: Math.round(spannedW * 100) / 100,
          heightPt: neededCellH,
          innerPaddingPt: insets,
          ...content,
          backgroundColor: backgroundColor ?? undefined,
          borders: edges,
          verticalAlign,
        };

        if (vMergeVal === "restart" || splittableRows.has(r)) {
          splitParagraphs.set(cellObj, parts);
        }
        if (parts.some(part => part.repeat)) dynamicCells.set(cellObj, parts);
        rowCells.push(cellObj);
        for (let dc = 0; dc < colSpan && colCursor + dc < colCount; dc++) {
          activeVMerge[colCursor + dc] = vMergeVal === "restart" ? cellObj : null;
        }
        colCursor += colSpan;
      }

      activeVMerge.fill(null, colCursor);
      // Exact heights include the top margin. Minimum heights refer to the content area.
      rowMarginsPt.push(vertical);
      const body = rowHeight || (styleSheet.defaults.fontSizePt ?? 10) * 1.2;
      rowHeightsPt.push(body + (fixedRows.has(r) ? 0 : vertical.top) + vertical.bottom);
      cells.push(rowCells);
    }

    // An exact Word row already includes its top rule. Recover the content height
    // before replacing that rule with the one at a page boundary.
    if (fixedRows.size) {
      const top = borders.topWidths(cells);
      for (const r of fixedRows) rowHeightsPt[r] = Math.max(1, rowHeightsPt[r] - top[r]);
    }
    const tableTotalW = Math.round(colWidthsPt.reduce((a, b) => a + b, 0) * 100) / 100;
    const tblAlign = resolveWordAlign(tblPrXml) || "left";
    let tableX = marginLeftPt;
    if (tblAlign === "center" && tableTotalW < maxWidthPt) {
      tableX = marginLeftPt + (maxWidthPt - tableTotalW) / 2;
    } else if (tblAlign === "right" && tableTotalW < maxWidthPt) {
      tableX = marginLeftPt + (maxWidthPt - tableTotalW);
    }

    return {
      x: tableX, width: tableTotalW, boxes, inline, wordAutoWidth, rowRules,
      headerRowCount,
      repeatHeader: !dynamicCells.size ? undefined : (count, offset) => {
        const heights = rowHeightsPt.slice(0, count);
        const rows = cells.slice(0, count).map((row, r) => {
          const updated = row.map(cell => {
            const original = dynamicCells.get(cell);
            if (!original) return cell;
            const parts = original.map(part => part.repeat?.(offset) ?? part);
            const heightPt = Math.max(1, parts.reduce((sum, p) => sum + p.heightPt, 0));
            return { ...cell, ...wordCellContent(parts), heightPt };
          });
          if (!fixedRows.has(r) && row.some(cell => dynamicCells.has(cell))) {
            const height = updated.reduce((h, cell) => cell.rowSpan ? h : Math.max(h, cell.heightPt), headerMinima[r]);
            const { top, bottom } = rowMarginsPt[r];
            heights[r] = (height || (styleSheet.defaults.fontSizePt ?? 10) * 1.2) + top + bottom;
          }
          return updated;
        });
        return { cells: rows, rowHeightsPt: heights };
      },
      colWidthsPt, rowHeightsPt, rowMarginsPt, cells, fixedRows, splittableRows, borders, mergeBorders, splitParagraphs,
    };
  }

  private reconstructVmlTables(elements: VmlElement[]): CanvasElement[] {
    const groups = new Map<string, Array<{ idx: number; elem: VmlElement }>>();
    const rules = new Map<string, { idx: number; bounds: CanvasBounds; border: CanvasBorder }>();

    elements.forEach((el, idx) => {
      if (el.gridBorder) {
        rules.set(el.id, { idx, bounds: el.bounds, border: el.gridBorder });
        return;
      }
      const m = el.id.match(cellIdPattern);
      if (!m) return;
      const tableId = m[1];
      if (!groups.has(tableId)) groups.set(tableId, []);
      groups.get(tableId)!.push({ idx, elem: el });
    });

    const consumedIndices = new Set<number>();
    const tableElements: CanvasElement[] = [];

    for (const [tableId, members] of groups.entries()) {
      const clusterEdges = (vals: number[]): number[] => {
        const sorted = [...vals].sort((a, b) => a - b);
        const edges: number[] = [];
        for (const v of sorted) {
          if (edges.length === 0 || Math.abs(v - edges[edges.length - 1]) > 0.75) {
            edges.push(Math.round(v * 100) / 100);
          }
        }
        return edges;
      };

      const colLeftEdges = clusterEdges(members.map((m) => m.elem.bounds.x));
      const rowTopEdges = clusterEdges(members.map((m) => m.elem.bounds.y));
      if (colLeftEdges.length === 0 || rowTopEdges.length === 0) continue;

      // Word exports include exact dimensions even for thin spacer cells.
      // Keep the historical fallback for generic and unlabeled VML.
      const minTrack = members.some(({ elem }) => elem.cellOutline) ? 1 : 10;
      const lastColX = colLeftEdges[colLeftEdges.length - 1];
      const maxRight = Math.max(
        ...members
          .filter((m) => Math.abs(m.elem.bounds.x - lastColX) <= 1.0)
          .map((m) => m.elem.bounds.x + m.elem.bounds.width),
        lastColX + minTrack
      );
      const lastRowY = rowTopEdges[rowTopEdges.length - 1];
      const maxBottom = Math.max(
        ...members
          .filter((m) => Math.abs(m.elem.bounds.y - lastRowY) <= 1.0)
          .map((m) => m.elem.bounds.y + m.elem.bounds.height),
        lastRowY + minTrack
      );

      // Legacy exports and Figma tables can have no explicit header count.
      // Keep that distinction from zero and ignore ambiguous or out-of-range markers.
      const marked = members.filter(({ elem }) => elem.tableHeaderRows !== undefined);
      const marker = marked.length === 1 ? marked[0].elem : undefined;
      const count = marker?.tableHeaderRows;
      let colEdges = [...colLeftEdges, Math.round(maxRight * 100) / 100];
      let rowEdges = [...rowTopEdges, Math.round(maxBottom * 100) / 100];
      let firstCol = 0;
      if (marker?.tableGrid && marker.id.startsWith(tableId + "_c_0_")) {
        const cells = members.map(({ elem }) => {
          const address = elem.id.match(cellIdPattern)!;
          return { row: Number(address[2]), col: Number(address[3]), bounds: elem.bounds };
        });
        const col = Number(marker.id.match(cellIdPattern)![3]);
        const grid = restoreTableGrid(marker.tableGrid, cells, rowEdges, colEdges, col);
        if (grid) {
          firstCol = col;
          colEdges = grid.cols;
          rowEdges = grid.rows;
        }
      }

      // A solitary non-origin rectangle is a table only with a validated
      // omitted-column hint and a matching exported cell name.
      if (members.length === 1) {
        const only = members[0].elem;
        if (only.id !== tableId + "_c_0_" + firstCol || !only.name?.endsWith("_Cell_0_" + firstCol)) continue;
      }

      const colCount = colEdges.length - 1;
      const rowCount = rowEdges.length - 1;
      const colWidthsPt = Array.from({ length: colCount }, (_, c) =>
        Math.max(1, Math.round((colEdges[c + 1] - colEdges[c]) * 100) / 100)
      );
      const rowHeightsPt = Array.from({ length: rowCount }, (_, r) =>
        Math.max(1, Math.round((rowEdges[r + 1] - rowEdges[r]) * 100) / 100)
      );

      const nearestEdgeIndex = (val: number, edges: number[]): number => {
        let best = 0;
        let bestDist = Infinity;
        for (let i = 0; i < edges.length - 1; i++) {
          const d = Math.abs(edges[i] - val);
          if (d < bestDist) {
            bestDist = d;
            best = i;
          }
        }
        return best;
      };

      const rowsBucket: CanvasTableCell[][] = Array.from({ length: rowCount }, () => []);
      const occupied: boolean[][] = Array.from({ length: rowCount }, () => Array(colCount).fill(false));
      let minZ = Infinity;
      let fallbackName = `Table ${tableId}`;

      for (const { idx, elem } of members) {
        consumedIndices.add(idx);
        minZ = Math.min(minZ, elem.zIndex);
        if (elem.name) {
          const nMatch = elem.name.match(/^(.*?)_Cell_\d+_\d+$/);
          if (nMatch?.[1]) fallbackName = nMatch[1];
        }

        const cStart = nearestEdgeIndex(elem.bounds.x, colEdges);
        const rStart = nearestEdgeIndex(elem.bounds.y, rowEdges);
        if (occupied[rStart][cStart]) continue;

        let colSpan = 1;
        const elemRight = elem.bounds.x + elem.bounds.width;
        while (
          cStart + colSpan < colCount &&
          elemRight > colEdges[cStart + colSpan] + colWidthsPt[cStart + colSpan] * 0.45
        ) {
          colSpan++;
        }

        let rowSpan = 1;
        const elemBottom = elem.bounds.y + elem.bounds.height;
        while (
          rStart + rowSpan < rowCount &&
          elemBottom > rowEdges[rStart + rowSpan] + rowHeightsPt[rStart + rowSpan] * 0.45
        ) {
          rowSpan++;
        }
        for (let dr = 0; dr < rowSpan && rStart + dr < rowCount; dr++) {
          for (let dc = 0; dc < colSpan && cStart + dc < colCount; dc++) {
            occupied[rStart + dr][cStart + dc] = true;
          }
        }

        const cell: CanvasTableCell = {
          row: rStart,
          col: cStart,
          colSpan: colSpan > 1 ? colSpan : undefined,
          rowSpan: rowSpan > 1 ? rowSpan : undefined,
          widthPt: Math.round(elem.bounds.width * 100) / 100,
          heightPt: Math.round(elem.bounds.height * 100) / 100,
          innerPaddingPt: elem.innerPaddingPt,
          backgroundColor: elem.style.fillColor,
          borderColor: elem.style.strokeColor,
          borderWidth: elem.style.strokeWidth !== undefined ? elem.style.strokeWidth : 0,
          ...(elem.cellContent ?? flatCellContent(elem)),
          verticalAlign: elem.verticalAlign || (rStart === 0 ? "center" : "top"),
        };
        if (rules.size && !cell.borderWidth) {
          const edges = tableEdges(tableId, cell, elem.bounds);
          const readSide = (side: keyof typeof edges): CanvasBorder => {
            const segment = edges[side];
            const rule = rules.get(segment.id);
            // A line moved away in Word remains a drawing. Word rounds saved
            // endpoints to twips, so allow one twip of error at each end.
            if (rule && (["x", "y", "width", "height"] as const)
              .every(key => Math.abs(rule.bounds[key] - segment[key]) <= 0.1)) {
              consumedIndices.add(rule.idx);
              return { ...rule.border };
            }
            return { color: "#000000", widthPt: 0, style: "NONE" };
          };
          const borders = { top: readSide("top"), left: readSide("left"), bottom: readSide("bottom"), right: readSide("right") };
          const visible = Object.values(borders).find(b => b.widthPt > 0);
          if (visible) {
            cell.borders = borders;
            cell.borderWidth = visible.widthPt;
            cell.borderColor = visible.color;
          }
        }
        // Explicit NONE on all sides prevents a default outer table rule.
        // Individual grid segments, when present, take precedence.
        const edge = elem.cellOutline;
        if (!cell.borders && edge) {
          cell.borders = { top: { ...edge }, left: { ...edge }, bottom: { ...edge }, right: { ...edge } };
        }
        rowsBucket[rStart].push(cell);
      }

      for (const row of rowsBucket) {
        row.sort((a, b) => a.col - b.col);
      }

      tableElements.push({
        id: tableId,
        wordStory: marker?.wordStory,
        name: fallbackName,
        type: "table",
        bounds: {
          x: colEdges[0],
          y: rowEdges[0],
          width: Math.round((colEdges[colEdges.length - 1] - colEdges[0]) * 100) / 100,
          height: Math.round((rowEdges[rowEdges.length - 1] - rowEdges[0]) * 100) / 100,
        },
        zIndex: minZ === Infinity ? 1 : minZ,
        style: {},
        tableData: {
          rowCount,
          colCount,
          ...(count !== undefined && count <= rowCount && { headerRowCount: count }),
          colWidthsPt,
          rowHeightsPt,
          cells: rowsBucket,
        },
      });
    }

    const result = elements.filter((_, idx) => !consumedIndices.has(idx));
    result.push(...tableElements);
    return result;
  }
}
