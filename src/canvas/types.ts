/**
 * Canvas IR (Intermediate Representation) v1
 * 
 * Represents a document as a set of pages, each containing elements with
 * exact 2D coordinates (x, y, width, height, z-index), styling, typography,
 * and media resources.
 */

// ============================================================================
// 1. Coordinate & Unit Conversions
// ============================================================================

/**
 * Standard unit conversions:
 * Internal unit is PostScript point (pt, 1/72 inch).
 * 
 * - 1 pt = 20 twips (dxa)
 * - 1 pt = 12,700 EMUs (English Metric Units)
 * - 1 pt = 100 HWPUs (Hancom Word Processor Units)
 * - 1 pt = 25.4 / 72 mm ≈ 0.352778 mm
 * - 1 mm = 72 / 25.4 pt ≈ 2.834646 pt
 * - 1 CSS px (96 DPI) = 72 / 96 pt = 0.75 pt
 */

export function ptToTwip(pt: number): number {
  return Math.round(pt * 20);
}

export function twipToPt(twip: number): number {
  return twip / 20;
}

export function ptToEmu(pt: number): number {
  return Math.round(pt * 12700);
}

export function emuToPt(emu: number): number {
  return emu / 12700;
}

export function ptToHwpu(pt: number): number {
  return Math.round(pt * 100);
}

export function hwpuToPt(hwpu: number): number {
  return hwpu / 100;
}

export function ptToMm(pt: number): number {
  return (pt * 25.4) / 72;
}

export function mmToPt(mm: number): number {
  return (mm * 72) / 25.4;
}

export function figmaPxToPt(px: number, dpi: number = 96): number {
  return (px * 72) / dpi;
}

// ============================================================================
// 2. Scale Policy
// ============================================================================

export type ScalePolicy = "css-96dpi" | "fit-a4" | "1:1";

export interface ResolvedScale {
  scaleX: number;
  scaleY: number;
  targetWidthPt: number;
  targetHeightPt: number;
  policy: ScalePolicy;
}

/**
 * Resolves scaling from Figma frame dimensions to output canvas dimensions.
 * Standard A4 portrait in pt: 595.28 x 841.89 pt (210 x 297 mm).
 */
export function resolveScale(
  frameWidthPx: number,
  frameHeightPx: number,
  policy: ScalePolicy = "fit-a4"
): ResolvedScale {
  const A4_WIDTH_PT = 595.28;
  const A4_HEIGHT_PT = 841.89;

  if (policy === "1:1") {
    return {
      scaleX: 1.0,
      scaleY: 1.0,
      targetWidthPt: frameWidthPx,
      targetHeightPt: frameHeightPx,
      policy,
    };
  }

  if (policy === "css-96dpi") {
    const scale = 0.75; // 72 / 96
    return {
      scaleX: scale,
      scaleY: scale,
      targetWidthPt: frameWidthPx * scale,
      targetHeightPt: frameHeightPx * scale,
      policy,
    };
  }

  // policy === 'fit-a4'
  // If frame aspect ratio is close to A4 (0.68 ~ 0.73), scale to fit exact A4 width/height
  const ratio = frameWidthPx / frameHeightPx;
  const isDocScale = frameWidthPx <= 1250 && frameHeightPx <= 1250;
  const isA4Portrait = isDocScale && ratio >= 0.68 && ratio <= 0.73;
  const isA4Landscape = isDocScale && ratio >= 1.37 && ratio <= 1.47;

  if (isA4Portrait) {
    const scaleX = A4_WIDTH_PT / frameWidthPx;
    const scaleY = A4_HEIGHT_PT / frameHeightPx;
    return {
      scaleX,
      scaleY,
      targetWidthPt: A4_WIDTH_PT,
      targetHeightPt: A4_HEIGHT_PT,
      policy,
    };
  }

  if (isA4Landscape) {
    const scaleX = A4_HEIGHT_PT / frameWidthPx;
    const scaleY = A4_WIDTH_PT / frameHeightPx;
    return {
      scaleX,
      scaleY,
      targetWidthPt: A4_HEIGHT_PT,
      targetHeightPt: A4_WIDTH_PT,
      policy,
    };
  }

  // Fallback to standard 96 DPI CSS conversion (scale = 72 / 96 = 0.75)
  const baseScale = 0.75;
  const initialWidthPt = frameWidthPx * baseScale;
  const initialHeightPt = frameHeightPx * baseScale;

  // Microsoft Word physical hardware limit defense: max 22 inches (1,584 pt).
  // If either dimension exceeds 1,584 pt, apply uniform scale-down preserving exact aspect ratio
  // so that all internal objects, fonts, and bounding coordinates remain fully inside the printable page!
  const maxDimPt = Math.max(initialWidthPt, initialHeightPt);
  const uniformScaleFactor = maxDimPt > 1584 ? 1584 / maxDimPt : 1.0;

  const finalScale = baseScale * uniformScaleFactor;
  return {
    scaleX: finalScale,
    scaleY: finalScale,
    targetWidthPt: Number((initialWidthPt * uniformScaleFactor).toFixed(2)),
    targetHeightPt: Number((initialHeightPt * uniformScaleFactor).toFixed(2)),
    policy,
  };
}

