import type { CanvasTextRun } from "../types.js";

interface TextLine {
  start: number;
  end: number;
  height: number;
}

const eastAsian = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}]/u;

export function wordLineHeight(run: CanvasTextRun): number {
  const size = run.fontSizePt ?? 10;
  if (run.lineHeightPt && run.lineHeightRule !== "auto") {
    return run.lineHeightRule === "atLeast" ? Math.max(size * 1.2, run.lineHeightPt) : run.lineHeightPt;
  }
  return size * Math.max(100, run.lineHeightPct ?? 120) / 100;
}

/**
 * Word distributes extra exact-line space around the baseline. Hancom starts
 * the first em at the top and uses fixed spacing only between lines.
 * Approximate ascent/descent as 4:1. Auto spacing has no fixed surplus.
 */
export function wordFirstLineLeading(runs: CanvasTextRun[], firstLineLength: number): number | undefined {
  let size = 0;
  for (const run of runs) {
    if (firstLineLength <= 0) break;
    if (run.inlinePicture) return;
    if (run.text) size = Math.max(size, run.fontSizePt ?? 10);
    firstLineLength -= run.text.length;
  }
  const first = runs[0];
  if (!size || !first?.lineHeightPt || first.lineHeightRule === "auto") return;
  const height = first.lineHeightPt;
  const leading = first.lineHeightRule === "atLeast"
    ? Math.max(0, height - size * 1.1)
    : Math.max(0, height - size) * 0.8;
  return leading || undefined;
}

/** Measure flow text only. Absolute Figma text retains the geometry supplied by its frame. */
export function wordTextLines(runs: CanvasTextRun[], width: number): TextLine[] {
  const text = runs.map(r => r.text).join("");
  const lines: TextLine[] = [];
  let runIndex = 0;
  let runEnd = runs[0]?.text.length ?? 0;
  let start = 0;
  let used = 0;
  let height = 0;
  let emptyHeight = 14;
  let wordStart = 0;
  let wordWidth = 0;
  let wordHeight = 0;
  let precedingHeight = 0;
  let inWord = false;
  for (const match of text.matchAll(/\r\n|[\s\S]/gu)) {
    const ch = match[0];
    const index = match.index!;
    while (runEnd <= index && runIndex + 1 < runs.length) runEnd += runs[++runIndex].text.length;
    const run = runs[runIndex];
    const size = run.fontSizePt || 10;
    let lh = wordLineHeight(run);
    const picture = ch === "\uFFFC" ? run.inlinePicture : undefined;
    if (picture && run.lineHeightRule !== "exact") {
      lh = Math.max(lh, picture.heightPt + Math.max(0, lh - size));
    }
    if (ch === "\n" || ch === "\r" || ch === "\r\n") {
      lines.push({ start, end: index, height: height || lh });
      start = index + ch.length;
      used = height = 0;
      inWord = false;
      emptyHeight = lh;
      continue;
    }
    const wide = eastAsian.test(ch);
    const space = /^\s$/u.test(ch);
    const word = !wide && !space && /[\p{L}\p{M}\p{N}]/u.test(ch);
    const advance = picture?.widthPt ?? (/^\p{M}$/u.test(ch) ? 0 : Math.max(0, size * (wide ? 1.02 : 0.56) + (run.letterSpacingPt ?? 0)));
    if (!word || !inWord) {
      wordStart = index;
      wordWidth = wordHeight = 0;
      precedingHeight = height;
    }
    if (!space && used + advance > width && index > start) {
      const breakAtWord = word && wordStart > start && wordWidth + advance <= width;
      const end = breakAtWord ? wordStart : index;
      lines.push({ start, end, height: breakAtWord ? precedingHeight : height });
      start = end;
      used = breakAtWord ? wordWidth : 0;
      height = breakAtWord ? wordHeight : 0;
    }
    used += advance;
    height = Math.max(height, lh);
    wordWidth += advance;
    wordHeight = Math.max(wordHeight, lh);
    inWord = word;
  }
  lines.push({ start, end: text.length, height: height || emptyHeight });
  return lines;
}

export function wordTextHeight(lines: { height: number }[]): number {
  return lines.reduce((total, line) => total + line.height, 0);
}

/** A two- or three-line paragraph cannot leave two lines on both pages. */
export function wordMinimumHeight(
  lines: { height: number }[], fullHeight: number, style: { keepLines?: boolean; widowControl?: boolean }
) {
  if (style.keepLines) {
    const height = wordTextHeight(lines);
    if (height <= fullHeight) return height;
  }
  const count = style.widowControl === false ? 1 : lines.length <= 3 ? lines.length : 2;
  return wordTextHeight(lines.slice(0, count));
}

/** Paginate measured rows before deciding how to represent their content. */
export function* wordLinePages(lines: { height: number }[], firstHeight: number, fullHeight: number, widowControl: boolean) {
  let first = 0;
  while (first < lines.length) {
    const available = first === 0 ? firstHeight : fullHeight;
    let end = first;
    let height = 0;
    do {
      height += lines[end++].height;
    } while (end < lines.length && height + lines[end].height <= available);
    if (widowControl && end - first > 2 && end === lines.length - 1 &&
        lines[end - 1].height + lines[end].height <= fullHeight) {
      height -= lines[--end].height;
    }
    yield { first, end, height };
    first = end;
  }
}

/** Slices retain the source run formatting. A page boundary consumes any hard break at that boundary. */
export function* wordTextPages(runs: CanvasTextRun[], lines: TextLine[], firstHeight: number, fullHeight: number, widowControl: boolean) {
  let runIndex = 0;
  let runStart = 0;
  for (const { first, end, height } of wordLinePages(lines, firstHeight, fullHeight, widowControl)) {
    const from = lines[first].start;
    const to = lines[end - 1].end;
    const slice: CanvasTextRun[] = [];
    while (runIndex < runs.length && runStart < to) {
      const run = runs[runIndex];
      const runEnd = runStart + run.text.length;
      if (runEnd > from) slice.push({ ...run, text: run.text.slice(Math.max(0, from - runStart), to - runStart) });
      if (runEnd > to) break;
      runStart = runEnd;
      runIndex++;
    }
    yield { runs: slice, height, firstLineLeadingPt: wordFirstLineLeading(slice, lines[first].end - from) };
  }
}
