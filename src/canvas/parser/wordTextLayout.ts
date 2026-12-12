import type { CanvasCellParagraph, CanvasTextRun } from "../types.js";
import { hangulFont, scriptFontRuns, usesWordHangulFallback, wordFontMetrics } from "../utils/scriptFonts.js";

interface PageLine {
  height: number;
  extraAfterPt?: number;
}

interface TextLine extends PageLine {
  start: number;
  end: number;
  wrapInsetPt?: number;
  breakBeforePicture?: boolean;
  auto?: { size: number; spacingPct: number; leadingPt: number; hardStart: boolean };
}

const eastAsian = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}]/u;

// Group characters by horizontal advance. Use the same measurements for
// body, cell and picture-adjacent text without depending on host font APIs.
function advances(groups: Record<number, string>, unitsPerEm = 1000) {
  const map = new Map<string, number>();
  for (const [width, chars] of Object.entries(groups)) {
    for (const ch of chars) map.set(ch, Number(width) / unitsPerEm);
  }
  return map;
}

const sans = advances({
  190: "'", 222: "ijl", 278: "ftI .,:;![]/", 333: "r()-", 500: "cksvxyzJ",
  556: "abdeghnopquL0123456789?", 611: "FTZ", 667: "ABEKPSVXY", 722: "wCDHNRU", 778: "GOQ", 833: "mM", 944: "W",
});
const sansBold = advances({
  238: "'", 278: "ijlI .,/", 333: "ft:;!()[]-", 389: "r", 500: "z", 556: "aceksvxyJ0123456789",
  611: "bdghnopquFLTZ?", 667: "EPSVXY", 722: "ABCDHKNRU", 778: "wGOQ", 833: "M", 889: "m", 944: "W",
});
const serif = advances({
  180: "'", 250: " .,", 278: "ijlt:;/", 333: "frI!()[]-", 389: "sJ", 444: "acez?", 500: "bdghknopquvxy0123456789",
  556: "FPS", 611: "ELTZ", 667: "BCR", 722: "wADGHKNOQUVXY", 778: "m", 889: "M", 944: "W",
});
const serifBold = advances({
  250: " .,", 278: "il/'", 333: "fjt:;!()[]-", 389: "sI", 444: "cerz", 500: "agovxyJ0123456789?",
  556: "bdhknpquS", 611: "FP", 667: "BELTZ", 722: "wACDNRUVXY", 778: "GHKOQ", 833: "m", 944: "M", 1000: "W",
});

// Calibri horizontal advances for printable ASCII in native design units.
const calibri = advances({
  452: "'", 463: " ", 470: "il", 490: "j", 511: ",", 516: "I", 517: ".", 548: ":;", 596: "`", 621: "()",
  625: "f", 627: "-", 628: "[]", 644: "{}", 653: "J", 667: "!", 686: "t", 714: "r", 791: "/\\", 801: "s",
  809: "z", 821: "\"", 861: "L", 866: "c", 887: "x", 925: "v", 927: "y", 931: "k", 941: "FS", 943: "|",
  949: "?", 959: "Z", 964: "g", 981: "a", 998: "TY", 1000: "E", 1019: "e", 1020: "#*+<=>^_~",
  1038: "$0123456789", 1058: "P", 1063: "X", 1064: "K", 1076: "bdhnpqu", 1080: "o", 1092: "C", 1112: "R",
  1114: "B", 1162: "V", 1185: "A", 1260: "D", 1276: "H", 1292: "G", 1314: "U", 1322: "N", 1356: "O", 1378: "Q",
  1397: "&", 1464: "%w", 1636: "m", 1751: "M", 1822: "W", 1831: "@",
}, 2048);
const calibriBold = advances({
  463: " ", 478: "'", 503: "il", 523: "j", 528: ",", 546: "I", 547: ".", 565: ":;", 615: "`", 627: "-",
  638: "()", 648: "f", 665: "[]", 667: "!", 678: "J", 704: "{}", 710: "t", 728: "r", 814: "z", 817: "s",
  857: "c", 866: "L", 880: "/\\", 898: "\"", 940: "F", 941: "x", 949: "?", 968: "S", 969: "v", 970: "y",
  971: "g", 973: "|", 979: "Z", 983: "k", 999: "E", 1011: "a", 1014: "T", 1020: "#*+<=>^_~", 1031: "e",
  1038: "$0123456789", 1064: "Y", 1084: "C", 1090: "P", 1099: "bdhnpqu", 1101: "o", 1120: "K", 1128: "X",
  1148: "B", 1153: "R", 1211: "V", 1241: "A", 1291: "D", 1292: "H", 1305: "G", 1337: "U", 1349: "N", 1385: "O",
  1405: "Q", 1443: "&", 1493: "%", 1526: "w", 1666: "m", 1790: "M", 1840: "@", 1856: "W",
}, 2048);