// ============================================================================
// 3. Canvas IR Data Model
// ============================================================================

export interface CanvasBounds {
  x: number; // pt, relative to page top-left origin (0, 0)
  y: number; // pt, relative to page top-left origin (0, 0)
  width: number; // pt
  height: number; // pt
}

export interface CanvasBorderSides {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface CanvasShadow {
  color?: string; // hex '#RRGGBB'
  opacity?: number; // 0.0 ~ 1.0
  offsetX?: number; // pt
  offsetY?: number; // pt
  blur?: number; // pt
  spread?: number; // pt
}

export interface CanvasGradientStop {
  color: string; // hex '#RRGGBB'
  opacity?: number; // 0.0 ~ 1.0
  position: number; // 0.0 ~ 1.0
}

export interface CanvasGradient {
  type: "linear" | "radial";
  /** Figma paint coordinates in the unit box, including the direction of a constant-colour line. */
  handles?: { x: number; y: number }[];
  angle?: number; // degrees (VML convention: 270 = left-to-right, 180 = top-to-bottom, 90 = right-to-left, 0 = bottom-to-top)
  stops: CanvasGradientStop[];
}

export interface CanvasStyle {
  fillColor?: string; // hex '#RRGGBB'
  fillOpacity?: number; // 0.0 ~ 1.0
  gradient?: CanvasGradient;
  strokeColor?: string; // hex '#RRGGBB'
  strokeWidth?: number; // pt
  strokeDashed?: boolean;
  strokeAlign?: "INSIDE" | "OUTSIDE" | "CENTER";
  cornerRadius?: number; // pt
  cornerRadii?: [number, number, number, number]; // [tl, tr, br, bl] in pt
  borderSides?: CanvasBorderSides;
  shadow?: CanvasShadow;
}

export interface CanvasTabFormat {
  alignment: "left" | "right" | "center" | "decimal";
  leader?: "dot" | "hyphen" | "underscore" | "heavy" | "middleDot";
}

/** A formula is separate from its editable linear representation. */
export type CanvasMathAtom =
  | { kind: "text"; value: string }
  | { kind: "fraction"; numerator: CanvasMathAtom[]; denominator: CanvasMathAtom[] }
  | { kind: "matrix"; rows: CanvasMathAtom[][][];
      columns?: { count: number; align: "left" | "center" | "right" }[] }
  | { kind: "function"; name: CanvasMathAtom[]; argument: CanvasMathAtom[] }
  | { kind: "nary"; operator: string; placement?: "subSup" | "undOvr";
      lower?: CanvasMathAtom[]; upper?: CanvasMathAtom[]; body: CanvasMathAtom[] }
  | { kind: "radical"; degree?: CanvasMathAtom[]; body: CanvasMathAtom[] }
  | { kind: "scripts"; base: CanvasMathAtom[]; sub?: CanvasMathAtom[]; sup?: CanvasMathAtom[] }
  | { kind: "delimiter"; open: string; close: string; separator: string; items: CanvasMathAtom[][] };

export interface CanvasTextRun {
  text: string;
  /** Canvas fallback used when Word did not specify any typeface. */
  wordImplicitFont?: string;
  equation?: CanvasMathAtom[];
  /** Original Word glyph. Reuse only while the editable character is unchanged. */
  wordSymbol?: { font: string; code: string; text: string };
  /** Zero-length formatting for the empty line after a terminal Word break. */
  paragraphMark?: boolean;
  /** A real Word shape paragraph ends here. The separator is a newline, or empty at the end of the box. */
  shapeParagraphEnd?: CanvasCellParagraph & { wordWrap?: boolean };
  /** An independent picture shares only the final line of this multiline run. */
  pictureOnLastLine?: { rightPt: number; beforePt: number };
  /** A trailing space represents a measured Word tab, including list labels. */
  listTabWidthPt?: number;
  /** Explicit tab position relative to the start of following lines, in points. */
  tabStopPt?: number;
  /** Distance from Word's default tab ruler to the following line's start. */
  wordTabLeftPt?: number;
  /** Custom stops relative to the following line, including those skipped by the current text. */
  wordTabStopsPt?: readonly number[];
  /** Same order as wordTabStopsPt. Omitted for a plain left-aligned ruler. */
  wordTabFormats?: readonly CanvasTabFormat[];
  /** Position tabs use the paragraph or page boundaries independently of the tab ruler. */
  wordPositionTab?: CanvasTabFormat & { relativeTo: "margin" | "indent" };
  /** Inline object at this run's position. Dimensions are in document points. */
  inlinePicture?: { imageRef: string; widthPt: number; heightPt: number; crop?: CanvasImageCrop };
  fontFamily?: string; // 'Inter', 'Pretendard', '맑은 고딕'
  /** Explicit script-specific faces from a Word run or its inherited styles. */
  eastAsiaFontFamily?: string;
  highAnsiFontFamily?: string;
  fontSizePt?: number; // pt
  /** Minimum font size for pair kerning. Zero disables it, omission keeps the renderer default. */
  kerningMinPt?: number;
  fontWeight?: number; // 400, 500, 600, 700
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string; // hex '#RRGGBB'
  lineHeightPt?: number;
  lineHeightRule?: "exact" | "atLeast" | "auto";
  /** Word's rendering rule for an unchanged fixed height restored from Figma. */
  wordLineHeight?: { heightPt: number; rule: "exact" | "atLeast" };
  lineHeightPct?: number;
  letterSpacingPt?: number;
  /** Explicit Word character width, independent of absolute tracking and font substitution. */
  textScalePct?: number;
  /** Automatic width used only when exporting the fallback font to Word. */
  wordFitScalePct?: number;
  /** Horizontal Hangul scale for measured Word soft wraps in HWPX. */
  hwpxHangulRatioPct?: number;
  /** Changes within this run, in UTF-16 offsets. Word retains the original run. */
  hwpxHangulRatioChanges?: { start: number; ratioPct: number }[];
}

export interface CanvasBorder {
  color: string;
  /** Total width across the border, including the gap in a double rule. */
  widthPt: number;
  style: "SOLID" | "DASH" | "DOT" | "DOUBLE_SLIM" | "NONE";
}

export type CanvasCellBorders = Record<"left" | "right" | "top" | "bottom", CanvasBorder>;

/** Insets from the text box. A negative first line shifts all following lines to the right. */
export interface CanvasParagraphIndent {
  leftPt: number;
  rightPt: number;
  firstLinePt: number;
}

/** Per-paragraph cell layout. Gaps are resolved once when importing the source. */
export interface CanvasCellLineBox {
  /** UTF-16 position in the paragraph, counting each inline object as one character. */
  start: number;
  /** Largest font size or inline object height on this line. */
  heightPt: number;
  hasPicture?: boolean;
}

/** How to measure a caption when its drawing or part of its text is on another page. */
export type CaptionPitch = "nominal" | "hangul" | "flow" | "unmeasured" | "mark" | "blank";
export interface CaptionContinuation {
  start?: CaptionPitch;
  end?: CaptionPitch;
}

export interface CanvasCellParagraph {
  /** A child grid occupies this position in the cell's ordered story.
   * Its flat runs are a text projection only, not an additional paragraph. */
  nestedTable?: CanvasTableData;
  /** A picture-only Word paragraph takes its font from the paragraph mark. */
  pictureFonts?: Pick<CanvasTextRun, "fontFamily" | "eastAsiaFontFamily" | "highAnsiFontFamily">;
  paragraphIndent?: CanvasParagraphIndent;
  /** An explicit Word paragraph override permits wrapping between Korean syllables. */
  breakHangulWords?: boolean;
  /** Leading above text or the tallest inline object on a measured single fixed line, including zero. */
  singleLineOffsetPt?: number;
  /** Measured multi-line paragraph with exact spacing. Soft wraps stay editable. */
  wrappedLines?: { count: number; firstLineLeadingPt: number; boxes?: CanvasCellLineBox[] };
  /** A soft-wrapped caption continues across this cell's page boundary. */
  captionContinuation?: CaptionContinuation;
  /** Measured automatic lines or picture lines with a minimum height. heightPt is the last pitch. */
  autoLines?: {
    count: number;
    heightPt: number;
    /** Font-based measurements. One percentage per hard line, including empty lines. */
    metrics?: {
      spacingPct: number[]; totalHeightPt: number; firstLeadingPt: number; lastTrailingPt: number;
      /** Signed paragraph offsets after soft-wrapped text, one per hard line. */
      beforePt?: number[];
      /** Constant gap between variable-height lines in an editable picture paragraph. */
      gapPt?: number;
      /** Picture-only soft wraps. Zero selects the corresponding percentage instead. */
      wrappedGapsPt?: number[];
      /** Signed distance to the next paragraph start after the final picture line, including zero. */
      nextBeforePt?: number;
      /** A Korean word ends the line immediately before an inline picture. */
      breakBeforePicture?: boolean;
    };
  };
  align: "left" | "center" | "right" | "justify";
  spaceBeforePt: number;
  spaceAfterPt: number;
  lineHeightPt?: number;
  lineHeightRule?: CanvasTextRun["lineHeightRule"];
  wordLineHeight?: CanvasTextRun["wordLineHeight"];
  lineHeightPct?: number;
  fontSizePt?: number;
}

export interface CanvasTableCell {
  row: number;
  col: number;
  rowSpan?: number;
  colSpan?: number;
  widthPt: number;
  heightPt: number;
  innerPaddingPt?: CanvasPadding;
  /** Space above the first glyph within its measured line box, separate from source padding. */
  firstLineLeadingPt?: number;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  /** Explicit four-sided grid. Older IR may provide only a uniform border. */
  borders?: CanvasCellBorders;
  textRuns: CanvasTextRun[];
  paragraphs?: CanvasTextRun[][];
  paragraphLayouts?: CanvasCellParagraph[];
  textAutoResize?: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT" | "TRUNCATE";
  singleLine?: boolean;
  align?: "left" | "center" | "right" | "justify";
  verticalAlign?: "top" | "center" | "bottom";
}

export interface CanvasTableData {
  /** Only the source grid hinted at widths. Let Word fit the text on export. */
  wordAutoWidth?: boolean;
  /** Original hints, separate from the editable column tracks. */
  wordAutoGridPt?: number[];
  /** A complete Word grid can reuse the authored rules while the measured
   * heights are unchanged. Canvas heights also include margins and borders. */
  wordRowRules?: {
    measuredPt: number;
    heightPt?: number;
    exact?: boolean;
    cantSplit?: boolean;
  }[];
  rowCount: number;
  /** Consecutive leading rows marked to repeat by the source document. */
  headerRowCount?: number;
  colCount: number;
  colWidthsPt: number[];
  rowHeightsPt?: number[];
  cells: CanvasTableCell[][];
}

export type CanvasElementType = "card" | "text" | "image" | "line" | "table" | "group" | "oval" | "vector";

export interface CanvasPadding {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

/** Fractions of the source image, measured inward from each edge.
 * Negative values extend the viewport beyond that edge. */
export interface CanvasImageCrop {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export type GeometryProvenance =
  | "SOURCE_GEOMETRY"
  | "LOCALLY_RECOVERED_GEOMETRY"
  | "SEMANTIC_APPROXIMATION"
  | "GEOMETRIC_FALLBACK"
  | "PRIMITIVE_SHAPE"
  | "UNRESOLVED";

export interface CanvasElement {
  id: string;
  name?: string;
  frameId?: string;
  type: CanvasElementType;
  bounds: CanvasBounds;
  originalBounds?: CanvasBounds; // Phase 46.1: Exact unclipped geometry in scaled canvas pt
  clipBounds?: CanvasBounds; // Phase 46.1: Active clipping rectangle in scaled canvas pt
  zIndex: number;
  rotation?: number; // clockwise degrees
  rotationUnit?: "deg"; // absent in older Figma IR, which stored radians
  /** For lines, bounds span the two endpoints. A reversed axis starts at its maximum. */
  lineDirection?: { reverseX: boolean; reverseY: boolean };
  opacity?: number; // 0.0 ~ 1.0
  style: CanvasStyle;
  
