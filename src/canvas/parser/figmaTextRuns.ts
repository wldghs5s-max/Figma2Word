import type { FigmaColor, FigmaNode } from "../../parser/types.js";
import type { CanvasTextRun } from "../types.js";

function parseWeight(value: string | number | undefined, fallback: number): number {
  if (typeof value === "number") return value;
  if (value?.toLowerCase() === "bold") return 700;
  return Number.parseInt(value ?? "", 10) || fallback;
}

export function figmaColorToHex(c: FigmaColor): string {
  const r = Math.round((c.r ?? 0) * 255);
  const g = Math.round((c.g ?? 0) * 255);
  const b = Math.round((c.b ?? 0) * 255);
  return (
    "#" +
    [r, g, b]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

export function figmaTextRuns(node: FigmaNode, scale: number, fallbackFont = "Inter"): CanvasTextRun[] {
  const characters = node.characters || "";
  if (!characters) return [];

  const defaultFontFamily = node.style?.fontFamily || fallbackFont;
  const defaultFontSize = (node.style?.fontSize || 12) * scale;
  const defaultFontWeight = parseWeight(node.style?.fontWeight, 400);
  const defaultItalic =
    node.style?.italic ?? /italic/i.test(node.style?.fontPostScriptName ?? "");
  const defaultUnderline = node.style?.textDecoration === "UNDERLINE";
  const defaultStrike = node.style?.textDecoration === "STRIKETHROUGH";

  let defaultLineHeightPt: number | undefined;
  if (node.style?.lineHeightUnit !== "INTRINSIC_%") {
    if (
      typeof node.style?.lineHeightPx === "number" &&
      node.style.lineHeightPx > 0
    ) {
      defaultLineHeightPt = node.style.lineHeightPx * scale;
    } else if (
      typeof node.style?.lineHeightPercentFontSize === "number" &&
      node.style.lineHeightPercentFontSize > 0
    ) {
      defaultLineHeightPt =
        defaultFontSize *
        (node.style.lineHeightPercentFontSize / 100);
    }
  }

  const defaultLetterSpacingPt =
    typeof node.style?.letterSpacing === "number" &&
    node.style.letterSpacing !== 0
      ? node.style.letterSpacing * scale
      : undefined;

  // Text color from fills (or style.fills fallback in simplified fixtures)
  let defaultColor = "#000000";
  const textFills =
    node.fills && node.fills.length > 0
      ? node.fills
      : node.style?.fills;
  if (textFills && textFills.length > 0) {
    const solid = textFills.find(
      (f) => f.type === "SOLID" && f.visible !== false,
    );
    const gradient = textFills.find(
      (f) =>
        (f.type === "GRADIENT_LINEAR" || f.type === "GRADIENT_RADIAL") &&
        f.visible !== false &&
        Array.isArray(f.gradientStops) &&
        f.gradientStops.length > 0,
    );
    if (solid && solid.color) {
      defaultColor = figmaColorToHex(solid.color);
    } else if (gradient && gradient.gradientStops && gradient.gradientStops[0]?.color) {
      defaultColor = figmaColorToHex(gradient.gradientStops[0].color);
    }
  }

  const base = {
    text: characters, fontFamily: defaultFontFamily, fontSizePt: defaultFontSize,
    fontWeight: defaultFontWeight, italic: defaultItalic, underline: defaultUnderline,
    strike: defaultStrike, color: defaultColor, lineHeightPt: defaultLineHeightPt,
    letterSpacingPt: defaultLetterSpacingPt,
  };
  const ids = node.characterStyleOverrides;
  const table = node.styleOverrideTable;
  if (!ids?.length || !table) return withAutomaticSpacing([base]);

  const runs: CanvasTextRun[] = [];
  for (let start = 0; start < characters.length;) {
    const key = ids[start] ?? 0;
    let end = start + 1;
    while (end < characters.length && (ids[end] ?? 0) === key) end++;
    const run = { ...base, text: characters.slice(start, end) };
    const override = table[key];
    if (override) {
      run.fontFamily = override.fontFamily || base.fontFamily;
      run.fontWeight = parseWeight(override.fontWeight, base.fontWeight ?? 400);
      if (override.fontSize) run.fontSizePt = override.fontSize * scale;
      if (override.italic !== undefined) run.italic = override.italic;
      else if (override.fontPostScriptName) run.italic = /italic/i.test(override.fontPostScriptName);
      if (override.textDecoration !== undefined) {
        run.underline = override.textDecoration === "UNDERLINE";
        run.strike = override.textDecoration === "STRIKETHROUGH";
      }
      if (override.letterSpacing !== undefined) run.letterSpacingPt = override.letterSpacing * scale;
      if (override.lineHeightUnit === "INTRINSIC_%") run.lineHeightPt = undefined;
      else if (override.lineHeightPx && override.lineHeightPx > 0) run.lineHeightPt = override.lineHeightPx * scale;
      else if (override.lineHeightPercentFontSize && override.lineHeightPercentFontSize > 0) {
        run.lineHeightPt = run.fontSizePt * override.lineHeightPercentFontSize / 100;
      }
      const paint = override.fills?.find(p => p.type === "SOLID" && p.visible !== false);
      if (paint?.color) run.color = figmaColorToHex(paint.color);
    }
    runs.push(run);
    start = end;
  }
  return withAutomaticSpacing(runs);
}

// Word single spacing (240 units) maps to 120% in the HWPX importer.
// Use that fallback only if no styled span supplies an explicit line box.
function withAutomaticSpacing(runs: CanvasTextRun[]) {
  if (!runs.some(run => run.lineHeightPt)) {
    for (const run of runs) {
      run.lineHeightRule = "auto";
      run.lineHeightPct = 120;
    }
  }
  return runs;
}