// Courier New uses 1229 design units per 2048-unit em. Even a fraction of a point
// changes which word fits at the right edge of a paragraph or cell.
const courierNew = 1229 / 2048;

function latinAdvances(run: CanvasTextRun): number | Map<string, number> | undefined {
  const bold = (run.fontWeight ?? 400) >= 600;
  switch (run.fontFamily?.trim().toLowerCase()) {
    case "arial": case "helvetica": return bold ? sansBold : sans;
    case "times new roman": case "times": return bold ? serifBold : serif;
    case "calibri": return bold ? calibriBold : calibri;
    case "courier new": return courierNew;
    case "courier": return 0.6;
  }
}

function runAdvances(run: CanvasTextRun) {
  const latin = latinAdvances(run);
  // Calibri's ASCII advances don't describe the fallback face used for CJK.
  const wide = latin && latin !== calibri && latin !== calibriBold ? 1 : 1.02;
  const hangul = hangulFont(run.eastAsiaFontFamily ?? run.fontFamily)?.advance ?? wide;
  // U+0020 follows the ASCII slot even beside Korean text.
  const space = latin ? undefined : hangulFont(run.fontFamily)?.space;
  return { latin, wide, hangul, space };
}

function advancePt(ch: string, run: CanvasTextRun, widths: ReturnType<typeof runAdvances>, wide: boolean) {
  if (/^\p{M}$/u.test(ch)) return 0;
  const em = wide ? (/[가-힣]/u.test(ch) ? widths.hangul : widths.wide)
    : ch === " " && widths.space ? widths.space
    : typeof widths.latin === "number" ? widths.latin : widths.latin?.get(ch) ?? 0.56;
  return Math.max(0, (run.fontSizePt || 10) * em + (run.letterSpacingPt ?? 0));
}

/** Trailing spaces stay in the text but do not consume the right edge of a wrapped line. */
export function wordTextWidth(runs: CanvasTextRun[], trimEnd = false) {
  let width = 0, visible = 0;
  for (const run of scriptFontRuns(runs)) {
    const widths = runAdvances(run);
    let remaining = run.text.length;
    for (const ch of run.text) {
      remaining -= ch.length;
      width += !remaining && ch === " " && run.listTabWidthPt ? run.listTabWidthPt : advancePt(ch, run, widths, eastAsian.test(ch));
      if (trimEnd && !/\s/u.test(ch)) visible = width;
    }
  }
  return trimEnd ? visible : width;
}

export function wordLineHeight(run: CanvasTextRun): number {
  const size = run.fontSizePt ?? 10;
  if (run.lineHeightPt && run.lineHeightRule !== "auto") {
    return run.lineHeightRule === "atLeast" ? Math.max(size * 1.2, run.lineHeightPt) : run.lineHeightPt;
  }
  return size * (run.lineHeightPct && run.lineHeightPct > 0 ? run.lineHeightPct : 120) / 100;
}

// A soft wrap stays editable as one paragraph. If the script changes
// between visual lines, preserve the distance from the first to last em.
function flowSpacing(lines: TextLine[]) {
  const percentages: number[] = [];
  for (let i = 0; i < lines.length;) {
    const first = lines[i].auto!;
    let last = i, distance = 0, ems = 0, mixed = false;
    while (last + 1 < lines.length && !lines[last + 1].auto!.hardStart) {
      ems += lines[last].auto!.size;
      distance += lines[last++].height;
      mixed ||= lines[last].auto!.spacingPct !== first.spacingPct || lines[last].auto!.size !== first.size;
    }
    // A manual break may move the following baseline when its font size
    // changes. For a soft wrap, keep a single rule for the editable text.
    const next = lines[last + 1]?.auto;
    const throughBreak = next && next.size !== lines[last].auto!.size;
    if (throughBreak) {
      ems += lines[last].auto!.size;
      distance += lines[last].height;
    }
    distance += (throughBreak ? next : lines[last].auto!).leadingPt - first.leadingPt;
    percentages.push(mixed || throughBreak ? Math.max(1, Math.round(100 * distance / ems)) : first.spacingPct);
    i = last + 1;
  }
  return percentages;
}

