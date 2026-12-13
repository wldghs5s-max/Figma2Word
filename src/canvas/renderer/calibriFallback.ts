import type { CanvasParagraphIndent, CanvasTextRun } from "../types.js";

// Viewer resolves one substitute per face, even across duplicate font IDs.
// Gill Sans is close to Calibri in prose, but capitals can reflow a whole
// line. Check the space for each capitalized span, including split runs.
export class CalibriFallback {
  private balance = 0;
  private overflow = false;

  /** The substitute is shared by the whole document. Check only
   * this paragraph's overflow, independently of the prose count. */
  static changesWithWidth(runs: CanvasTextRun[], narrow: number, wide: number, indent?: CanvasParagraphIndent) {
    if (narrow >= wide) return false;
    const original = new CalibriFallback();
    original.observe(runs, narrow, indent);
    if (!original.overflow) return false;
    const expanded = new CalibriFallback();
    expanded.observe(runs, wide, indent);
    return !expanded.overflow;
  }

  get enabled() {
    return !this.overflow && this.balance > 0;
  }

  observe(runs: CanvasTextRun[], widthPt: number, indent?: CanvasParagraphIndent) {
    if (this.overflow) return;
    // Use the narrower of the first and continuation lines.
    const available = widthPt - (indent ? indent.leftPt + indent.rightPt + Math.abs(indent.firstLinePt) : 0);
    let span = 0;
    for (const run of runs) {
      if (span && run.inlinePicture) {
        span += run.inlinePicture.widthPt;
        if (span > available) this.overflow = true;
      }
      if (!/^calibri$/i.test(run.fontFamily?.trim() ?? "")) {
        if (run.text) span = 0;
        continue;
      }
      const size = run.fontSizePt ?? 10;
      for (const ch of run.text) {
        if (ch >= "A" && ch <= "Z") {
          this.balance--;
          span += size * gillCapitalWidths[ch.charCodeAt(0) - 65] / 2048;
        } else if (ch === " " && span) {
          span += size * 569 / 2048;
        } else {
          if (/[a-z0-9]/.test(ch)) this.balance++;
          span = 0;
        }
        if (span) span += run.letterSpacingPt ?? 0;
        if (span > available) this.overflow = true;
      }
    }
  }
}

// Horizontal advances A–Z, in 2048 design units per em.
const gillCapitalWidths = [
  1366, 1153, 1450, 1536, 1024, 961, 1516, 1493, 512, 512, 1343, 1004, 1599,
  1599, 1686, 1044, 1686, 1237, 938, 1237, 1450, 1237, 2134, 1450, 1237, 1323,
];
