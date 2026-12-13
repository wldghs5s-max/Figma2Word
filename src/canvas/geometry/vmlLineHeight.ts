import { hwpuToPt, ptToHwpu, ptToTwip, twipToPt, type CanvasTextRun } from "../types.js";

// Figma specifies a fixed line box. Word needs a minimum for tight lines
// and stores either rule in whole twips. Preserve only the information lost.
export function lineHeightSuffix(height: number, rule: "exact" | "atLeast"): string {
  const units = ptToHwpu(height);
  const twips = ptToTwip(height);
  if (!(units > 0 && units < 1_000_000 && twips > 0) || ptToTwip(hwpuToPt(units)) !== twips) return "";
  if (rule === "exact" && units === twips * 5) return "";
  return `_lh${rule === "exact" ? "e" : "m"}${units}`;
}

export function readLineHeightHint(id: string) {
  const match = id.match(/^(s_\d+_\d+)_lh([em])([1-9]\d{0,5})(?=_|$)/);
  if (!match) return;
  const height = hwpuToPt(Number(match[3]));
  const rule: "exact" | "atLeast" = match[2] === "e" ? "exact" : "atLeast";
  if (!lineHeightSuffix(height, rule)) return;
  return {
    shapeId: match[1] + id.slice(match[0].length),
    // An explicit change or deletion in Word takes precedence.
    restore(spacing: Pick<CanvasTextRun, "lineHeightPt" | "lineHeightRule">) {
      if (spacing.lineHeightRule === rule && spacing.lineHeightPt === twipToPt(ptToTwip(height))) {
        return { lineHeightPt: height, lineHeightRule: "exact" as const, wordLineHeight: { heightPt: height, rule } };
      }
    },
  };
}