  /** Source order within a Word header or footer, independent of paint order. */
  wordStory?: { kind: "header" | "footer"; index: number };

  // Text details
  /** Word text and pictures that can reflow together in a page's editable paragraph. */
  inlineRow?: {
    id: string;
    /** Shared by distinct picture rows joined by manual breaks in a Word paragraph. */
    paragraphId?: string;
    /** Insert a Word line break before this fragment only inside the same page. */
    hardBreakBefore?: boolean;
    leftPt: number;
    widthPt: number;
    align?: "left" | "center" | "right" | "justify";
    firstLineLeadingPt?: number;
  };
  textRuns?: CanvasTextRun[];
  paragraphIndent?: CanvasParagraphIndent;
  /** An explicit Word paragraph override permits wrapping between Korean syllables. */
  breakHangulWords?: boolean;
  paragraphAlign?: "left" | "center" | "right" | "justify";
  verticalAlign?: "top" | "center" | "bottom";
  innerPaddingPt?: CanvasPadding;
  /** Space above the first glyph within its measured line box, separate from source padding. */
  firstLineLeadingPt?: number;
  /** HWPX percentages for hard lines of a Word paragraph. The source runs keep Word's own multiple. */
  autoLineSpacingPct?: number[];
  /** HWPX space before each hard line when a soft wrap fixes the preceding pitch. */
  autoLineBeforePt?: number[];
  /** Keep a measured Word line within its HWPX box at a tight closing mark. */
  hwpxFitSingleLine?: boolean;
  /** Use a constant HWPX gap when soft lines contain pictures of varying heights. */
  autoLineGapPt?: number;
  /** Gap per hard line in a mixed paragraph. Zero uses that line's percentage. */
  autoLineGapsPt?: number[];
  /** The picture wraps to a new line without taking the preceding Korean word. */
  breakBeforePicture?: boolean;
  /** An imported shape has its own wrapping and fit settings, independent of body paragraph layout. */
  vmlTextBox?: {
    wrap?: "none" | "square";
    fitShapeToText?: boolean;
    wordWrap?: boolean;
  };
  /** A reimported Word paragraph box already has its final width and VML wrapping mode. */
  wordBoxWrap?: "none" | "square";
  /** Available line width before Word's single-line allowance, for font substitution. */
  wordLineWidth?: { contentPt: number; boxPt: number };
  /** Paragraph w:wordWrap before Word fits the box. Independent of VML wrapping. */
  unfittedWordWrap?: boolean;
  textAutoResize?: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT" | "TRUNCATE";
  singleLine?: boolean;
  contentHeightPt?: number;

