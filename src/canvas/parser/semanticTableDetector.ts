import { gridTrackSizes } from "../geometry/gridTrackSizes.js";
import { figmaTextRuns } from "./figmaTextRuns.js";
import {
  CanvasBounds,
  CanvasTableCell,
  CanvasTableData,
  CanvasTextRun,
} from "../types.js";
import { FigmaNode, FigmaColor } from "../../parser/types.js";

export interface CellContentClassification {
  hasText: boolean;
  textCount: number;
  totalTextLength: number;
  hasImage: boolean;
  hasVectorIcon: boolean;
  hasCheckboxOrControl: boolean;
  hasUnsupportedShapes: boolean;
  isLosslessInNativeTable: boolean;
  lossReason?: string;
  consumedDescendantIds: Set<string>;
}

export interface DetectedTableResult {
  isTable: boolean;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  confidenceScore: number;
  reason: string;
  tableData?: CanvasTableData;
  bounds?: CanvasBounds;
  sourceNodeId?: string;
  sourceNodeType?: string;
  consumedNodeIds: Set<string>;
}

function figmaColorToHex(c?: FigmaColor): string {
  if (!c) return "000000";
  const r = Math.round((c.r ?? 0) * 255)
    .toString(16)
    .padStart(2, "0");
  const g = Math.round((c.g ?? 0) * 255)
    .toString(16)
    .padStart(2, "0");
  const b = Math.round((c.b ?? 0) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${r}${g}${b}`.toUpperCase();
}

/** Detection counts text nodes independently of the number of style changes in each cell. */
function cellTextNodes(node: FigmaNode): string[] {
  if (node.visible === false) return [];
  if (node.type === "TEXT") return node.characters ? [node.characters] : [];
  return node.children?.flatMap(cellTextNodes) ?? [];
}

/**
 * Recursively collects paragraphs of text runs from a cell node.
 */
function extractCellParagraphs(node: FigmaNode, scale: number): CanvasTextRun[][] {
  if (node.visible === false) return [];
  if (node.type === "TEXT") {
    const runs = figmaTextRuns(node, scale, "맑은 고딕");
    return runs.length ? [runs] : [];
  }
  const paragraphs: CanvasTextRun[][] = [];
  let previous: FigmaNode | undefined;
  for (const child of node.children ?? []) {
    const childParagraphs = extractCellParagraphs(child, scale);
    if (!childParagraphs.length) continue;
    const left = previous?.absoluteBoundingBox;
    const right = child.absoluteBoundingBox;
    if (node.layoutMode === "HORIZONTAL" && previous && left && right && childParagraphs.length === 1) {
      const gap = right.x - (left.x + left.width);
      const overlap = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
      if (gap >= -0.01 && overlap > 0 && overlap >= Math.min(left.height, right.height) / 2) {
        const last = paragraphs[paragraphs.length - 1];
        const next = childParagraphs[0];
        if (gap > 0 && !/\s$/.test(last.at(-1)!.text) && !/^\s/.test(next[0].text)) {
          last.push({ ...next[0], text: " " });
        }
        last.push(...next);
        previous = child;
        continue;
      }
    }
    paragraphs.push(...childParagraphs);
    previous = childParagraphs.length === 1 ? child : undefined;
  }
  return paragraphs;
}

/**
 * Infers whether a table cell's Figma source text node intends a single line.
 * Returns `singleLine: undefined` when source metadata is insufficient so callers can withhold scaling.
 */
function extractCellLineIntent(
  node: FigmaNode,
  scale: number
): {
  textAutoResize?: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT" | "TRUNCATE";
  singleLine?: boolean;
} {
  const textNodes: FigmaNode[] = [];
  const visit = (n: FigmaNode) => {
    if (n.visible === false) return;
    if (n.type === "TEXT" && n.characters) {
      textNodes.push(n);
    }
    if (n.children) {
      for (const child of n.children) visit(child);
    }
  };
  visit(node);

  if (textNodes.length === 0) return {};
  if (textNodes.length > 1) return { singleLine: false };

  const t = textNodes[0];
  const rawTar = t.style?.textAutoResize || t.textAutoResize;
  const textAutoResize: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT" | "TRUNCATE" | undefined =
    rawTar === "NONE" ||
    rawTar === "HEIGHT" ||
    rawTar === "WIDTH_AND_HEIGHT" ||
    rawTar === "TRUNCATE"
      ? rawTar
      : undefined;

  if (/[\r\n]/.test(t.characters || "")) {
    return { textAutoResize, singleLine: false };
  }

  const fs = (t.style?.fontSize || 12) * scale;
  const lh = t.style?.lineHeightPx ? t.style.lineHeightPx * scale : undefined;
  const hPt = t.absoluteBoundingBox?.height ? t.absoluteBoundingBox.height * scale : undefined;
  const isSingleHeight = Boolean(hPt && ((lh && hPt <= lh * 1.45) || hPt <= fs * 1.6));

  if (textAutoResize === "HEIGHT") {
    return { textAutoResize, singleLine: false };
  }
  if (textAutoResize === "WIDTH_AND_HEIGHT") {
    return { textAutoResize, singleLine: !hPt || isSingleHeight };
  }
  if (textAutoResize === "TRUNCATE" || textAutoResize === "NONE") {
    return { textAutoResize, singleLine: isSingleHeight };
  }
  return { singleLine: hPt ? isSingleHeight : undefined };
}

/**
 * Extracts horizontal text alignment from a cell node.
 */
function extractCellTextAlign(node: FigmaNode): "left" | "center" | "right" | "justify" {
  let align: "left" | "center" | "right" | "justify" = "left";
  const visit = (n: FigmaNode) => {
    if (n.type === "TEXT" && n.style?.textAlignHorizontal) {
      const raw = n.style.textAlignHorizontal;
      if (raw === "CENTER") align = "center";
      else if (raw === "RIGHT") align = "right";
      else if (raw === "JUSTIFIED") align = "justify";
      else align = "left";
    }
    if (n.children) {
      for (const c of n.children) visit(c);
    }
  };
  visit(node);
  return align;
}

/**
 * Track A: Classifies all contents inside a cell to verify whether it can be
 * represented losslessly in a native table cell (text, background, border)
 * or requires atomic fallback to preserve graphical objects (images, icons, checkboxes, shapes).
 */
export function classifyCellContent(cellNode: FigmaNode, scale: number): CellContentClassification {
  let hasText = false;
  let textCount = 0;
  let totalTextLength = 0;
  let hasImage = false;
  let hasVectorIcon = false;
  let hasCheckboxOrControl = false;
  let hasUnsupportedShapes = false;
  let lossReason: string | undefined;

  const consumedDescendantIds = new Set<string>();
  const cellBox = cellNode.absoluteBoundingBox;

  const visit = (n: FigmaNode, isRoot: boolean) => {
    if (n.visible === false) return;

    if (!isRoot) {
      consumedDescendantIds.add(n.id);
    }

    // 1. Image check
    if (n.type === "IMAGE") {
      hasImage = true;
      lossReason = `Cell contains Image node (${n.name || n.id})`;
    }
    if (n.fills && n.fills.length > 0) {
      const imgFill = n.fills.find(
        (f: any) => f.type === "IMAGE" && f.visible !== false && (f.imageRef || f.url),
      );
      if (imgFill) {
        hasImage = true;
        lossReason = `Cell node contains Image fill (${n.name || n.id})`;
      }
    }

    // 2. Text check
    if (n.type === "TEXT" && n.characters) {
      hasText = true;
      textCount++;
      totalTextLength += n.characters.length;
    }

    // 3. Vector / Icon check
    if (
      n.type === "VECTOR" ||
      n.type === "BOOLEAN_OPERATION" ||
      n.type === "STAR" ||
      n.type === "POLYGON"
    ) {
      // Check if this is just an underline or cell divider line (thickness <= 2)
      const b = n.absoluteBoundingBox;
      const isDivider =
        b &&
        cellBox &&
        ((b.height <= 2.5 && b.width >= cellBox.width * 0.7) ||
          (b.width <= 2.5 && b.height >= cellBox.height * 0.7));
      if (!isDivider) {
        hasVectorIcon = true;
        lossReason = `Cell contains Vector/Icon node (${n.name || n.id})`;
      }
    }

    // 4. Checkbox / Control check
    const nName = (n.name || "").toLowerCase();
    const isControlName =
      /\b(checkbox|check_box|radio|toggle|switch)\b/i.test(nName) ||
      nName.includes("체크박스");
    const b = n.absoluteBoundingBox;
    const isControlSize =
      b && b.width >= 10 && b.width <= 32 && b.height >= 10 && b.height <= 32;
    if (
      isControlName ||
      (isControlSize &&
        !isRoot &&
        (n.type === "FRAME" || n.type === "COMPONENT" || n.type === "INSTANCE") &&
        (n.strokes?.length || n.fills?.length))
    ) {
      if (
        isControlName ||
        n.children?.some(
          (c) => c.type === "VECTOR" || (c.name || "").toLowerCase().includes("check"),
        )
      ) {
        hasCheckboxOrControl = true;
        lossReason = `Cell contains Checkbox/Control (${n.name || n.id})`;
      }
    }

    // 5. Unsupported shapes check
    if (n.type === "ELLIPSE") {
      hasUnsupportedShapes = true;
      lossReason = `Cell contains Ellipse shape (${n.name || n.id})`;
    }

    if (n.type === "RECTANGLE" && !isRoot) {
      if (b && cellBox) {
        const coversCell =
          b.width >= cellBox.width * 0.85 && b.height >= cellBox.height * 0.85;
        if (!coversCell) {
          if (
            b.width < cellBox.width * 0.5 &&
            b.height < cellBox.height * 0.5 &&
            (n.fills?.length || n.strokes?.length)
          ) {
            hasUnsupportedShapes = true;
            lossReason = `Cell contains standalone graphical shape (${n.name || n.id})`;
          }
        }
      }
    }

    // 6. Non-text graphical shape container check (progress bars, status indicators, badges without text)
    if (!isRoot && (n.type === "FRAME" || n.type === "COMPONENT" || n.type === "INSTANCE")) {
      const hasSolidFill = n.fills && n.fills.some((f: any) => f.type === "SOLID" && f.visible !== false);
      const hasStroke = n.strokes && n.strokes.some((s: any) => s.type === "SOLID" && s.visible !== false);
      if (hasSolidFill || hasStroke) {
        let subtreeHasText = false;
        const checkTextSubtree = (sub: FigmaNode) => {
          if (sub.type === "TEXT" && sub.characters && sub.characters.trim().length > 0) {
            subtreeHasText = true;
            return;
          }
          if (sub.children) {
            for (const sc of sub.children) {
              if (sc.visible !== false) checkTextSubtree(sc);
              if (subtreeHasText) return;
            }
          }
        };
        checkTextSubtree(n);
        if (!subtreeHasText && b && cellBox) {
          const coversCell = b.width >= cellBox.width * 0.9 && b.height >= cellBox.height * 0.9;
          if (!coversCell) {
            hasUnsupportedShapes = true;
            lossReason = `Cell contains standalone graphical shape/indicator container (${n.name || n.id})`;
          }
        }
      }
    }

    if (n.children) {
      for (const child of n.children) {
        visit(child, false);
      }
    }
  };

  visit(cellNode, true);

  // 7. Composite UI card check (multi-line disparate metrics / KPI card)
  // If a candidate cell contains 4 or more text nodes and internal layout hierarchy,
  // converting it to a plain table cell flattens its internal 2D layout into unstyled text.
  if (textCount >= 4 && cellNode.children && cellNode.children.length >= 2) {
    hasUnsupportedShapes = true;
    lossReason = `Cell contains composite card layout with ${textCount} text elements across nested sub-containers (${cellNode.name || cellNode.id})`;
  }

  const isLosslessInNativeTable =
    !hasImage && !hasVectorIcon && !hasCheckboxOrControl && !hasUnsupportedShapes;

  return {
    hasText,
    textCount,
    totalTextLength,
    hasImage,
    hasVectorIcon,
    hasCheckboxOrControl,
    hasUnsupportedShapes,
    isLosslessInNativeTable,
    lossReason,
    consumedDescendantIds,
  };
}

function getMedian(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Track B & C: Structural check to distinguish macro screen/layout wrappers
 * from real data tables based on relative dimensions, row height disparity,
 * and page proportions rather than brittle name lists.
 */
function checkStructuralMacroLayout(
  container: FigmaNode,
  candidateRows: FigmaNode[],
  frameBox: { width: number; height: number },
): { isMacro: boolean; reason?: string } {
  const cBox = container.absoluteBoundingBox;
  if (!cBox) return { isMacro: false };

  // 1. Extreme Page Coverage with small row count (Screen wrapper)
  const coversFullHeight = cBox.height >= frameBox.height * 0.68;
  const coversFullWidth = cBox.width >= frameBox.width * 0.82;
  if (coversFullHeight && coversFullWidth && candidateRows.length <= 3) {
    return {
      isMacro: true,
      reason: "Container covers full page area with <= 3 rows (page/screen layout wrapper)",
    };
  }

  // 2. Row Height Disparity (Heterogeneous layout sections vs uniform table rows)
  const rHeights = candidateRows
    .map((r) => r.absoluteBoundingBox?.height ?? 0)
    .filter((h) => h > 0);

  if (rHeights.length >= 2) {
    const maxH = Math.max(...rHeights);
    const minH = Math.min(...rHeights);
    const medianH = getMedian(rHeights);
    const disparityRatio = rHeights.length === 2 ? maxH / Math.max(1, minH) : maxH / Math.max(1, medianH);
    if (disparityRatio > 3.0) {
      return {
        isMacro: true,
        reason: `Extreme row height disparity: max=${maxH.toFixed(1)}, min=${minH.toFixed(1)} (ratio ${disparityRatio.toFixed(1)} > 3.0)`,
      };
    }
  }

  // 3. Excessive average row height for table rows
  const avgH = rHeights.reduce((a, b) => a + b, 0) / (rHeights.length || 1);
  if (avgH > 160 || (cBox.height > frameBox.height * 0.45 && candidateRows.length <= 2)) {
    return {
      isMacro: true,
      reason: `Row height too large for tabular data: avg=${avgH.toFixed(1)}px`,
    };
  }

  return { isMacro: false };
}

/**
 * Track B & C: Evaluates geometric grid column alignment across rows.
 * In a real data table, column start positions align vertically across rows.
 */
function computeColumnTrackAlignment(allRowCells: FigmaNode[][], containerWidth: number): number {
  if (allRowCells.length < 2) return 0;
  const refRow = [...allRowCells].sort((a, b) => b.length - a.length)[0];
  if (!refRow || refRow.length < 2) return 0;
  const refStartXs = refRow.map((c) => c.absoluteBoundingBox?.x ?? 0);
  const refEndXs = refRow.map((c) => (c.absoluteBoundingBox?.x ?? 0) + (c.absoluteBoundingBox?.width ?? 0));
  const tolerance = Math.max(12, containerWidth * 0.06);

  let totalChecked = 0;
  let alignedCount = 0;

  for (const row of allRowCells) {
    if (row === refRow) {
      totalChecked += row.length;
      alignedCount += row.length;
      continue;
    }
    for (const cell of row) {
      totalChecked++;
      const cellBox = cell.absoluteBoundingBox;
      const cellX = cellBox?.x ?? 0;
      const cellEndX = cellX + (cellBox?.width ?? 0);
      const matchesLeft = refStartXs.some((refX) => Math.abs(cellX - refX) <= tolerance);
      const matchesRight = refEndXs.some((refEnd) => Math.abs(cellEndX - refEnd) <= tolerance);
      if (matchesLeft || matchesRight) alignedCount++;
    }
  }

  return totalChecked > 0 ? alignedCount / totalChecked : 0;
}

/**
 * Detects whether a Figma container represents a semantic data table,
 * rejecting non-table UI patterns (cards, metrics, forms, calendars, navigation).
 *
 * Implements Phase 44 Universal Content Preservation, Atomic Fallback,
 * Generalized Relative Geometry, and Robust RowSpan/ColSpan detection.
 */
function extractEffectiveSolidFill(
  node: FigmaNode | undefined
): { colorHex: string; isTransparent?: boolean } | undefined {
  if (!node || node.type === "TEXT") return undefined;
  const fills = node.fills;
  if (!Array.isArray(fills) || fills.length === 0) return undefined;
  const solid = fills.find((f: any) => f && f.type === "SOLID" && f.visible !== false);
  if (solid && solid.color) {
    const alpha =
      typeof solid.opacity === "number"
        ? solid.opacity
        : typeof solid.color.a === "number"
          ? solid.color.a
          : 1.0;
    if (alpha <= 0.001) {
      return { colorHex: "TRANSPARENT", isTransparent: true };
    }
    return { colorHex: `#${figmaColorToHex(solid.color)}` };
  }
  return undefined;
}

