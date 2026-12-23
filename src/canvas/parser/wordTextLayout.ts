import type { CaptionContinuation, CaptionPitch, CanvasCellParagraph, CanvasTextRun } from "../types.js";
import { equationHeightEm } from "../utils/equation.js";
import { composeModernHangul, hangulFont, scriptFontRuns, usesWordHangulFallback, wordFontMetrics, wordHangulProjection, wordLayoutProjection } from "../utils/scriptFonts.js";

interface PageLine {
  height: number;
  extraAfterPt?: number;
}

interface TextLine extends PageLine {
  start: number;
  end: number;
  wrapInsetPt?: number;
  punctuationWrap?: boolean;
  hangulFit?: { width: number; syllables: number; fixedEm: number; next?: { syllables: number; gapEm: number } };
  fitSingleLine?: boolean;
  breakBeforePicture?: boolean;
  captionPitch?: CaptionPitch;
  captionText?: CanvasTextRun;
  auto?: { size: number; spacingPct: number; leadingPt: number; hardStart: boolean; refitHangul?: boolean };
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

// Printable ASCII in the Korean faces, in native design units. Word
// looks up dates, identifiers and punctuation in the ASCII font slot.
// Spaces and Hangul syllables are measured separately by scriptFonts.
const malgun = advances({
  448: ",.:;", 475: "'", 490: "|", 504: "ijl", 553: "I", 557: "`", 592: "!", 624: "()[]{}", 648: "f", 706: "t",
  724: "r", 737: "J", 809: "\"", 811: "/", 840: "-", 870: "*", 872: "_", 887: "s", 942: "?", 946: "z", 952: "x",
  968: "c", 983: "L", 998: "v", 1009: "y", 1021: "F", 1036: "k", 1059: "E", 1065: "a", 1093: "T", 1096: "e",
  1112: "S", 1128: "$0123456789", 1154: "Y", 1169: "P", 1184: "nu", 1185: "h", 1193: "Z", 1195: "B", 1209: "K",
  1227: "o", 1230: "bp", 1231: "X", 1233: "dgq", 1242: "#", 1249: "R", 1299: "V", 1300: "C", 1348: "A",
  1435: "+<=>^~", 1437: "G", 1439: "U", 1469: "D", 1484: "H", 1508: "w", 1564: "\\", 1567: "N", 1584: "OQ",
  1675: "&", 1713: "%", 1802: "m", 1878: "M", 1953: "W", 2006: "@",
}, 2048);
const malgunBold = advances({
  536: ",.:;", 562: "il", 572: "j", 577: "'", 632: "`|", 635: "I", 662: "!", 733: "()[]{}", 763: "f", 787: "t",
  806: "r", 847: "-", 872: "_", 882: "J", 899: "/", 926: "?", 934: "*", 946: "s", 975: "\"", 990: "z", 998: "c",
  1049: "L", 1074: "F", 1097: "y", 1099: "v", 1103: "Ex", 1112: "a", 1126: "e", 1137: "k", 1159: "S",
  1187: "$0123456789", 1193: "T", 1242: "Y", 1243: "h", 1245: "#", 1246: "nu", 1252: "Z", 1259: "P", 1269: "o",
  1282: "dgq", 1283: "bp", 1305: "B", 1308: "C", 1321: "K", 1338: "X", 1339: "R", 1374: "V", 1441: "A",
  1473: "+<=>^~", 1479: "G", 1497: "U", 1527: "D", 1564: "\\", 1576: "H", 1590: "OQ", 1629: "w", 1634: "N",
  1755: "&", 1793: "%", 1891: "m", 1975: "M", 2005: "@", 2068: "W",
}, 2048);
const nanum = advances({
  242: "I`il|", 269: "j", 303: "',.:;{}", 363: "()-J[]frt", 375: "/", 424: "!s", 430: "\"", 464: "y",
  484: "Lcvz", 503: "F", 510: "x", 520: "k", 545: "?STZ_ae", 547: "<>", 576: "E", 577: "P",
  606: "#$*0123456789Bbdghnopqu", 622: "R", 641: "K", 654: "+=^~", 666: "VXY", 672: "C", 727: "&ADHNU",
  787: "OQ", 797: "G", 848: "w", 872: "@", 908: "m", 966: "\\", 969: "M", 1029: "W", 1090: "%",
});
const appleSD = advances({
  203: "'", 226: ",.", 227: "ijl", 258: "!", 259: "I", 282: "|", 284: ":;", 317: "()", 323: "f", 331: "\"",
  336: "_", 338: "/\\", 341: "[]", 346: "r", 350: "t", 357: "1", 364: "{}", 371: "*", 415: "s", 422: "J",
  432: "-", 450: "c", 451: "?z", 459: "^", 472: "a", 477: "x", 478: "k", 482: "y", 490: "7", 492: "v", 499: "5",
  500: "e", 504: "S`", 505: "$L", 506: "g", 512: "#", 516: "F", 523: "=", 530: "u", 533: "2~", 534: "o",
  536: "3hn", 542: "Zq", 543: "+", 544: "T", 545: "bdp", 550: "E", 553: "P", 554: "69", 555: "4", 556: "Y",
  570: "C", 575: "8", 576: ">", 577: "<", 578: "R", 584: "K", 586: "B", 597: "X", 600: "V", 605: "A", 625: "&",
  630: "0", 633: "G", 650: "D", 653: "U", 666: "N", 668: "H", 684: "O", 685: "Q", 728: "w", 796: "M", 803: "m",
  827: "%", 853: "W", 883: "@",
});
const appleSDBold = advances({
  209: "'", 251: ",.", 257: "ijl", 274: ":;", 279: "!", 286: "|", 292: "I", 341: "()", 351: "_", 353: "f",
  358: "/\\", 359: "[]", 375: "1", 376: "-", 377: "rt{}", 383: "\"", 384: "*", 435: "?", 445: "s", 449: "J",
  469: "c", 473: "^", 479: "z", 487: "<>", 504: "`", 506: "a", 513: "+5", 515: "7", 521: "$", 523: "kx",
  524: "y", 527: "L", 530: "#", 531: "e", 532: "Sv", 534: "=", 535: "2", 536: "3", 537: "g", 543: "F", 561: "u",
  565: "o", 567: "hn", 568: "Z", 571: "T", 574: "E", 576: "q", 577: "69bdp", 586: "C", 587: "4", 594: "8",
  596: "P", 598: "Y", 619: "R", 621: "B", 632: "K", 642: "V", 646: "0X", 648: "~", 650: "A", 659: "G", 661: "&",
  680: "D", 681: "U", 696: "N", 699: "H", 714: "OQ", 770: "w", 843: "M", 844: "m", 878: "%", 902: "@", 905: "W",
});

function koreanAscii(face: string | undefined, bold: boolean) {
  switch (face) {
    case "맑은 고딕": return bold ? malgunBold : malgun;
    case "나눔고딕": return nanum;
    case "Apple SD 산돌고딕 Neo": return bold ? appleSDBold : appleSD;
  }
}

// Restrict fitting to paragraphs whose entire width is known. A
// fallback estimate is enough for wrapping, but not for squeezing text.
function measuredKoreanRun(run: CanvasTextRun) {
  return !run.inlinePicture && !run.listTabWidthPt && /^[가-힣\x20-\x7e]*$/u.test(run.text) &&
    hangulFont(run.eastAsiaFontFamily ?? run.fontFamily) &&
    koreanAscii(hangulFont(run.fontFamily)?.face, (run.fontWeight ?? 400) >= 600) !== undefined;
}

function runAdvances(run: CanvasTextRun) {
  const latin = latinAdvances(run);
  // Calibri's ASCII advances don't describe the fallback face used for CJK.
  const wide = latin && latin !== calibri && latin !== calibriBold ? 1 : 1.02;
  const hangul = hangulFont(run.eastAsiaFontFamily ?? run.fontFamily)?.advance ?? wide;
  // U+0020 follows the ASCII slot even beside Korean text.
  const ascii = latin ? undefined : hangulFont(run.fontFamily);
  return { latin: latin ?? koreanAscii(ascii?.face, (run.fontWeight ?? 400) >= 600), wide, hangul, space: ascii?.space };
}

function advancePt(ch: string, run: CanvasTextRun, widths: ReturnType<typeof runAdvances>, wide: boolean) {
  if (ch === "\uFFFC" && run.inlinePicture) return run.inlinePicture.widthPt;
  if (ch === "\u00ad" || /^\p{M}$/u.test(ch)) return 0;
  if (ch === "\u2011") ch = "-";
  if (ch === "\u00a0") ch = " ";
  const em = wide ? (/[가-힣]/u.test(ch) ? widths.hangul : widths.wide)
    : ch === " " && widths.space ? widths.space
    : typeof widths.latin === "number" ? widths.latin : widths.latin?.get(ch) ?? 0.56;
  const scale = (run.textScalePct ?? 100) / 100;
  return Math.max(0, (run.fontSizePt || 10) * em * scale + (run.letterSpacingPt ?? 0));
}

/** Trailing spaces stay in the text but do not consume the right edge of a wrapped line. */
export function wordTextWidth(runs: CanvasTextRun[], trimEnd = false) {
  let width = 0, visible = 0;
  for (const run of scriptFontRuns(wordLayoutProjection(runs)?.runs ?? runs)) {
    const widths = runAdvances(run);
    let remaining = run.text.length;
    for (const ch of run.text) {
      remaining -= ch.length;
      width += !remaining && ch === " " && run.listTabWidthPt ? run.listTabWidthPt : advancePt(ch, run, widths, eastAsian.test(ch));
      if (trimEnd && (ch === "\u00a0" || ch === "\u202f" || (ch !== "\u00ad" && !/\s/u.test(ch)))) visible = width;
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
export function flowSpacing(lines: TextLine[]) {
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

function runLineMetrics(run: CanvasTextRun, empty: boolean, useLatin: boolean, continuedHangul = false) {
  const face = run.eastAsiaFontFamily ?? run.fontFamily;
  const hangul = continuedHangul || (!empty && /\p{Script=Hangul}/u.test(run.text));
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

function autoLineBox(runs: CanvasTextRun[], empty: boolean, target: "cell" | "flow", continuedHangul = false) {
  const size = runs.reduce((max, run) => Math.max(max, run.fontSizePt ?? 10), 0);
  const mixed = runs.some(run => (run.fontSizePt ?? 10) !== size);
  let ascent = 0, descent = 0, leading = 0, pitch = 0, unmeasured = 0;
  for (const run of runs) {
    const pt = run.fontSizePt ?? 10;
    // Retain the cell default for unmeasured, uniform Latin rows.
    const useLatin = mixed || target === "flow";
    let metrics = runLineMetrics(run, empty, useLatin, continuedHangul);
    if (!metrics) {
      unmeasured = Math.max(unmeasured, pt * 1.2);
      // An unknown symbol still needs its fallback height. Also account
      // for the spaces and punctuation Word may place in separate runs.
      if (run.text.length > 1 && /^[\p{Zs}\p{P}\p{S}]+$/u.test(run.text)) {
        for (const text of run.text) {
          if (!/[\p{Zs}\x21-\x7e]/u.test(text)) continue;
          metrics = runLineMetrics({ ...run, text }, empty, useLatin);
          if (metrics) break;
        }
      }
      if (!metrics) continue;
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

const modernHangul = /[가-힣\u1100-\u1112\u1161-\u1175\u11a8-\u11c2]/u;

function hangulRatio(text: string, includeSpaces: boolean) {
  // Count syllables and inter-word spaces without changing the stored runs.
  text = composeModernHangul(text);
  const count = text.match(/[가-힣]/gu)?.length;
  if (!count) return;
  // Viewer loses about 0.05em per space between Korean words.
  const spaces = includeSpaces ? text.match(/[가-힣] (?=[가-힣])/gu)?.length ?? 0 : 0;
  return 103 + Math.min(2, Math.round(5 * spaces / count));
}

// Viewer advances these syllables by about 0.97em. An extra glyph
// can change which line holds an image or the largest text.
export function matchHangulAdvance(runs: CanvasTextRun[], includeSpaces = false) {
  const composed = wordHangulProjection(runs)?.runs;
  const eligible = (run: CanvasTextRun) => !run.inlinePicture && run.textScalePct === undefined &&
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
    // A style span may contain only a vowel or final consonant of
    // a syllable measured in the preceding run.
    const ratio = hangulRatio(text, includeSpaces) ?? 103;
    for (let j = start; j < i; j++) {
      if (/[가-힣]/u.test(runs[j].text) || (composed && composed[j] !== runs[j])) runs[j].hwpxHangulRatioPct = ratio;
    }
  }
}

const viewerSyllableEm = 0.97;
const viewerSpaceEm = 0.30;
const maxHangulRatio = 108; // Upper end of the measured short-word samples.

/** Width and offsets depend on the current measure and page boundaries. */
export function clearHangulFit(runs: CanvasTextRun[]) {
  for (const run of runs) {
    delete run.hwpxHangulRatioPct;
    delete run.hwpxHangulRatioChanges;
  }
}

/** Store changes relative to the original runs. Only the HWPX writer
 * needs to split a run that crosses a change of width. */
function applyLineRatios(runs: CanvasTextRun[], text: string, lines: TextLine[], ratios: number[]) {
  const changes: { start: number; ratioPct: number }[] = [];
  // Manual rows can have independent source offsets. Walk the actual
  // text, including any CRLF between those rows, in UTF-16 units.
  let end = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    end += lines[i].end - lines[i].start;
    if (ratios[i] !== ratios[i + 1]) {
      let start = end;
      while (start && text[start - 1] === " ") start--;
      changes.push({ start, ratioPct: ratios[i + 1] });
    }
    if (text[end] === "\r") end++;
    if (text[end] === "\n") end++;
  }
  let offset = 0, index = 0, ratio = ratios[0];
  for (const run of runs) {
    const first = run.text.search(modernHangul);
    if (first >= 0) {
      while (changes[index]?.start <= offset + first) ratio = changes[index++].ratioPct;
      run.hwpxHangulRatioPct = ratio;
      while (changes[index]?.start < offset + run.text.length) {
        const change = changes[index++];
        ratio = change.ratioPct;
        (run.hwpxHangulRatioChanges ??= []).push({ start: change.start - offset, ratioPct: ratio });
      }
    }
    offset += run.text.length;
  }
}

/** Prefer a single editable HWPX scale for lines that can reflow
 * together. A page cut removes the constraint imposed by the next word. */
export function fitHangulWords(runs: CanvasTextRun[], lines: TextLine[], preserveInlineAdvance = false) {
  if (lines.length < 2 || !lines.some((l, i) => i + 1 < lines.length && l.hangulFit?.next)) return;
  const size = runs[0]?.fontSizePt ?? 10;
  if (runs.some(r => r.inlinePicture || r.listTabWidthPt || r.letterSpacingPt || r.textScalePct !== undefined || (r.fontSizePt ?? 10) !== size ||
      hangulFont(r.fontFamily)?.face !== "맑은 고딕" ||
      hangulFont(r.eastAsiaFontFamily ?? r.fontFamily)?.face !== "맑은 고딕")) return;
  const caps: number[] = [];
  let min = 100, max = maxHangulRatio;
  for (const [i, line] of lines.entries()) {
    if (!line.hangulFit) return;
    const { width, syllables, fixedEm, next } = line.hangulFit;
    // A whole word must still overflow, but every existing line must fit.
    // Viewer scales Hangul syllables independently of ordinary spaces.
    const room = (width + 1e-6) / size - fixedEm;
    const cap = syllables ? Math.floor(100 * room / (viewerSyllableEm * syllables)) : maxHangulRatio;
    caps.push(Math.min(maxHangulRatio, cap));
    max = Math.min(max, cap);
    if (next && i + 1 < lines.length) {
      const extended = viewerSyllableEm * (syllables + next.syllables);
      min = Math.max(min, Math.floor(100 * (room - next.gapEm) / extended) + 1);
    }
  }
  if ((!preserveInlineAdvance && min <= 100) || min > maxHangulRatio || max < 100) return;
  const text = runs.map(r => r.text).join("");
  if (min > max) {
    // A tight line may only have room for the nominal syllable width.
    // The next word uses the NEXT line's scale even when pulled back.
    const ratios = caps.map(cap => cap < min ? Math.min(103, cap) : min);
    for (let i = 0; i + 1 < lines.length; i++) {
      const { syllables, fixedEm, next, width } = lines[i].hangulFit!;
      if (!next) continue;
      const spills = () => size * (fixedEm + next.gapEm + viewerSyllableEm *
        (syllables * ratios[i] + next.syllables * ratios[i + 1]) / 100) > width + 1e-6;
      if (spills()) continue;
      // Raising either scale within its cap can only help adjacent
      // boundaries. If even both caps fail, leave the paragraph alone.
      ratios[i] = caps[i];
      ratios[i + 1] = caps[i + 1];
      if (!spills()) return;
    }
    applyLineRatios(runs, text, lines, ratios);
    return;
  }
  const preferred = hangulRatio(text, true);
  if (!preferred) return;
  const ratio = Math.min(max, Math.max(min, preferred));
  for (const run of runs) if (modernHangul.test(run.text)) run.hwpxHangulRatioPct = ratio;
}

/** Body runs already contain the object marker. Use the same one-character
 * representation for cells and text boxes before slicing at the wrap points.
 * A picture's inherited font size does not contribute to the text ascent. */
function pictureRowSizes(runs: CanvasTextRun[], lines: TextLine[], size: number, mixed: boolean) {
  const take = wordRunSlicer(runs.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" } : r));
  const sizes: { picture: number; font: number; pictureOnly: boolean }[] = [];
  for (const line of lines) {
    let picture = 0, font = 0;
    for (const run of take(line.start, line.end)) {
      if (run.inlinePicture) picture = Math.max(picture, run.inlinePicture.heightPt);
      else if (run.text) font = Math.max(font, run.fontSizePt ?? 10);
    }
    // A uniform paragraph supplies a known pitch for a small icon alone.
    if (!font && (mixed || picture > size)) return;
    sizes.push({ picture, font: font || size, pictureOnly: !font });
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
export function wordPictureLine(
  runs: CanvasTextRun[], picturePt: number, pct: number, lines?: TextLine[], continuedHangul = false
) {
  const count = lines?.length ?? 1;
  const text = scriptFontRuns(runs.filter(r => !r.inlinePicture && r.text));
  if (!text.length || (!picturePt && !continuedHangul)) return;
  const { size, ascent, descent, leading, unmeasured } = autoLineBox(text, false, "flow", continuedHangul);
  if (!ascent || unmeasured) return;
  const pitch = ascent + descent;
  const extra = pitch * (pct / 120 - 1);
  let sizes = [{ picture: picturePt, font: size }];
  if (lines && count > 1) {
    const mixed = text.some(r => (r.fontSizePt ?? 10) !== size);
    // A compressed picture line can still hold its original drawing if
    // the descent absorbs the reduction and ordinary lines fit the em.
    if (pct < 120 && (mixed || (!continuedHangul && picturePt <= size) || descent + extra < 0 || pitch + extra < size)) return;
    for (const run of text) {
      if (/[\r\n]/.test(run.text)) return;
      const font = runLineMetrics(run, false, true, continuedHangul);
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
    // A small icon alone on a visual line takes its pitch from this
    // hard line's text. The drawing's own editing font is independent.
    for (const [i, row] of rows.entries()) if (row.pictureOnly) lines[i].captionText = text[0];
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

/** Keep the existing line boxes when compressed text or different script
 * metrics prevent scaling a whole wrap from a common ascent and descent. */
export function nominalPictureWrap(runs: CanvasTextRun[], lines: TextLine[], pct: number, continued = false) {
  if (pct <= 0 || (!continued && lines.length < 2) || lines.some(line => line.breakBeforePicture)) return;
  const text = scriptFontRuns(runs.filter(r => !r.inlinePicture && r.text));
  const font = text[0]?.fontSizePt;
  if (!font) return;
  const first = runLineMetrics(text[0], false, true);
  if (!first) return;
  let different = false;
  for (const run of text) {
    const metrics = runLineMetrics(run, false, true);
    if (!metrics || run.fontSizePt !== font) return;
    different ||= metrics.pitch !== first.pitch || metrics.descent !== first.descent;
  }
  if (!continued && pct >= 120 && !different) return;
  const rows = pictureRowSizes(runs, lines, font, false);
  if (!rows) return;
  // Match positionInlineRow: text keeps the space below its baseline
  // when an inline picture raises the top of the line.
  const height = font * pct / 100;
  const baseline = Math.min(height, font);
  const boxes = rows.map(({ picture }) => ({
    em: Math.max(font, picture), heightPt: Math.max(baseline, picture) + (height - baseline),
  }));
  const last = boxes.at(-1)!;
  // Preserve the distance to the final line even when a picture in
  // the middle is taller than the nominal text advance.
  const totalHeightPt = boxes.reduce((sum, line) => sum + line.heightPt, 0);
  const beforeLast = boxes.slice(0, -1).reduce((sum, line) => sum + line.em, 0);
  const advance = beforeLast ? (totalHeightPt - last.heightPt) / beforeLast : last.heightPt / last.em;
  const percent = Math.max(1, Math.round(100 * advance));
  return { boxes, autoLines: { metrics: {
    spacingPct: [percent], firstLeadingPt: 0, lastTrailingPt: last.heightPt - last.em,
    // With a taller picture, a constant gap preserves each line's advance.
    gapPt: height > font && boxes.some(b => b.em > font) ? height - font : undefined,
    totalHeightPt, breakBeforePicture: undefined,
  } } };
}

interface ManualLine {
  height: number;
  leading: number;
  em: number;
  plain?: TextLine;
  /** Visual lines in the same picture wrap share one set of metrics. */
  picture?: { spacingPct: number[]; gapPt?: number; lastTrailingPt: number };
}

/** Each hard line becomes one HWPX paragraph. A wrapped paragraph has
 * only one pitch, so move the next paragraph without stretching the wrap. */
export function manualLineSpacing(lines: ManualLine[]) {
  const spacingPct: number[] = [];
  const beforePt: number[] = [];
  const gaps: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length;) {
    beforePt.push(offset);
    offset = 0;
    const first = lines[i];
    let end = i + 1;
    const picture = first.picture;
    // Offset only the distance left after the gap is serialized in 0.01pt units.
    const gap = Math.round((picture?.gapPt ?? 0) * 100) / 100;
    gaps.push(gap);
    while (picture ? lines[end]?.picture === picture : lines[end]?.plain?.auto?.hardStart === false) end++;
    const next = lines[end];
    const shift = (next?.leading ?? first.leading) - first.leading;
    if (end === i + 1) {
      spacingPct.push(Math.max(1, Math.round((first.height + shift) * 100 / first.em)));
    } else {
      const group = lines.slice(i, end);
      const pct = picture?.spacingPct[0] ?? flowSpacing(group.map(line => line.plain!))[0];
      spacingPct.push(pct);
      if (next) {
        const delta = group.reduce((d, line) => d + line.height -
          (gap ? line.em + gap : line.em * pct / 100), shift);
        if (Math.abs(delta) >= 0.005) offset = delta;
      }
    }
    i = end;
  }
  return { spacingPct, beforePt: beforePt.some(Boolean) ? beforePt : undefined,
    wrappedGapsPt: gaps.some(Boolean) ? gaps : undefined };
}

function markPitch(run: CanvasTextRun, box: ReturnType<typeof autoLineBox>) {
  return box.measured ? box.natural * (run.lineHeightPct ?? 120) / 120 : wordLineHeight(run);
}

/** With no text on the line, the paragraph mark supplies the font.
 * Unknown faces keep the cell estimate of one em above the baseline. */
export function wordBarePictureLine(mark: CanvasTextRun, picturePt: number) {
  const box = autoLineBox([mark], true, "flow");
  const ascent = box.ascent || box.size;
  const pitch = markPitch(mark, box);
  const height = Math.max(picturePt, pitch + Math.max(0, picturePt - ascent));
  const lift = Math.max(0, box.natural - pitch) * 0.8;
  const baseline = Math.min(height, Math.max(picturePt, ascent - lift));
  return { height, baseline };
}

/** Fit a single editable paragraph to the measured picture tops. A gap
 * adds the same distance after every line. A percentage scales each image.
 * Compare cumulative offsets so that small errors do not stack up. */
function wrappedPictureSpacing(rows: ManualLine[], start: number, end: number, originalPct: number) {
  const steps: { em: number; extra: number }[] = [];
  const extraPct = Math.round(originalPct) - 100;
  let limit = 0;
  for (let i = start; i < end - 1; i++) {
    const { height, leading, em } = rows[i];
    // Work in hundredths of a point above the height of the picture.
    const extra = (height - em + rows[i + 1].leading - leading) * 100;
    steps.push({ em, extra });
    limit = Math.max(limit, Math.abs(extraPct * em - extra));
  }

  function fit(rule: "gap" | "percent") {
    // Keep the worst adjacent interval at least as accurate as the
    // original percentage. Intersect the allowed integer ranges.
    let lo = 0, hi = Number.MAX_SAFE_INTEGER;
    for (const { em, extra } of steps) {
      const unit = rule === "gap" ? 1 : em;
      lo = Math.max(lo, Math.ceil((extra - limit) / unit - 1e-8));
      hi = Math.min(hi, Math.floor((extra + limit) / unit + 1e-8));
    }
    if (lo > hi) return { value: 0, error: Infinity };
    function error(value: number) {
      let offset = 0, peak = 0;
      for (const { em, extra } of steps) {
        offset += value * (rule === "gap" ? 1 : em) - extra;
        peak = Math.max(peak, Math.abs(offset));
      }
      return peak;
    }
    // The maximum absolute cumulative error is convex in either rule.
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (error(mid) <= error(mid + 1)) hi = mid;
      else lo = mid + 1;
    }
    return { value: lo, error: error(lo) };
  }
  const gap = fit("gap"), percent = fit("percent");
  return gap.error <= percent.error
    ? { gapPt: gap.value / 100, pct: 100 }
    : { gapPt: 0, pct: 100 + percent.value };
}

/** Each hard break becomes a new HWPX paragraph. Use the actual picture
 * height as its em and put the first baseline offset in the cell margin. */
export function wordBarePictureLines(
  mark: CanvasTextRun, measured: CanvasTextRun[], lines: TextLine[], hasNextParagraph = false
): CanvasCellParagraph["autoLines"] {
  const minimum = mark.lineHeightRule === "atLeast" ? mark.lineHeightPt : undefined;
  const take = wordRunSlicer(measured);
  const rows: ManualLine[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.start === line.end) {
      // A break sizes the empty line that it ends. The final empty line
      // takes its size from the paragraph mark.
      const next = lines[i + 1];
      // A cut can turn an internal empty line into the end of a cell
      // fragment. The slicer retains its own terminating break as a mark.
      const end = measured.at(-1);
      const run = (next ? take(line.start, next.start)[0] : end?.paragraphMark ? end : undefined) ?? mark;
      if (minimum) {
        line.height = wordLineHeight(run);
        rows.push({ height: line.height, leading: 0, em: run.fontSizePt ?? 10 });
        continue;
      }
      const box = autoLineBox([run], true, "flow");
      line.height = markPitch(run, box);
      const leading = Math.max(0, box.leading - 0.8 * Math.max(0, box.natural - line.height));
      rows.push({ height: line.height, leading, em: box.size });
      continue;
    }
    const span = take(line.start, line.end);
    const em = span.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0);
    if (!em) continue;
    const { height, baseline } = minimum
      ? { height: Math.max(minimum, em), baseline: wordInlineBaseline(minimum, em) }
      : wordBarePictureLine(mark, em);
    line.height = height;
    rows.push({ height, leading: baseline - em, em });
  }
  if (!rows.length || rows.length !== lines.length) return;
  const spacing = manualLineSpacing(rows).spacingPct;
  const spacingPct: number[] = [], gaps: number[] = [], before: number[] = [];
  let residual = 0;
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (end < lines.length && lines[end].start === lines[end - 1].end) end++;
    const wrap = end > i + 1 ? wrappedPictureSpacing(rows, i, end, mark.lineHeightPct ?? 120) : undefined;
    // The next hard line can absorb only a whole HWPUNIT. Carry the
    // remaining fraction even when a later line wraps automatically.
    const applied = Math.round(residual * 100) / 100;
    before.push(applied);
    residual -= applied;
    const pct = wrap?.pct ?? spacing[i];
    const gap = wrap?.gapPt ?? 0;
    spacingPct.push(pct);
    gaps.push(gap);

    // At a manual break include the next line's inset. At a real
    // paragraph boundary stop at the line box edge; the next paragraph
    // supplies its own inset, if known.
    residual += (rows[end]?.leading ?? 0) - rows[i].leading;
    for (let j = i; j < end; j++) {
      residual += rows[j].height - rows[j].em * pct / 100 - gap;
    }
    i = end;
  }
  const last = rows.at(-1)!;
  return {
    count: lines.length, heightPt: last.height, metrics: {
      spacingPct, totalHeightPt: wordTextHeight(lines),
      wrappedGapsPt: gaps.some(Boolean) ? gaps : undefined,
      beforePt: before.some(Boolean) ? before : undefined,
      // Even a single picture can lose a fraction of a point when the
      // advance is stored as an integer percentage of its height.
      nextBeforePt: rows.length > 1 || hasNextParagraph ? residual : undefined,
      firstLeadingPt: rows[0].leading, lastTrailingPt: last.height - last.leading - last.em,
    },
  };
}

export function emptyWordLineHeight(run: CanvasTextRun) {
  return markPitch(run, autoLineBox([run], true, "flow"));
}

// A single run containing both scripts can give its Latin lines the
// pitch of the taller Hangul face, even on a different page.
function mixedCaptionPitch(runs: CanvasTextRun[]): CaptionPitch | undefined {
  return runs.some(r => /\p{Script=Hangul}/u.test(r.text) && /[\p{Script=Latin}0-9]/u.test(r.text))
    ? "hangul" : undefined;
}

type CaptionMeasure = CaptionContinuation & { mark?: CanvasTextRun };

/** Measure the hard lines of an editable picture paragraph, including cell captions. */
function manualPictureLines(
  runs: CanvasTextRun[], lines: TextLine[], pct: number, splitHangul: boolean,
  continuation?: CaptionMeasure
) {
  // The zero-width paragraph mark belongs to the last empty line, not
  // to the slice ending at the break immediately before it.
  const lastRun = runs.at(-1);
  const mark = lastRun?.paragraphMark ? lastRun : undefined;
  const content = mark ? runs.slice(0, -1) : runs;
  const take = wordRunSlicer(content.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" } : r));
  const metrics: ManualLine[] = [];
  const measuredRuns: CanvasTextRun[] = [];
  let totalHeightPt = 0, adjusted = false;
  for (let i = 0; i < lines.length;) {
    const start = lines[i].start;
    let end = i + 1;
    while (end < lines.length && lines[end].start === lines[end - 1].end) end++;
    // An empty line takes its font from the break that ends it. Consume
    // that break once, preserving its style even beside a wrapped run.
    const empty = start === lines[end - 1].end;
    const terminal = empty && end === lines.length;
    if (terminal && !mark) return;
    if (i && lines[i - 1].start !== lines[i - 1].end) measuredRuns.push(...take(lines[i - 1].end, start));
    const span = terminal ? [mark!] : take(start, empty ? lines[end].start : lines[end - 1].end);
    const picture = span.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0);
    const group = lines.slice(i, end).map(line => ({ ...line, start: line.start - start, end: line.end - start }));
    // A page can contain just one script or just the text of a caption.
    // Retain the original pitch only on the cut side of the hard break.
    const continued = (!i && continuation?.start) || (end === lines.length && continuation?.end);
    if (continued === "mark" && picture && group.length === 1 && continuation?.mark &&
        span.every(r => r.inlinePicture)) {
      const firstBreak = !i && continuation.end === "mark" && end < lines.length
        ? content.find(r => !r.inlinePicture && r.text) : undefined;
      const { height, baseline } = wordBarePictureLine(firstBreak ?? continuation.mark, picture);
      metrics.push({ height, leading: baseline - picture, em: picture });
      totalHeightPt += height;
    } else if (picture || continued) {
      const measured = continued === "nominal" ? undefined
        : wordPictureLine(span, picture, pct, group, continued === "hangul");
      const wrap = measured ?? nominalPictureWrap(span, group, pct, continued === "nominal");
      if (!wrap || wrap.autoLines.metrics.breakBeforePicture) return;
      const pitch = measured ? mixedCaptionPitch(span) : "nominal";
      for (let j = i; j < end; j++) {
        if (j > i) lines[j].captionPitch = pitch;
        if (group[j - i].captionText) lines[j].captionText = group[j - i].captionText;
      }
      const layout = wrap.autoLines.metrics;
      for (const box of wrap.boxes) {
        metrics.push({ height: box.heightPt, leading: layout.firstLeadingPt, em: box.em, picture: layout });
      }
      totalHeightPt += layout.totalHeightPt;
    } else {
      const measured = measureWordAutoLines(span, group, pct, "flow", splitHangul)?.metrics;
      if (!measured) return;
      for (const plain of group) {
        metrics.push({ height: plain.height, leading: plain.auto!.leadingPt, em: plain.auto!.size, plain });
      }
      totalHeightPt += measured.totalHeightPt;
    }
    adjusted ||= span.some(r => r.hwpxHangulRatioPct);
    for (const run of span) measuredRuns.push(run.inlinePicture ? { ...run, text: "" } : run);
    i = end;
  }
  // Keep syllable-width changes on the measured hard line, even if Word
  // combined its text and the adjacent break into one run on save.
  if (adjusted) {
    runs.length = 0;
    for (const run of measuredRuns) runs.push(run);
  }
  const last = metrics.at(-1)!;
  return { count: lines.length, heightPt: last.height, metrics: {
    ...manualLineSpacing(metrics), totalHeightPt, firstLeadingPt: metrics[0].leading,
    lastTrailingPt: last.picture?.lastTrailingPt ?? last.height - last.leading - last.em,
  } };
}

/** In Word the measured Korean faces use approximately 1.30 times their
 * horizontal font header height for single spacing. Keep Word's own multiple
 * intact and translate to percentages of the em only for HWPX. Apply the
 * heights to the visual lines before widow control and page splitting. */
export function measureWordAutoLines(
  runs: CanvasTextRun[], lines: TextLine[], pct: number, target: "cell" | "flow", breakHangulWords = false,
  continuation?: CaptionMeasure
): CanvasCellParagraph["autoLines"] {
  if (!runs.length) return;
  clearHangulFit(runs);
  // Text-only font metrics must not replace a tall equation's line box.
  if (runs.some(run => run.equation)) return;
  if (continuation && continuation.start !== "flow" && continuation.end !== "flow") {
    const fragment = manualPictureLines(runs, lines, pct, breakHangulWords, continuation);
    if (fragment) return fragment;
  }
  if (runs.some(r => r.inlinePicture)) {
    if (lines.length > 1 && runs.some(r => /[\r\n]/.test(r.text))) {
      return manualPictureLines(runs, lines, pct, breakHangulWords);
    }
    const picture = runs.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0);
    const wrap = wordPictureLine(runs, picture, pct, lines);
    if (wrap && lines.length > 1 && mixedCaptionPitch(runs)) {
      for (let i = 1; i < lines.length; i++) lines[i].captionPitch = "hangul";
    }
    return wrap?.autoLines;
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
  // A single mark can carry the whole preceding word to the next line.
  // Viewer's narrower spaces can otherwise put that word back.
  const includeSpaces = breakHangulWords || lines.some(line => line.punctuationWrap);
  if ((includeSpaces || !uniform) && measurements.some(line => !line.auto!.hardStart)) {
    matchHangulAdvance(runs, includeSpaces);
  } else if (uniform) {
    fitHangulWords(runs, lines);
  }
  if (target === "flow") {
    const refit = uniform && !breakHangulWords && lines.some(l => l.punctuationWrap || l.hangulFit?.next);
    lines.forEach((line, i) => {
      Object.assign(line, measurements[i]);
      if (refit) line.auto!.refitHangul = true;
    });
  }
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
  const projection = wordLayoutProjection(source);
  const runs = scriptFontRuns(projection?.runs ?? source);
  const text = runs.map(r => r.text).join("");
  const barePictures = text.includes("\uFFFC") && !/[^\uFFFC\r\n]/.test(text);
  const lines: TextLine[] = [];
  let runIndex = 0;
  if (!runs.length) return [{ start: 0, end: 0, height: 14 }];
  let widths = runAdvances(runs[0]);
  const mathHeight = (r: CanvasTextRun) => r.equation && r.lineHeightRule !== "exact"
    ? equationHeightEm(r.equation) * (r.fontSizePt ?? 10) : 0;
  let equationHeight = mathHeight(runs[0]);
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
  // A bracket or final punctuation can be in a separate run. Identify
  // each space-delimited group once and measure its suffix only on overflow.
  const hangulGroup = /[(\[]?[가-힣]+[.,!?:;)\]]*/uy;
  const closing = /[.,!?:;)\]]/u;
  let hangulEnd = 0;
  // Keep identifiers and labels joined even across style or script changes.
  const joined = /[\u00a0\u2011\u202f]/u.test(text)
    ? /(?<![\p{L}\p{M}\p{N}\p{Extended_Pictographic}])[\p{L}\p{M}\p{N}\p{Extended_Pictographic}]+(?:[\u00a0\u2011\u202f][\p{L}\p{M}\p{N}\p{Extended_Pictographic}]+)+/uy : undefined;
  let joinedEnd = 0;
  let lastSyllable: { index: number; advance: number; height: number; before: number } | undefined;
  const take = wordRunSlicer(runs);
  function textLine(end: number, height: number, nextEnd = end): TextLine {
    const line: TextLine = { start, end, height };
    if (breakHangulWords) return line;
    let stop = end;
    while (stop > start && text[stop - 1] === " ") stop--;
    const visible = text.slice(start, stop);
    // A final period is narrower than a space. Reserve a space for it
    // when checking the upper bound. Other punctuation has its own rules.
    if (/^[가-힣 ]*\.?$/u.test(visible)) {
      const syllables = visible.match(/[가-힣]/gu)?.length ?? 0;
      const fixedEm = (visible.length - syllables) * viewerSpaceEm;
      line.hangulFit = { width: lines.length ? width : firstWidth, syllables, fixedEm };
      if (nextEnd > end && stop < end && /^[가-힣]+$/u.test(text.slice(end, nextEnd))) {
        line.hangulFit.next = { syllables: nextEnd - end, gapEm: (end - stop) * viewerSpaceEm };
      }
    }
    return line;
  }
  for (const match of text.matchAll(/\r\n|[\s\S]/gu)) {
    const ch = match[0];
    const index = match.index!;
    while (runEnd <= index && runIndex + 1 < runs.length) {
      runEnd += runs[++runIndex].text.length;
      widths = runAdvances(runs[runIndex]);
      equationHeight = mathHeight(runs[runIndex]);
    }
    const run = runs[runIndex];
    const size = run.fontSizePt || 10;
    let lh = Math.max(equationHeight, wordLineHeight(run));
    const picture = ch === "\uFFFC" ? run.inlinePicture : undefined;
    if (picture && run.lineHeightRule !== "exact") {
      // For picture-only lines the paragraph minimum already reserves the
      // required height. There are no text descenders to add to the image.
      lh = barePictures && run.lineHeightRule === "atLeast" && run.lineHeightPt
        ? Math.max(picture.heightPt, run.lineHeightPt)
        : Math.max(lh, picture.heightPt + Math.max(0, lh - size));
    }
    if (ch === "\n" || ch === "\r" || ch === "\r\n") {
      lines.push(textLine(index, height || lh));
      start = index + ch.length;
      used = height = rounding = 0;
      inWord = false;
      emptyHeight = lh;
      continue;
    }
    const limit = lines.length ? width : firstWidth;
    if (ch === "\u00ad") {
      // A discretionary hyphen offers a break only if the printed dash fits.
      // On a continuous line it adds neither glyph width nor letter spacing.
      if (used + advancePt("-", run, widths, false) <= limit + 1e-6) inWord = false;
      continue;
    }
    if (joined && index >= joinedEnd) {
      joined.lastIndex = index;
      if (joined.test(text)) joinedEnd = joined.lastIndex;
    }
    const wide = eastAsian.test(ch);
    const space = ch !== "\u00a0" && ch !== "\u202f" && /^\s$/u.test(ch);
    if (!breakHangulWords && index > start && text[index - 1] === " ") {
      hangulGroup.lastIndex = index;
      if (hangulGroup.test(text)) hangulEnd = hangulGroup.lastIndex;
    }
    const hangul = index >= joinedEnd && index < hangulEnd;
    const word = index < joinedEnd || hangul || (!wide && !space && /[\p{L}\p{M}\p{N}]/u.test(ch));
    const tab = ch === " " && index + ch.length === runEnd ? run.listTabWidthPt : undefined;
    const advance = tab ?? picture?.widthPt ?? advancePt(ch, run, widths, wide);
    const loss = widths.latin === courierNew && !wide && !picture && !tab && advance > 0
      ? size * (courierNew - 0.6) * ((run.textScalePct ?? 100) / 100) : 0;
    if (!word || !inWord || hangul !== inHangul) {
      wordStart = index;
      wordWidth = wordHeight = wordRounding = 0;
      precedingHeight = height;
    }
    if (!space && used + advance > limit + 1e-6 && index > start) {
      // Keep a space-delimited Korean word together if it fits the next
      // measure. A longer word still needs syllable breaks to make progress.
      const breakAtWord = word && wordStart > start && wordWidth + advance <= width + 1e-6 &&
        (!hangul || index + 1 === hangulEnd ||
          wordWidth + advance + wordTextWidth(take(index + 1, hangulEnd)) <= width + 1e-6);
      // Even with syllable wrapping, Word keeps the last syllable with
      // its stop. This also covers a word too long for a whole line.
      const pair = !breakAtWord && lastSyllable && lastSyllable.index === index - 1 &&
        lastSyllable.index > start && lastSyllable.advance + advance <= width + 1e-6 ? lastSyllable : undefined;
      const end = breakAtWord ? wordStart : pair?.index ?? index;
      const line = textLine(end, breakAtWord ? precedingHeight : pair?.before ?? height, breakAtWord && hangul ? hangulEnd : end);
      if ((breakAtWord && hangul && closing.test(ch)) || pair) line.punctuationWrap = true;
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
      used = breakAtWord ? wordWidth : pair?.advance ?? 0;
      rounding = breakAtWord ? wordRounding : 0;
      height = breakAtWord ? wordHeight : pair?.height ?? 0;
    }
    if (wide && /[가-힣]/u.test(ch) && closing.test(text[index + 1] ?? "")) {
      lastSyllable = { index, advance, height: lh, before: height };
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
  const last = runs.at(-1)!;
  const final = textLine(text.length, height || (last.paragraphMark ? wordLineHeight(last) : emptyHeight));
  // A sub-point difference at a closing mark can add a line in Viewer
  // even when the entire Word paragraph fits inside the first measure.
  if (!lines.length && lastSyllable?.index === text.length - 2 && used <= firstWidth + 1e-6 &&
      firstWidth - used < 0.5 && runs.every(measuredKoreanRun)) {
    final.fitSingleLine = true;
  }
  lines.push(final);
  if (projection) {
    for (const line of lines) {
      line.start = projection.offsets[line.start];
      line.end = projection.offsets[line.end];
    }
  }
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

/** Offset 1 denotes the first continuation page, whose running stories may differ. */
type ContinuationHeight = number | ((offset: number) => number);

/** Paginate measured rows before deciding how to represent their content. */
export function* wordLinePages(lines: PageLine[], firstHeight: number, fullHeight: ContinuationHeight, widowControl: boolean) {
  const heightAt = (offset: number) => typeof fullHeight === "number" ? fullHeight : fullHeight(offset);
  let first = 0;
  let page = 0;
  while (first < lines.length) {
    const available = page === 0 ? firstHeight : heightAt(page);
    let end = first;
    let height = 0;
    do {
      height += lines[end++].height;
    } while (end < lines.length && height + lines[end].height - (lines[end].extraAfterPt ?? 0) <= available + 1e-6);
    if (widowControl && end - first > 2 && end === lines.length - 1 &&
        fitHeight(lines.slice(end - 1, end + 1)) <= heightAt(page + 1)) {
      height -= lines[--end].height;
    }
    yield { first, end, height };
    first = end;
    page++;
  }
}

/** Visit non-overlapping UTF-16 ranges in source order, preserving the original run styles. */
export function wordRunSlicer(runs: CanvasTextRun[]) {
  let runIndex = 0;
  let runStart = 0;
  let changeIndex = 0;
  return (from: number, to: number, emptyPageLine = false) => {
    const slice: CanvasTextRun[] = [];
    while (runIndex < runs.length && runStart < to) {
      const run = runs[runIndex];
      const runEnd = runStart + run.text.length;
      if (runEnd > from) {
        const start = Math.max(0, from - runStart);
        const fragment = { ...run, text: run.text.slice(start, to - runStart) };
        const changes = run.hwpxHangulRatioChanges;
        if (changes) {
          delete fragment.hwpxHangulRatioChanges;
          while (changes[changeIndex]?.start <= start) changeIndex++;
          if (changeIndex) fragment.hwpxHangulRatioPct = changes[changeIndex - 1].ratioPct;
          while (changes[changeIndex]?.start < to - runStart) {
            const change = changes[changeIndex++];
            (fragment.hwpxHangulRatioChanges ??= []).push({ start: change.start - start, ratioPct: change.ratioPct });
          }
        }
        slice.push(fragment);
      }
      if (runEnd > to) break;
      runStart = runEnd;
      runIndex++;
      changeIndex = 0;
    }
    if (runStart === to && runs[runIndex]?.paragraphMark) {
      slice.push({ ...runs[runIndex++] });
    } else if (emptyPageLine) {
      // A page cut consumes the break that sizes an empty line. Read its
      // style without advancing past the next page's paragraph mark.
      const next = runs[runIndex];
      const source = next ?? runs[runIndex - 1];
      const ch = next ? next.text[to - runStart] : source?.text.at(-1);
      if (source && (ch === "\r" || ch === "\n")) {
        slice.push({ ...source, text: "", paragraphMark: true, inlinePicture: undefined, listTabWidthPt: undefined });
      }
    }
    return slice;
  };
}

/** A page boundary consumes any hard break at that boundary. */
export function wordTextRange(
  takeRuns: ReturnType<typeof wordRunSlicer>, lines: TextLine[], first: number, end: number, kind: "page" | "row" = "page"
) {
  const from = lines[first].start;
  const last = lines[end - 1];
  // A final blank line on its own page has no preceding run to inherit.
  const emptyPageLine = kind === "page" && last.start === last.end &&
    (end < lines.length || (first > 0 && end === first + 1));
  const textRuns = takeRuns(from, last.end, emptyPageLine);
  const auto = lines[first].auto;
  const visible = lines.slice(first, end);
  // Inline rows are joined later. Only a real page boundary changes
  // which words can reflow together in the exported text box.
  if (auto?.refitHangul && kind === "page" && (first || end < lines.length)) {
    clearHangulFit(textRuns);
    if (visible.some((l, i) => i + 1 < visible.length && l.punctuationWrap)) matchHangulAdvance(textRuns, true);
    else fitHangulWords(textRuns, visible);
  }
  return {
    textRuns,
    firstLineLeadingPt: auto?.leadingPt ?? wordFirstLineLeading(textRuns, lines[first].end - from),
    autoLineSpacingPct: auto ? flowSpacing(visible) : undefined,
  };
}

export function* wordTextPages(runs: CanvasTextRun[], lines: TextLine[], firstHeight: number, fullHeight: ContinuationHeight, widowControl: boolean) {
  const takeRuns = wordRunSlicer(runs);
  for (const { first, end, height } of wordLinePages(lines, firstHeight, fullHeight, widowControl)) {
    const { textRuns: runs, ...spacing } = wordTextRange(takeRuns, lines, first, end);
    yield { first, runs, height, ...spacing };
  }
}