  // Image details
  imageRef?: string; // key into CanvasDocument.resources
  imageScaleMode?: "FILL" | "FIT" | "CROP" | "TILE" | "STRETCH";
  imageCrop?: CanvasImageCrop;

  /** Formatting on the Word run enclosing an inline image, independent of its dimensions. */
  inlinePictureStyle?: Omit<CanvasTextRun, "text" | "inlinePicture" | "listTabWidthPt">;

  // Vector Path details
  vectorPath?: string; // Normalized VML path string (coordsize="1000,1000")
  rawSvgPath?: string; // Original SVG path string
  strokeVectorPath?: string; // Normalized VML stroke path if separate from fill path
  rawStrokeSvgPath?: string; // Original SVG stroke path string
  fillRule?: "nonzero" | "evenodd"; // Winding rule for complex geometries with cutouts
  vectorPoints?: { x: number; y: number }[]; // Sampled polygon points for HWPX (<hp:polygon>)
  vectorSubpaths?: CanvasVectorSubpath[]; // Discrete subpaths for HWPX to avoid spurious connecting lines
  geometryProvenance?: GeometryProvenance;

  // Structured Table details
  tableData?: CanvasTableData;

  // Diagnostics and lineage
  sourceNodeId?: string;
  sourceNodeType?: string;
  unsupportedProperties?: string[];
}

/** Existing inline rows use one ID for both the physical row and the paragraph. */
export function inlineParagraphId(element: CanvasElement) {
  return element.inlineRow?.paragraphId ?? element.inlineRow?.id;
}

export function canvasRotationDegrees(element: CanvasElement): number {
  const angle = element.rotation ?? 0;
  if (!Number.isFinite(angle)) return 0;
  if (!element.rotationUnit && element.sourceNodeType && Math.abs(angle) <= 2 * Math.PI + 0.01) {
    return -angle * 180 / Math.PI;
  }
  return angle;
}

export interface CanvasVectorSubpath {
  points: { x: number; y: number }[];
  closed: boolean;
}

/** One measured Word body paragraph. The text itself stays in the page elements. */
export interface CanvasWordParagraph {
  id: string;
  indent: CanvasParagraphIndent;
  spaceBeforePt: number;
  spaceAfterPt: number;
  keepNext?: boolean;
  keepLines?: boolean;
  widowControl?: boolean;
  wordWrap?: boolean;
}

export interface CanvasWordTableBlock {
  index: number;
  id: string;
  bounds: CanvasBounds;
  abovePt: number;
  extentPt: number;
}

export interface CanvasPage {
  /** A stand-alone Word table containing child grids can remain a native body. */
  wordTableBody?: { id: string; bounds: CanvasBounds; marginsPt: CanvasDocument["marginsPt"]; compatibilityMode?: number };
  /** Native reflow is safe only when the recorded blocks account for the whole page. */
  wordBody?: {
    marginsPt: CanvasDocument["marginsPt"];
    paragraphs: CanvasWordParagraph[];
    /** Positions in the complete block sequence, including the table blocks themselves. */
    tables?: CanvasWordTableBlock[];
    /** Word's punctuation wrapping defaults depend on the source layout mode. */
    compatibilityMode?: number;
  };
  pageNumber: number; // 1-indexed
  name?: string;
  frameId?: string;
  bounds: CanvasBounds; // e.g. { x: 0, y: 0, width: 595.28, height: 841.89 }
  backgroundColor?: string;
  elements: CanvasElement[]; // sorted by zIndex ascending
  diagnostics?: string[];
}

export interface CanvasResource {
  id: string;
  name: string;
  mimeType: string; // 'image/png', 'image/jpeg'
  data: Buffer | Uint8Array;
}

/** Word note relationships when the output format uses a visible appendix. */
export interface CanvasWordNote {
  kind: "footnote" | "endnote";
  sourceId: string;
  marker: string;
  references: number;
  placement: "appendix";
}

export interface CanvasDocument {
  title: string;
  wordNotes?: CanvasWordNote[];
  /** Effective Word document tab interval, measured from the page margin. */
  wordDefaultTabPt?: number;
  /** Non-default Word decimal separator used for aligned tab fields. */
  wordDecimalSymbol?: string;
  /** A Word source can leave the Latin language unspecified independently of East Asian text. */
  defaultLanguages?: { latin?: string; eastAsia?: string; bidi?: string };
  pageSize: {
    name: "A4" | "Letter" | "Custom";
    widthPt: number;
    heightPt: number;
    orientation?: "portrait" | "landscape";
    unit: "pt";
  };
  marginsPt: {
    top: number;
    right: number;
    bottom: number;
    left: number;
  };
  pages: CanvasPage[];
  resources: Record<string, CanvasResource>;
  metadata?: Record<string, unknown>;
  diagnostics: {
    notices: string[];
    warnings: string[];
  };
}