/** Native tables have shared borders rather than Auto Layout gaps. Put the
 * border halfway into each gutter and keep both source edges as insets.
 * Only infer this grid when all rows agree, including any merged cells. */
function spacedRowGrid(rows: FigmaNode[], cells: FigmaNode[][], refIndex: number, scale: number) {
  const row = rows[refIndex];
  const box = row?.absoluteBoundingBox;
  if (!box || row.layoutMode !== "HORIZONTAL" ||
      ((row.itemSpacing ?? 0) <= 0 && row.primaryAxisAlignItems !== "SPACE_BETWEEN")) return;
  const columns = cells[refIndex].map(node => node.absoluteBoundingBox);
  if (columns.length < 2) return;
  const near = (a: number, b: number) => Math.abs(a - b) * scale < 0.01;
  const edges = [box.x];
  const spans = new Map<FigmaNode, { span: number; left: number; right: number }>();
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (!col || !(col.width > 0)) return;
    if (i === 0) {
      if (!near(col.x, box.x + (row.paddingLeft ?? 0))) return;
    } else {
      const prev = columns[i - 1]!;
      const end = prev.x + prev.width;
      if (col.x <= end || (row.primaryAxisAlignItems !== "SPACE_BETWEEN" &&
          !near(col.x - end, row.itemSpacing ?? 0))) return;
      edges.push((end + col.x) / 2);
    }
  }
  const last = columns.at(-1)!;
  if (!near(last.x + last.width, box.x + box.width - (row.paddingRight ?? 0))) return;
  edges.push(box.x + box.width);
  const pt = (x: number) => Math.round((x - box.x) * scale * 100 + 1e-8);
  for (const [r, nodes] of cells.entries()) {
    const b = rows[r].absoluteBoundingBox;
    if (!b || rows[r].layoutMode !== "HORIZONTAL" || !near(b.x, box.x) || !near(b.width, box.width)) return;
    let c = 0;
    for (const node of nodes) {
      const src = node.absoluteBoundingBox;
      if (!src || c >= columns.length || !near(src.x, columns[c]!.x)) return;
      const start = c;
      while (c < columns.length && !near(src.x + src.width, columns[c]!.x + columns[c]!.width)) c++;
      if (c >= columns.length) return;
      c++;
      spans.set(node, {
        span: c - start, left: (pt(src.x) - pt(edges[start])) / 100,
        right: (pt(edges[c]) - pt(src.x + src.width)) / 100,
      });
    }
    if (c !== columns.length) return;
  }
  return { x: box.x, widths: edges.slice(1).map((edge, i) => (pt(edge) - pt(edges[i])) / 100), spans };
}