// The horizontal header heights of Arial and Times New Roman agree,
// but the descents differ. Include their gaps on the ascent side.
const arialLine = lineMetrics(2355 / 2048, 434 / 2048);
const timesLine = lineMetrics(2355 / 2048, 443 / 2048);
const courierLine = lineMetrics(2320 / 2048, 615 / 2048);
const calibriLine = lineMetrics(2500 / 2048, 550 / 2048);
// Mac Word uses a taller pitch than the system Helvetica horizontal header.
// Keep the measured single spacing and the face's original descent.
const helveticaLine = lineMetrics(1.21, 471 / 2048);
const hangulFallback = lineMetrics(1.3, 0.3, 0.2);

function lineMetrics(pitch: number, descent: number, leading = (pitch - 1) / 2) {
  return { pitch, descent, leading };
}

function latinLine(face?: string) {
  switch (face?.trim().toLowerCase()) {
    case "arial": return arialLine;
    case "times new roman": return timesLine;
    case "courier new": return courierLine;
    case "calibri": return calibriLine;
    case "helvetica": return helveticaLine;
  }
}

function runLineMetrics(run: CanvasTextRun, empty: boolean, useLatin: boolean) {
  const face = run.eastAsiaFontFamily ?? run.fontFamily;
  const hangul = !empty && /\p{Script=Hangul}/u.test(run.text);
  const east = hangul ? wordFontMetrics(face) : undefined;
  // Word can save punctuation and its following space separately from
  // the Hangul it follows. ASCII punctuation uses the same face as spaces.
  const western = empty || /^[\s.,;:!?'"()\[\]\/-]+$/u.test(run.text) || /[\p{Script=Latin}0-9]/u.test(run.text);
  const west = western ? wordFontMetrics(run.fontFamily) : undefined;
  const font = !east || (west && west.lineEm > east.lineEm) ? west : east;
  if (font) {
    // The measured pitch is consistent with half the extra 30% on each side.
    return lineMetrics(1.3 * font.lineEm, font.descentEm + 0.15 * font.lineEm);
  }
  if (hangul && usesWordHangulFallback(face)) return hangulFallback;
  if (useLatin && (empty || /^[\p{Script=Latin}\p{M}\x20-\x7e\t]+$/u.test(run.text))) return latinLine(run.fontFamily);
}

function autoLineBox(runs: CanvasTextRun[], empty: boolean, target: "cell" | "flow") {
  const size = runs.reduce((max, run) => Math.max(max, run.fontSizePt ?? 10), 0);
  const mixed = runs.some(run => (run.fontSizePt ?? 10) !== size);
  let ascent = 0, descent = 0, leading = 0, pitch = 0, unmeasured = 0;
  for (const run of runs) {
    const pt = run.fontSizePt ?? 10;
    // Retain the cell default for unmeasured, uniform Latin rows.
    const metrics = runLineMetrics(run, empty, mixed || target === "flow");
    if (!metrics) {
      unmeasured = Math.max(unmeasured, pt * 1.2);
      continue;
    }
    // A large Latin run can supply the ascent while a smaller Korean
    // run reaches further below the same baseline.
    ascent = Math.max(ascent, pt * (metrics.pitch - metrics.descent));
    // Hancom starts the largest em at the top. Express each run's
    // leading relative to that em using the same 4:1 baseline as fixed lines.
    leading = Math.max(leading, pt * metrics.leading - 0.8 * (size - pt));
    descent = Math.max(descent, pt * metrics.descent);
    pitch = Math.max(pitch, pt * metrics.pitch);
  }
  const natural = mixed ? Math.max(ascent + descent, unmeasured) : pitch || unmeasured;
  return { size, natural, leading, measured: pitch > 0, ascent, descent, unmeasured };
}

// Viewer advances these syllables by about 0.97em. An extra glyph
// can change which line holds an image or the largest text.
export function matchHangulAdvance(runs: CanvasTextRun[], includeSpaces = false) {
  const eligible = (run: CanvasTextRun) => !run.inlinePicture &&
    hangulFont(run.eastAsiaFontFamily ?? run.fontFamily)?.face === "맑은 고딕";
  for (let i = 0; i < runs.length;) {
    if (!eligible(runs[i])) {
      i++;
      continue;
    }
    const start = i++;
    // Word may split a phrase into several runs when saving the box.
    // Estimate the width once per continuous span on each side of a picture.
    while (includeSpaces && i < runs.length && eligible(runs[i]) && runs[i].fontSizePt === runs[start].fontSizePt) i++;
    const span = runs.slice(start, i);
    const text = span.map(r => r.text).join("");
    const count = text.match(/[가-힣]/gu)?.length;
    if (!count) continue;
    // With pictures or syllable breaks, Viewer loses about 0.05em per space
    // between Korean words. Share that width across the syllables.
    const spaces = includeSpaces ? text.match(/[가-힣] (?=[가-힣])/gu)?.length ?? 0 : 0;
    const ratio = 103 + Math.min(2, Math.round(5 * spaces / count));
    for (const run of span) if (/[가-힣]/u.test(run.text)) run.hwpxHangulRatioPct = ratio;
  }
}

/** Body runs already contain the object marker. Use the same one-character
 * representation for cells and text boxes before slicing at the wrap points.
 * A picture's inherited font size does not contribute to the text ascent. */
function pictureRowSizes(runs: CanvasTextRun[], lines: TextLine[], size: number, mixed: boolean) {
  const take = wordRunSlicer(runs.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" } : r));
  const sizes: { picture: number; font: number }[] = [];
  for (const line of lines) {
    let picture = 0, font = 0;
    for (const run of take(line.start, line.end)) {
      if (run.inlinePicture) picture = Math.max(picture, run.inlinePicture.heightPt);
      else if (run.text) font = Math.max(font, run.fontSizePt ?? 10);
    }
    // A uniform paragraph supplies a known pitch for a small icon alone.
    if (!font && (mixed || picture > size)) return;
    sizes.push({ picture, font: font || size });
  }
  return sizes;
}

interface PictureLine {
  breakBeforePicture?: boolean;
  picture: number;
  font: number;
  leading: number;
  extraAfterPt: number;
  em: number;
  heightPt: number;
  baseline: number;
}

function pictureSpacing(lines: PictureLine[], pct: number, lift: number) {
  const first = lines[0], last = lines.at(-1)!;
  let picture = 0, totalHeightPt = 0, ems = 0, tall = false;
  for (const line of lines) {
    picture = Math.max(picture, line.picture);
    tall ||= line.picture > line.font;
    totalHeightPt += line.heightPt;
    ems += line.em;
  }
  // The character offset applies to the whole editable paragraph on this
  // page. Resolve the two ends in their own font sizes after pagination.
  const compact = Math.max(0, 120 - pct);
  const inset = (line: PictureLine) => {
    if (line.picture || (picture && !tall)) return Math.max(0, line.baseline - line.em);
    const shift = Math.min(line.font, Math.max(0, 0.15 * picture - compact * line.font / 100));
    return line.leading - shift;
  };
  const firstLeadingPt = Math.max(0, inset(first));
  // On the last line Word raises the picture with the compressed
  // baseline. Viewer already raises the glyphs via their character style.
  // Split the remaining error between the text and picture tops.
  const tail = inset(last) - (lines.length > 1 && last.picture > last.font ? lift / 2 : 0);
  const lastTrailingPt = last.heightPt - tail - last.em;
  if (lines.length === 1) return {
    spacingPct: [Math.max(1, Math.round(last.heightPt * 100 / last.em))],
    totalHeightPt, firstLeadingPt, lastTrailingPt,
  };
  const distance = totalHeightPt - last.heightPt + tail - firstLeadingPt;
  const beforeLast = ems - last.em;
  // One percentage is exact for two lines. With more lines it would
  // multiply the picture height too. Share the remaining space equally
  // across the gaps between consecutive em boxes instead.
  const gap = (distance - beforeLast) / (lines.length - 1);
  const gapPt = tall && lines.length > 2 && gap >= 0.01 ? gap : undefined;
  const percent = Math.max(1, Math.round(distance * 100 / beforeLast));
  let shift = 0;
  if (picture && lines.length > 2 && lines.some(line => line.font !== first.font)) {
    // With different font sizes the middle of a paragraph can drift even
    // when both ends fit. Center the largest deviations within the existing
    // padding, leaving the line spacing, box height and words intact.
    let error = -firstLeadingPt, min = 0, max = 0;
    for (const line of lines) {
      const delta = error + inset(line);
      min = Math.min(min, delta);
      max = Math.max(max, delta);
      error += line.heightPt - (gapPt === undefined ? line.em * percent / 100 : line.em + gapPt);
    }
    shift = Math.max(-firstLeadingPt, Math.min(lastTrailingPt, (min + max) / 2));
  }
  return {
    spacingPct: [percent], gapPt, totalHeightPt,
    // This setting affects every word in the editable paragraph. Use it
    // only for a single wrap within the page, never across a page boundary.
    breakBeforePicture: lines.length === 2 ? first.breakBeforePicture : undefined,
    firstLeadingPt: firstLeadingPt + shift, lastTrailingPt: lastTrailingPt - shift,
  };
}

/** An inline drawing sits on the text baseline. A Word line multiple
 * scales the text pitch, but not the part of the drawing above the font. */
export function wordPictureLine(runs: CanvasTextRun[], picturePt: number, pct: number, lines?: TextLine[]) {
  const count = lines?.length ?? 1;
  const text = scriptFontRuns(runs.filter(r => !r.inlinePicture && r.text));
  if (!text.length || !picturePt) return;
  const { size, ascent, descent, leading, unmeasured } = autoLineBox(text, false, "flow");
  if (!ascent || unmeasured) return;
  const pitch = ascent + descent;
  const extra = pitch * (pct / 120 - 1);
  let sizes = [{ picture: picturePt, font: size }];
  if (lines && count > 1) {
    const mixed = text.some(r => (r.fontSizePt ?? 10) !== size);
    // A compressed picture line can still hold its original drawing if
    // the descent absorbs the reduction and ordinary lines fit the em.
    if (pct < 120 && (mixed || picturePt <= size || descent + extra < 0 || pitch + extra < size)) return;
    for (const run of text) {
      if (/[\r\n]/.test(run.text)) return;
      const font = runLineMetrics(run, false, true);
      // Scale each line only when the measured font ratios agree.
      if (!font || Math.abs(size * font.pitch - pitch) > 1e-6 || Math.abs(size * font.descent - descent) > 1e-6) return;
    }
    const rows = pictureRowSizes(runs, lines, size, mixed);
    if (!rows) return;
    // A drawing inside the em but above the ascent has no distinct taller em in Viewer.
    // Keep a uniform paragraph's existing tallest-picture rule even if
    // it also contains a smaller icon on another line.
    if (mixed ? rows.some(r => r.picture <= r.font && r.picture > ascent * (r.font / size))
      : picturePt <= size && picturePt > ascent) return;
    sizes = rows;
    matchHangulAdvance(runs, true);
  }
  // The multiple applies to the height of this line's text. A drawing
  // adds only the part above that line's ascent, without being scaled.
  const lift = Math.max(0, -extra) * 0.8;
  const boxes = sizes.map(({ picture, font }, index) => {
    const scale = font / size;
    return {
      picture, font, em: Math.max(font, picture), breakBeforePicture: lines?.[index].breakBeforePicture,
      heightPt: Math.max(picture, Math.max(ascent * scale, picture) + descent * scale + extra * scale),
      baseline: Math.max(picture, (ascent - lift) * scale),
      leading: Math.max(0, leading - lift) * scale, extraAfterPt: Math.max(0, extra) * scale,
    };
  });
  const spacing = (rows: PictureLine[]) => pictureSpacing(rows, pct, lift);
  const autoLines = { count, heightPt: boxes[count - 1].heightPt, metrics: spacing(boxes) };
  const pageMetrics = (start: number, end: number) => start === 0 && end === count
    ? autoLines.metrics : spacing(boxes.slice(start, end));
  return { boxes, autoLines, pageMetrics };
}

/** In Word the measured Korean faces use approximately 1.30 times their
 * horizontal font header height for single spacing. Keep Word's own multiple
 * intact and translate to percentages of the em only for HWPX. Apply the
 * heights to the visual lines before widow control and page splitting. */
export function measureWordAutoLines(
  runs: CanvasTextRun[], lines: TextLine[], pct: number, target: "cell" | "flow", breakHangulWords = false
): CanvasCellParagraph["autoLines"] {
  if (!runs.length) return;
  if (runs.some(r => r.inlinePicture)) {
    const picture = runs.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0);
    return wordPictureLine(runs, picture, pct, lines)?.autoLines;
  }
  const uniform = runs.every(r => r.fontSizePt === runs[0].fontSizePt) &&
    lines.every(line => line.height === lines[0].height);
  const fallback = uniform && pct > 120 ? { count: lines.length, heightPt: lines[0].height } : undefined;
  const known = runs.some(r => wordFontMetrics(r.fontFamily) || wordFontMetrics(r.eastAsiaFontFamily) ||
    wordFontMetrics(r.highAnsiFontFamily) ||
    ((target === "flow" || !uniform) && (latinLine(r.fontFamily) || latinLine(r.highAnsiFontFamily))) ||
    (usesWordHangulFallback(r.eastAsiaFontFamily ?? r.fontFamily) && /\p{Script=Hangul}/u.test(r.text)));
  if (!known) return fallback;
  const spans = scriptFontRuns(runs);
  const text = spans.map(r => r.text).join("");
  const take = wordRunSlicer(spans);
  const measurements: TextLine[] = [];
  let firstLeadingPt = 0, lastTrailingPt = 0, totalHeightPt = 0, heightPt = 0;
  let measured = false;
  for (const { start, end } of lines) {
    // An empty manual line uses the size and Latin face of its break.
    const empty = start === end;
    const lineRuns = empty ? [take(start, start + 1)[0] ?? spans.at(-1)!] : take(start, end);
    const box = autoLineBox(lineRuns, empty, target);
    const { size, natural } = box;
    if (!size || !natural) return fallback;
    const percent = Math.max(1, Math.round(pct * (natural / size / 1.2)));
    const hardStart = !start || /[\r\n]/.test(text[start - 1]);
    heightPt = natural * pct / 120;
    // Compact Word lines move the baseline up with the reduced ascent.
    // Expanded lines keep the original baseline and add space below.
    const leading = Math.max(0, box.leading - 0.8 * Math.max(0, natural - heightPt));
    if (!start) firstLeadingPt = leading;
    measurements.push({
      start, end, height: heightPt, auto: { size, spacingPct: percent, leadingPt: leading, hardStart },
      extraAfterPt: Math.max(0, heightPt - natural),
    });
    totalHeightPt += heightPt;
    lastTrailingPt = heightPt - (box.measured ? size + leading : 1.2 * size);
    measured ||= box.measured;
  }
  if (!measured) return fallback;
  if ((breakHangulWords || !uniform) && measurements.some(line => !line.auto!.hardStart)) {
    matchHangulAdvance(runs, breakHangulWords);
  }
  if (target === "flow") lines.forEach((line, i) => Object.assign(line, measurements[i]));
  const percentages = flowSpacing(measurements);
  return { count: lines.length, heightPt,
    metrics: { spacingPct: percentages, totalHeightPt, firstLeadingPt, lastTrailingPt } };
}

/** An inline picture ends at the baseline and may be taller than the ordinary text ascent. */
export function wordInlineBaseline(height: number, tallest: number) {
  return Math.max(tallest, height * 0.8);
}

/**
 * Word distributes extra exact-line space around the baseline. Hancom starts
 * the first em at the top and uses fixed spacing only between lines.
 * Approximate ascent/descent as 4:1. Auto spacing has no fixed surplus.
 */
export function wordFirstLineLeading(runs: CanvasTextRun[], firstLineLength: number): number | undefined {
  let size = 0, pictureHeight = 0;
  for (const run of runs) {
    if (firstLineLength <= 0) break;
    if (run.inlinePicture) pictureHeight = Math.max(pictureHeight, run.inlinePicture.heightPt);
    else if (run.text) size = Math.max(size, run.fontSizePt ?? 10);
    firstLineLength -= run.text.length;
  }
  const first = runs[0];
  if (!first?.lineHeightPt || first.lineHeightRule === "auto") return;
  const height = first.lineHeightPt;
  if (pictureHeight) {
    if (first.lineHeightRule !== "exact") return;
    const tallest = Math.max(size, pictureHeight);
    return wordInlineBaseline(height, tallest) - tallest || undefined;
  }
  if (!size) return;
  const leading = first.lineHeightRule === "atLeast"
    ? Math.max(0, height - size * 1.1)
    : Math.max(0, height - size) * 0.8;
  return leading || undefined;
}

/** Measure flow text only. Absolute Figma text retains the geometry supplied by its frame. */
export function wordTextLines(source: CanvasTextRun[], width: number, firstWidth = width, breakHangulWords = false): TextLine[] {
  const runs = scriptFontRuns(source);
  const text = runs.map(r => r.text).join("");
  const lines: TextLine[] = [];
  let runIndex = 0;
  if (!runs.length) return [{ start: 0, end: 0, height: 14 }];
  let widths = runAdvances(runs[0]);
  let runEnd = runs[0]?.text.length ?? 0;
  let start = 0;
  let used = 0;
  let height = 0;
  let emptyHeight = 14;
  let wordStart = 0;
  let wordWidth = 0;
  let rounding = 0;
  let wordRounding = 0;
  let wordHeight = 0;
  let precedingHeight = 0;
  let inWord = false, inHangul = false;
  // A font or color change can split one Korean word across several runs.
  // Look ahead only on overflow, using the remaining runs' actual advances.
  const take = wordRunSlicer(runs);
  const fitsHangulWord = (from: number, occupied: number) => {
    let end = from;
    while (end < text.length && /[가-힣]/u.test(text[end])) end++;
    return end === from || occupied + wordTextWidth(take(from, end)) <= width + 1e-6;
  };
  for (const match of text.matchAll(/\r\n|[\s\S]/gu)) {
    const ch = match[0];
    const index = match.index!;
    while (runEnd <= index && runIndex + 1 < runs.length) {
      runEnd += runs[++runIndex].text.length;
      widths = runAdvances(runs[runIndex]);
    }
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
      used = height = rounding = 0;
      inWord = false;
      emptyHeight = lh;
      continue;
    }
    const wide = eastAsian.test(ch);
    const space = /^\s$/u.test(ch);
    const hangul = wide && !breakHangulWords && /[가-힣]/u.test(ch);
    const word = hangul || (!wide && !space && /[\p{L}\p{M}\p{N}]/u.test(ch));
    const tab = ch === " " && index + ch.length === runEnd ? run.listTabWidthPt : undefined;
    const advance = tab ?? picture?.widthPt ?? advancePt(ch, run, widths, wide);
    const loss = widths.latin === courierNew && !wide && !picture && !tab && advance > 0
      ? size * (courierNew - 0.6) : 0;
    if (!word || !inWord || hangul !== inHangul) {
      wordStart = index;
      wordWidth = wordHeight = wordRounding = 0;
      precedingHeight = height;
    }
    const limit = lines.length ? width : firstWidth;
    if (!space && used + advance > limit + 1e-6 && index > start) {
      // Keep a space-delimited Korean word together if it fits the next
      // measure. A longer word still needs syllable breaks to make progress.
      const breakAtWord = word && wordStart > start && wordWidth + advance <= width + 1e-6 &&
        (!hangul || (text[wordStart - 1] === " " && fitsHangulWord(index + 1, wordWidth + advance)));
      const end = breakAtWord ? wordStart : index;
      const line: TextLine = { start, end, height: breakAtWord ? precedingHeight : height };
      if (picture && /[가-힣]/u.test(text[index - 1])) line.breakBeforePicture = true;
      // Viewer rounds the advance to 0.6 em. Reserve only the smallest HWPUNIT
      // inset needed when that rounding would put the overflow glyph back on this line.
      const spare = limit - (used + advance - rounding - loss);
      if (spare >= -1e-6) {
        const next = text.slice(index + ch.length, index + ch.length + 2);
        // A word that still overflows on the next glyph moves as a unit in both applications.
        if (!breakAtWord || !/^[\p{L}\p{M}\p{N}]/u.test(next)) {
          line.wrapInsetPt = (Math.floor(spare * 100 + 1e-6) + 1) / 100;
        }
      }
      lines.push(line);
      start = end;
      used = breakAtWord ? wordWidth : 0;
      rounding = breakAtWord ? wordRounding : 0;
      height = breakAtWord ? wordHeight : 0;
    }
    used += advance;
    rounding += loss;
    wordRounding += loss;
    height = Math.max(height, lh);
    wordWidth += advance;
    wordHeight = Math.max(wordHeight, lh);
    inWord = word;
    inHangul = hangul;
  }
  lines.push({ start, end: text.length, height: height || emptyHeight });
  return lines;
}