export function detectSemanticTable(
  container: FigmaNode,
  scaleX: number,
  scaleY: number,
  frameBox: { x: number; y: number; width: number; height: number },
): DetectedTableResult {
  const emptyResult: DetectedTableResult = {
    isTable: false,
    confidence: "LOW",
    confidenceScore: 0,
    reason: "Not a table",
    consumedNodeIds: new Set(),
  };

  if (!container || !container.children || container.children.length === 0) {
    return emptyResult;
  }

  // Containers must be structural nodes
  const validTypes = ["FRAME", "COMPONENT", "INSTANCE", "GROUP", "TABLE"];
  if (!validTypes.includes(container.type)) {
    return emptyResult;
  }

  const containerBox = container.absoluteBoundingBox;
  if (!containerBox || containerBox.width < 80 || containerBox.height < 40) {
    return emptyResult;
  }

  const visChildren = container.children.filter((c) => c.visible !== false);
  if (visChildren.length < 2) {
    return emptyResult;
  }

  const nameLower = (container.name || "").toLowerCase();
  // P0-02: Only structural AST properties count as explicit table structure.
  // String names must NEVER bypass structural validation guards!
  const isExplicitStructure =
    container.type === "TABLE" || (container as any).isTable === true;

  // -------------------------------------------------------------
  // REJECTION 2: Dashboard Metric Cards (2-4 cards with large typography > 20pt)
  // -------------------------------------------------------------
  const isMetricCardRow =
    visChildren.length >= 2 &&
    visChildren.length <= 4 &&
    visChildren.every((c) => {
      const cBox = c.absoluteBoundingBox;
      if (!cBox) return false;
      const isCardShape = cBox.width >= 100 && cBox.height >= 70;
      let hasLargeMetricText = false;
      const checkText = (n: FigmaNode) => {
        if (n.type === "TEXT" && (n.style?.fontSize || 0) >= 20) {
          hasLargeMetricText = true;
        }
        if (n.children) n.children.forEach(checkText);
      };
      checkText(c);
      return isCardShape && hasLargeMetricText;
    });

  if (isMetricCardRow) {
    return { ...emptyResult, reason: "Dashboard metric card row excluded from table detection" };
  }

  // -------------------------------------------------------------
  // REJECTION 3: Product Card Grid / Gallery (Cards with large images > 80px)
  // -------------------------------------------------------------
  const hasLargeImagesInCards = visChildren.some((c) => {
    let hasBigImg = false;
    const checkImg = (n: FigmaNode) => {
      const b = n.absoluteBoundingBox;
      const isImg =
        n.type === "IMAGE" ||
        n.fills?.some((f: any) => f.type === "IMAGE") ||
        (n.name && /\b(image|img|photo|thumbnail|사진)\b/i.test(n.name));
      if (isImg && b && b.width >= 80 && b.height >= 80) {
        hasBigImg = true;
      }
      if (n.children) n.children.forEach(checkImg);
    };
    checkImg(c);
    return hasBigImg;
  });

  if (hasLargeImagesInCards && !isExplicitStructure) {
    return { ...emptyResult, reason: "Image card grid/gallery excluded from table detection" };
  }

  // -------------------------------------------------------------
  // CANDIDATE ROWS ANALYSIS
  // -------------------------------------------------------------
  let candidateRows: FigmaNode[] = [];
  const layoutMode = (container as any).layoutMode;

  if (
    layoutMode === "VERTICAL" ||
    visChildren.every(
      (c) => c.type === "FRAME" || c.type === "GROUP" || c.type === "COMPONENT" || c.type === "INSTANCE",
    )
  ) {
    // Check if children are stacked vertically
    const sortedByY = [...visChildren].sort((a, b) => {
      const ay = a.absoluteBoundingBox?.y ?? 0;
      const by = b.absoluteBoundingBox?.y ?? 0;
      return ay - by;
    });

    let isVerticalStack = true;
    for (let i = 0; i < sortedByY.length - 1; i++) {
      const b1 = sortedByY[i].absoluteBoundingBox;
      const b2 = sortedByY[i + 1].absoluteBoundingBox;
      if (b1 && b2 && b2.y < b1.y + b1.height * 0.5) {
        isVerticalStack = false;
        break;
      }
    }

    if (isVerticalStack && sortedByY.length >= 2) {
      candidateRows = sortedByY;
    }
  }

  if (candidateRows.length < 2) {
    return emptyResult;
  }

  // -------------------------------------------------------------
  // GUARD A: Structural Macro Layout Exclusion (Track B & C)
  // -------------------------------------------------------------
  if (!isExplicitStructure) {
    const macroCheck = checkStructuralMacroLayout(container, candidateRows, frameBox);
    if (macroCheck.isMacro) {
      return {
        ...emptyResult,
        reason: macroCheck.reason || "Macro screen/layout container excluded",
      };
    }
  }

  // -------------------------------------------------------------
  // GUARD B: Relative Row Width Consistency
  // -------------------------------------------------------------
  const rowWidths = candidateRows.map((r) => r.absoluteBoundingBox?.width ?? 0);
  const minRowWidth = Math.min(...rowWidths);
  const maxRowWidth = Math.max(...rowWidths);
  const widthVarianceRatio = (maxRowWidth - minRowWidth) / Math.max(1, containerBox.width);
  if (!isExplicitStructure && widthVarianceRatio > 0.15 && maxRowWidth - minRowWidth > 35) {
    return {
      ...emptyResult,
      reason: `Inconsistent row widths: variance ratio=${(widthVarianceRatio * 100).toFixed(1)}%`,
    };
  }

  // -------------------------------------------------------------
  // GUARD C: Container Size Thresholds (Relative & Generalized)
  // -------------------------------------------------------------
  const containerWidthPt = containerBox.width * scaleX;
  if (!isExplicitStructure && containerWidthPt < 120) {
    return {
      ...emptyResult,
      reason: `Container width too small for data table: ${containerWidthPt.toFixed(1)}pt`,
    };
  }

  // Analyze rows for consistent column layout
  const rowCellCounts: number[] = [];
  const rowCellWidths: number[][] = [];
  const allRowCells: FigmaNode[][] = [];

  for (const row of candidateRows) {
    const rowChildren = (row.children || []).filter((c) => c.visible !== false);

    // Invariant: Cells in a table row MUST be arranged horizontally.
    // If a candidate row has 2+ children stacked vertically, it is a vertical column/list, NOT a table row!
    if (!isExplicitStructure && rowChildren.length >= 2) {
      const isVerticalLayoutMode = (row as any).layoutMode === "VERTICAL";
      const yCoords = rowChildren.map((c) => c.absoluteBoundingBox?.y ?? 0);
      const xCoords = rowChildren.map((c) => c.absoluteBoundingBox?.x ?? 0);
      const spanY = Math.max(...yCoords) - Math.min(...yCoords);
      const spanX = Math.max(...xCoords) - Math.min(...xCoords);
      if (isVerticalLayoutMode || (spanY > spanX * 1.5 && spanY > 20)) {
        return {
          ...emptyResult,
          reason: `Candidate row contains vertically stacked children rather than horizontal cells (spanY=${spanY.toFixed(1)} > spanX=${spanX.toFixed(1)})`,
        };
      }
    }

    // Sort cells horizontally
    rowChildren.sort((a, b) => {
      const ax = a.absoluteBoundingBox?.x ?? 0;
      const bx = b.absoluteBoundingBox?.x ?? 0;
      return ax - bx;
    });

    rowCellCounts.push(rowChildren.length);
    rowCellWidths.push(rowChildren.map((c) => c.absoluteBoundingBox?.width ?? 0));
    allRowCells.push(rowChildren);
  }

  const maxCellsInRow = Math.max(...rowCellCounts);
  const minCellsInRow = Math.min(...rowCellCounts);

  // If rows have multiple cells and generally consistent column structure
  if (maxCellsInRow < 2 || minCellsInRow < 1) {
    return {
      ...emptyResult,
      reason: "Row structure lacks minimum column multiplicity (min cells < 1 or max cells < 2)",
    };
  }

  // -------------------------------------------------------------
  // GUARD D: Form Field Layout Detection (Label on left, Input on right)
  // -------------------------------------------------------------
  let formFieldRowCount = 0;
  for (const rowCells of allRowCells) {
    if (rowCells.length === 2) {
      const col1 = rowCells[0];
      const col2 = rowCells[1];
      const col1Text = cellTextNodes(col1).join(" ");
      const col2Text = cellTextNodes(col2).join(" ");
      const col2Name = (col2.name || "").toLowerCase();

      const col1IsLabel =
        /\b(필수|선택|이름|명칭|주소|목록|비밀번호|이메일|연락처|아이디|소속|직책|담당자)\b/.test(col1Text) ||
        col1Text.includes("*") ||
        col1Text.includes(":");

      const isInputByName =
        /\b(input|textfield|text-field|select|dropdown|date|picker|radio|check|box|field|edit|선택|입력|search)\b/i.test(
          col2Name,
        );
      let col2HasBorder = false;
      if (col2.strokes && col2.strokes.length > 0) col2HasBorder = true;
      if (col2.children?.some((c) => c.strokes && c.strokes.length > 0)) col2HasBorder = true;

      const col2IsInputPlaceholder =
        col2Text.startsWith("예:") ||
        col2Text.includes("입력") ||
        col2Text.includes("검색") ||
        col2Text.includes("선택") ||
        col2Text.includes("placeholder");

      if (
        col1IsLabel ||
        isInputByName ||
        (col2HasBorder && col2IsInputPlaceholder) ||
        (col2HasBorder && col2Text.length === 0)
      ) {
        formFieldRowCount++;
      }
    }
  }
  if (!isExplicitStructure && formFieldRowCount >= 2 && formFieldRowCount >= candidateRows.length * 0.4) {
    return {
      ...emptyResult,
      reason: "Form field layout (Label + Input) excluded from table detection",
    };
  }

  // -------------------------------------------------------------
  // GUARD D2: Chip Grid / Tag Button Matrix / Selection Groups
  // -------------------------------------------------------------
  const hasSelectAll = allRowCells.some((row) =>
    row.some((cell) => {
      const text = cellTextNodes(cell).join("");
      return text.includes("전체 선택") || text.includes("전체선택") || /select\s*all/i.test(text);
    }),
  );
  if (!isExplicitStructure && hasSelectAll) {
    return {
      ...emptyResult,
      reason: "Selection / Filter group with 'Select All' control excluded from table detection",
    };
  }

  if (!isExplicitStructure && candidateRows.length >= 2) {
    const allTexts = allRowCells.flatMap((r) =>
      r.map((c) =>
        cellTextNodes(c)
          .join("")
          .trim(),
      ),
    );
    const validTexts = allTexts.filter((t) => t.length > 0);
    const allShort = validTexts.length >= 4 && validTexts.every((t) => t.length <= 4);
    if (allShort) {
      return {
        ...emptyResult,
        reason: "Chip / Tag button grid excluded from table detection",
      };
    }
  }

  // -------------------------------------------------------------
  // GUARD E: Grid Column Boundary Alignment (Track B & C)
  // -------------------------------------------------------------
  const gridAlignmentRatio = computeColumnTrackAlignment(allRowCells, containerBox.width);
  if (!isExplicitStructure && gridAlignmentRatio < 0.65) {
    return {
      ...emptyResult,
      reason: `Column tracks do not align into a tabular grid (alignment=${(gridAlignmentRatio * 100).toFixed(1)}% < 65%)`,
    };
  }

  // -------------------------------------------------------------
  // TRACK A: CONTENT CLASSIFICATION & ATOMIC FALLBACK
  // Verify that all cell contents can be represented losslessly in native table cells.
  // If any cell contains images, vector icons, checkboxes, or unsupported graphics,
  // atomically fall back to standard element rendering with ZERO content loss.
  // -------------------------------------------------------------
  let hasLossyCell = false;
  let firstLossReason = "";

  for (const rowCells of allRowCells) {
    for (const cellNode of rowCells) {
      const classification = classifyCellContent(cellNode, scaleX);
      if (!classification.isLosslessInNativeTable) {
        hasLossyCell = true;
        firstLossReason = classification.lossReason || "Non-text cell content";
        break;
      }
    }
    if (hasLossyCell) break;
  }

  if (hasLossyCell) {
    return {
      ...emptyResult,
      reason: `Atomic Fallback: Candidate table contains non-text content in cells (${firstLossReason}). Falling back to preserve all original objects.`,
      consumedNodeIds: new Set(), // EMPTY: Nothing is consumed!
    };
  }

  // -------------------------------------------------------------
  // SCORING
  // -------------------------------------------------------------
  let score = 0;
  if (isExplicitStructure) {
    score += 40;
  }

  // Structural score components
  score += 20; // Verified vertical row stack
  const mostFrequentCount = getMode(rowCellCounts);
  if (mostFrequentCount >= 2) {
    score += 20; // Column multiplicity consistency
  }
  if (gridAlignmentRatio >= 0.75) {
    score += 20; // High grid column coherence
  }

  // Text density ratio
  let totalCells = 0;
  let textDenseCells = 0;
  for (const rowCells of allRowCells) {
    for (const cell of rowCells) {
      totalCells++;
      if (cellTextNodes(cell).length > 0) textDenseCells++;
    }
  }
  const textRatio = totalCells > 0 ? textDenseCells / totalCells : 0;
  if (textRatio >= 0.7) {
    score += 15;
  }

  // Header row distinction
  const headerRow = allRowCells[0];
  const dataRow = allRowCells[1];
  if (headerRow && dataRow && headerRow.length > 0 && dataRow.length > 0) {
    const headerSolid =
      extractEffectiveSolidFill(headerRow[0]) ||
      extractEffectiveSolidFill(candidateRows[0]);
    const dataSolid =
      extractEffectiveSolidFill(dataRow[0]) ||
      extractEffectiveSolidFill(candidateRows[1]);
    const headerHasBg = !!(headerSolid && !headerSolid.isTransparent);
    const dataHasBg = !!(dataSolid && !dataSolid.isTransparent);
    if (headerHasBg !== dataHasBg || (headerHasBg && dataHasBg)) {
      score += 10;
    }
  }

  // Soft name hints
  if (/\b(table|grid|표|목록|현황|내역|리스트)\b/i.test(nameLower)) {
    score += 10;
  }
  if (/\b(sidebar|navbar|nav|header|footer)\b/i.test(nameLower)) {
    score -= 15;
  }

  if (score >= 60) {
    // -------------------------------------------------------------
    // BUILD CanvasTableData & CONSUMED NODE IDS
    // -------------------------------------------------------------
    const rowCount = candidateRows.length;
    const colCount = Math.max(2, maxCellsInRow);

    // Find reference row with the most cells to determine canonical column widths
    const refRowIdx = rowCellCounts.findIndex((cnt) => cnt === colCount);
    const refCells = refRowIdx >= 0 ? allRowCells[refRowIdx] : allRowCells[0];

    // Adjacent cell frames describe the grid, even when the painted
    // container has padding. Loose text labels may only describe glyph widths.
    const widths = refCells.map(cell => cell.absoluteBoundingBox?.width ?? containerBox.width / colCount);
    const contiguous = refCells.every((cell, c) => {
      const box = cell.absoluteBoundingBox;
      if (!box || cell.type === "TEXT") return false;
      const prev = refCells[c - 1]?.absoluteBoundingBox;
      return !prev || Math.abs(box.x - prev.x - prev.width) * scaleX < 0.01;
    });
    const spaced = spacedRowGrid(candidateRows, allRowCells, refRowIdx, scaleX);
    const gridX = spaced?.x ?? (contiguous ? refCells[0].absoluteBoundingBox!.x : containerBox.x);
    const gridY = candidateRows[0].absoluteBoundingBox?.y ?? containerBox.y;
    const totalWidth = widths.reduce((a, b) => a + b, 0);
    const hug = !contiguous && totalWidth > 0 && totalWidth < containerBox.width * 0.7;
    const colWidthsPt = spaced?.widths ?? gridTrackSizes(widths, hug ? scaleX * containerBox.width / totalWidth : scaleX);
    const rowHeightsPt = gridTrackSizes(candidateRows.map(row =>
      row.absoluteBoundingBox?.height ?? containerBox.height / rowCount), scaleY);

    // -------------------------------------------------------------
    // P0-03: SAFE 2D GRID ALLOCATION & COMPLETENESS VERIFICATION
    // Ensures all cell candidates are placed within grid bounds without
    // overlapping collisions or silent omissions. If any cell cannot be
    // placed, atomically falls back to standard canvas rendering.
    // -------------------------------------------------------------
    const occupied: boolean[][] = Array.from({ length: rowCount }, () =>
      Array(colCount).fill(false),
    );
    const cellsMatrix: CanvasTableCell[][] = [];
    const plannedConsumedNodeIds = new Set<string>();
    plannedConsumedNodeIds.add(container.id);

    let gridIntegrityFailed = false;
    let gridFailReason = "";

    for (let r = 0; r < rowCount; r++) {
      const rowNode = candidateRows[r];
      plannedConsumedNodeIds.add(rowNode.id);
      const rowCells = allRowCells[r];
      const rowResultCells: CanvasTableCell[] = [];

      let colCursor = 0;
      let placedCellsInRow = 0;

      for (let cIdx = 0; cIdx < rowCells.length; cIdx++) {
        // Advance past any cells occupied by previous row spans
        while (colCursor < colCount && occupied[r][colCursor]) {
          colCursor++;
        }

        // Check if there is space in this row for the current cell candidate
        if (colCursor >= colCount) {
          gridIntegrityFailed = true;
          gridFailReason = `Unplaced cell in row ${r}: candidate cell ${cIdx} ('${rowCells[cIdx].name || rowCells[cIdx].id}') exceeds column count (${colCount})`;
          break;
        }

        const cellNode = rowCells[cIdx];
        const cellBox = cellNode.absoluteBoundingBox || {
          x: containerBox.x,
          y: containerBox.y,
          width: containerBox.width / colCount,
          height: containerBox.height / rowCount,
        };

        // Calculate colSpan by comparing cell width to column widths
        let colSpan = 1;
        let spannedWidthPt = colWidthsPt[colCursor] || 50;
        const cellWidthPt = cellBox.width * scaleX;
        const spacing = spaced?.spans.get(cellNode);

        while (
          colCursor + colSpan < colCount &&
          (spacing ? colSpan < spacing.span :
            cellWidthPt > spannedWidthPt + (colWidthsPt[colCursor + colSpan] || 50) * 0.6)
        ) {
          spannedWidthPt += colWidthsPt[colCursor + colSpan] || 50;
          colSpan++;
        }

        // Calculate rowSpan by comparing cell height to row heights
        let rowSpan = 1;
        let spannedHeightPt = rowHeightsPt[r] || 35;
        const cellHeightPt = cellBox.height * scaleY;

        while (
          r + rowSpan < rowCount &&
          cellHeightPt > spannedHeightPt + (rowHeightsPt[r + rowSpan] || 35) * 0.6
        ) {
          spannedHeightPt += rowHeightsPt[r + rowSpan] || 35;
          rowSpan++;
        }

        // Bounds Check: span must not exceed grid dimensions
        if (colCursor + colSpan > colCount || r + rowSpan > rowCount) {
          gridIntegrityFailed = true;
          gridFailReason = `Cell at (${r}, ${colCursor}) spans outside grid bounds (colSpan=${colSpan}, rowSpan=${rowSpan}, colCount=${colCount}, rowCount=${rowCount})`;
          break;
        }

        // Collision Check: ensure ALL cells in the (rowSpan x colSpan) block are unoccupied
        let hasCollision = false;
        for (let dr = 0; dr < rowSpan; dr++) {
          for (let dc = 0; dc < colSpan; dc++) {
            if (occupied[r + dr][colCursor + dc]) {
              hasCollision = true;
              gridFailReason = `Cell at (${r}, ${colCursor}) collides with already occupied slot at (${r + dr}, ${colCursor + dc})`;
              break;
            }
          }
          if (hasCollision) break;
        }

        if (hasCollision) {
          gridIntegrityFailed = true;
          break;
        }

        // Mark occupied matrix for all covered cells
        for (let dr = 0; dr < rowSpan; dr++) {
          for (let dc = 0; dc < colSpan; dc++) {
            occupied[r + dr][colCursor + dc] = true;
          }
        }

        plannedConsumedNodeIds.add(cellNode.id);
        const markDescendants = (n: FigmaNode) => {
          plannedConsumedNodeIds.add(n.id);
          if (n.children) n.children.forEach(markDescendants);
        };
        markDescendants(cellNode);

        // Cell styling: in Figma, TEXT node fills represent font color, NEVER background color!
        // Track fill provenance from non-TEXT container nodes, correctly handling empty fills [] and transparent fills.
        let cellBgColor: string | undefined;
        const cellSolid = extractEffectiveSolidFill(cellNode);
        if (cellSolid) {
          if (!cellSolid.isTransparent) {
            cellBgColor = cellSolid.colorHex;
          }
        } else {
          // Fallback to row container fill if cellNode has no explicit fill or empty fills []
          const rowSolid = extractEffectiveSolidFill(rowNode);
          if (rowSolid && !rowSolid.isTransparent) {
            cellBgColor = rowSolid.colorHex;
          }
        }

        let cellBorderColor = "#D0D5DD";
        let cellBorderWidth = 1;
        const strokes = cellNode.strokes || rowNode.strokes;
        if (strokes && strokes.length > 0) {
          const solidStroke = strokes.find((s: any) => s.type === "SOLID" && s.visible !== false);
          if (solidStroke && solidStroke.color) {
            cellBorderColor = `#${figmaColorToHex(solidStroke.color)}`;
          }
          const sw = (cellNode as any).strokeWeight ?? (rowNode as any).strokeWeight;
          if (typeof sw === "number") {
            cellBorderWidth = Math.max(0.5, Math.round(sw * scaleX * 10) / 10);
          }
        }

        const paragraphs = extractCellParagraphs(cellNode, scaleX);
        const textRuns = paragraphs.flat();
        const cellLineIntent = extractCellLineIntent(cellNode, scaleX);
        const align = extractCellTextAlign(cellNode);

        // Zero-contrast collision safeguard (Phase 46.1):
        // If cellBgColor was inherited (not explicitly declared on the cell itself) and the text color
        // is 100% identical hex to that background, discard inherited background to prevent invisible text.
        // Genuine valid backgrounds with intentional low or subtle contrast are strictly preserved.
        if (cellBgColor && textRuns.length > 0 && !cellSolid) {
          const cleanBg = cellBgColor.replace(/^#/, "").toUpperCase();
          const isZeroContrast = textRuns.some((tr) => {
            if (!tr.color) return false;
            return tr.color.replace(/^#/, "").toUpperCase() === cleanBg;
          });
          if (isZeroContrast) {
            cellBgColor = undefined;
          }
        }

        const layout = cellNode.layoutMode && cellNode.layoutMode !== "NONE" ? cellNode : undefined;
        const padded = layout && (layout.paddingLeft || layout.paddingRight || layout.paddingTop || layout.paddingBottom);
        rowResultCells.push({
          row: r,
          col: colCursor,
          colSpan: colSpan > 1 ? colSpan : undefined,
          rowSpan: rowSpan > 1 ? rowSpan : undefined,
          widthPt: Math.round(spannedWidthPt * 100) / 100,
          heightPt: Math.round(spannedHeightPt * 100) / 100,
          innerPaddingPt: spacing || padded
            ? {
                left: (layout?.paddingLeft ?? 0) * scaleX + (spacing?.left ?? 0),
                right: (layout?.paddingRight ?? 0) * scaleX + (spacing?.right ?? 0),
                top: (layout?.paddingTop ?? 0) * scaleY, bottom: (layout?.paddingBottom ?? 0) * scaleY,
              } : undefined,
          backgroundColor: cellBgColor,
          borderColor: cellBorderColor,
          borderWidth: cellBorderWidth,
          textRuns,
          paragraphs: paragraphs.length > 1 ? paragraphs : undefined,
          textAutoResize: cellLineIntent.textAutoResize,
          singleLine: cellLineIntent.singleLine,
          align,
          verticalAlign: "center",
        });

        placedCellsInRow++;
        colCursor += colSpan;
      }

      if (gridIntegrityFailed || placedCellsInRow !== rowCells.length) {
        gridIntegrityFailed = true;
        if (!gridFailReason) {
          gridFailReason = `Row ${r} candidate count mismatch: placed ${placedCellsInRow} of ${rowCells.length} cells`;
        }
        break;
      }

      cellsMatrix.push(rowResultCells);
    }

    // P0-03 Atomic Fallback: If ANY cell was unplaced, collided, or out of bounds
    if (gridIntegrityFailed) {
      return {
        ...emptyResult,
        isTable: false,
        consumedNodeIds: new Set(),
        reason: `Atomic Fallback (Grid Span Integrity): ${gridFailReason}`,
      };
    }

    // The frame's paint is emitted separately. Native table dimensions
    // must agree with the final shared cell edges on both export paths.
    const extent = (tracks: number[]) => Math.round(tracks.reduce((a, b) => a + b, 0) * 100) / 100;
    const tableBounds: CanvasBounds = {
      x: Math.round((gridX - frameBox.x) * scaleX * 100) / 100,
      y: Math.round((gridY - frameBox.y) * scaleY * 100) / 100,
      width: extent(colWidthsPt),
      height: extent(rowHeightsPt),
    };

    const tableData: CanvasTableData = {
      rowCount,
      colCount,
      colWidthsPt,
      rowHeightsPt,
      cells: cellsMatrix,
    };

    return {
      isTable: true,
      confidence: "HIGH",
      confidenceScore: score,
      reason: `AutoLayout/Stacked row table recognized with ${rowCount} rows and ${colCount} cols`,
      tableData,
      bounds: tableBounds,
      sourceNodeId: container.id,
      sourceNodeType: container.type,
      consumedNodeIds: plannedConsumedNodeIds,
    };
  }

  return {
    ...emptyResult,
    confidenceScore: score,
    reason: `Confidence score (${score}) below threshold (60)`,
  };
}

function getMode(arr: number[]): number {
  if (arr.length === 0) return 0;
  const counts = new Map<number, number>();
  let maxCount = 0;
  let mode = arr[0];
  for (const n of arr) {
    const c = (counts.get(n) || 0) + 1;
    counts.set(n, c);
    if (c > maxCount) {
      maxCount = c;
      mode = n;
    }
  }
  return mode;
}