export function wordTextHeight(lines: { height: number }[]): number {
  return lines.reduce((total, line) => total + line.height, 0);
}

// The extra part of a line multiple advances the following line, but
// doesn't have to fit below the last glyph on a Word page.
function fitHeight(lines: PageLine[]) {
  return wordTextHeight(lines) - (lines.at(-1)?.extraAfterPt ?? 0);
}

/** A two- or three-line paragraph cannot leave two lines on both pages. */
export function wordMinimumHeight(
  lines: PageLine[], fullHeight: number, style: { keepLines?: boolean; widowControl?: boolean }
) {
  if (style.keepLines) {
    const height = fitHeight(lines);
    if (height <= fullHeight) return height;
  }
  const count = style.widowControl === false ? 1 : lines.length <= 3 ? lines.length : 2;
  return fitHeight(lines.slice(0, count));
}

/** Paginate measured rows before deciding how to represent their content. */
export function* wordLinePages(lines: PageLine[], firstHeight: number, fullHeight: number, widowControl: boolean) {
  let first = 0;
  while (first < lines.length) {
    const available = first === 0 ? firstHeight : fullHeight;
    let end = first;
    let height = 0;
    do {
      height += lines[end++].height;
    } while (end < lines.length && height + lines[end].height - (lines[end].extraAfterPt ?? 0) <= available);
    if (widowControl && end - first > 2 && end === lines.length - 1 &&
        fitHeight(lines.slice(end - 1, end + 1)) <= fullHeight) {
      height -= lines[--end].height;
    }
    yield { first, end, height };
    first = end;
  }
}

/** Visit non-overlapping UTF-16 ranges in source order, preserving the original run styles. */
export function wordRunSlicer(runs: CanvasTextRun[]) {
  let runIndex = 0;
  let runStart = 0;
  return (from: number, to: number) => {
    const slice: CanvasTextRun[] = [];
    while (runIndex < runs.length && runStart < to) {
      const run = runs[runIndex];
      const runEnd = runStart + run.text.length;
      if (runEnd > from) slice.push({ ...run, text: run.text.slice(Math.max(0, from - runStart), to - runStart) });
      if (runEnd > to) break;
      runStart = runEnd;
      runIndex++;
    }
    return slice;
  };
}

/** Slices retain the source run formatting. A page boundary consumes any hard break at that boundary. */
export function* wordTextPages(runs: CanvasTextRun[], lines: TextLine[], firstHeight: number, fullHeight: number, widowControl: boolean) {
  const takeRuns = wordRunSlicer(runs);
  for (const { first, end, height } of wordLinePages(lines, firstHeight, fullHeight, widowControl)) {
    const from = lines[first].start;
    const to = lines[end - 1].end;
    const slice = takeRuns(from, to);
    const auto = lines[first].auto;
    yield {
      runs: slice, height,
      firstLineLeadingPt: auto?.leadingPt ?? wordFirstLineLeading(slice, lines[first].end - from),
      autoLineSpacingPct: auto ? flowSpacing(lines.slice(first, end)) : undefined,
    };
  }
}
