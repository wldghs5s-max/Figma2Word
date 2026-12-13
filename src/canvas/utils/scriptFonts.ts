import type { CanvasTextRun } from "../types.js";

interface WordFontMetrics {
  lineEm: number;
  descentEm: number;
}

// Precomposed Hangul and space advances, horizontal header height and absolute
// descent in em. Keep the original spelling in Canvas for DOCX export.
const hangulFonts = new Map<string, WordFontMetrics & { face: string; advance: number; space: number }>();

function register(face: string, advance: number, space: number, lineEm: number, descentEm: number, ...aliases: string[]) {
  const metrics = { face, advance, space, lineEm, descentEm };
  for (const name of [face, ...aliases]) hangulFonts.set(name.toLowerCase(), metrics);
}

register("맑은 고딕", 1, 720 / 2048, 2724 / 2048, 495 / 2048, "Malgun Gothic", "MalgunGothic");
register("나눔고딕", 940 / 1000, 280 / 1000, 1150 / 1000, 230 / 1000, "Nanum Gothic", "NanumGothic");
register("나눔명조", 973 / 1024, 307 / 1024, 1178 / 1024, 236 / 1024, "Nanum Myeongjo", "NanumMyeongjo");
register("Apple SD 산돌고딕 Neo", 865 / 1000, 263 / 1000, 1200 / 1000, 300 / 1000, "Apple SD Gothic Neo", "AppleSDGothicNeo-Regular");

export function hangulFont(name?: string) {
  return name ? hangulFonts.get(name.trim().toLowerCase()) : undefined;
}

// A modern Hangul syllable can be stored as L + V [+ T] or LV + T.
const modernSyllable = /[\u1100-\u1112][\u1161-\u1175][\u11a8-\u11c2]?|[가-힣][\u11a8-\u11c2]/gu;

/** Compose modern syllables for measuring only. Compatibility and historic jamo are left intact. */
export function composeModernHangul(text: string, offsets?: number[]) {
  let next = 0;
  const composed = text.replace(modernSyllable, (group: string, index: number) => {
    const syllable = group.normalize("NFC");
    if (!offsets || syllable.length !== 1) return syllable;
    while (next < index) offsets.push(next++);
    offsets.push(index);
    next = index + group.length;
    return syllable;
  });
  if (offsets && next) while (next <= text.length) offsets.push(next++);
  return composed;
}

// A syllable spanning run boundaries takes its advance from its first run.
// Line breaks still index the original UTF-16 text.
export function wordHangulProjection<T extends { text: string }>(source: T[]) {
  if (!source.some(r => /[\u1161-\u1175\u11a8-\u11c2]/u.test(r.text))) return;
  const text = source.map(r => r.text).join("");
  const offsets: number[] = [];
  const composed = composeModernHangul(text, offsets);
  if (!offsets.length) return;
  let end = 0, index = 0;
  const runs = source.map(run => {
    end += run.text.length;
    const start = index;
    while (offsets[index] < end) index++;
    const part = composed.slice(start, index);
    return part === run.text ? run : { ...run, text: part };
  });
  return { runs, offsets };
}

/** Materialize HWPX character styles before splitting runs by script or hard break. */
export function expandHangulRatios(runs: CanvasTextRun[]): CanvasTextRun[] {
  if (!runs.some(r => r.hwpxHangulRatioChanges?.length)) return runs;
  return runs.flatMap(run => {
    const { hwpxHangulRatioChanges: changes, ...style } = run;
    if (!changes?.length || run.inlinePicture) return [style];
    const parts: CanvasTextRun[] = [];
    let start = 0, ratio = run.hwpxHangulRatioPct;
    for (const change of changes) {
      if (change.start <= start) continue;
      if (change.start >= run.text.length) break;
      parts.push({ ...style, text: run.text.slice(start, change.start), hwpxHangulRatioPct: ratio });
      start = change.start;
      ratio = change.ratioPct;
    }
    parts.push({ ...style, text: run.text.slice(start), hwpxHangulRatioPct: ratio });
    return parts;
  });
}

// Mac Word measures Hangul at 1.30em under the localized name and
// 1.50em under the two English names. Keep the same HWPX family.
const localizedMyeongjo = { lineEm: 1, descentEm: 0.15 };
const appleGothic = { lineEm: 1216 / 1000, descentEm: 325 / 1000 };
export function wordFontMetrics(name?: string): WordFontMetrics | undefined {
  switch (name?.trim().toLowerCase()) {
    case "나눔명조": return localizedMyeongjo;
    case "applegothic": return appleGothic;
    default: return hangulFont(name);
  }
}

// These Latin faces need a substitute for Hangul. Word's measured line
// height is consistent across them, even when the host picks different
// glyphs. Never replace the named face or use it to infer other scripts.
export function usesWordHangulFallback(name?: string) {
  return /^(?:arial|times new roman|courier new|calibri|helvetica)$/i.test(name?.trim() ?? "");
}

// HWPX has one Latin slot. Word can give accented Latin letters, Greek and
// Cyrillic a different face from ASCII. A combining mark stays with its base.
const highAnsi = /((?:(?![\x00-\x7F])[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\u2010-\u2027\u20A0-\u20CF]\p{M}*)+)/gu;

/** Use the same spans for measurement and output while retaining the original Canvas run. */
export function scriptFontRuns(runs: CanvasTextRun[]): CanvasTextRun[] {
  if (!runs.some(r => r.highAnsiFontFamily && r.highAnsiFontFamily !== r.fontFamily)) return runs;
  return runs.flatMap(run => {
    if (!run.highAnsiFontFamily || run.highAnsiFontFamily === run.fontFamily) return [run];
    const parts = run.text.split(highAnsi);
    if (parts.length === 1) return [run];
    const spans: CanvasTextRun[] = [];
    for (const [i, text] of parts.entries()) {
      if (!text) continue;
      spans.push({
        ...run, text, fontFamily: i % 2 ? run.highAnsiFontFamily : run.fontFamily,
        inlinePicture: spans.length ? undefined : run.inlinePicture,
        listTabWidthPt: i === parts.length - 1 ? run.listTabWidthPt : undefined,
      });
    }
    return spans;
  });
}

export function resolveEastAsiaFont(fontFamily?: string): { ascii: string; eastAsia: string } {
  if (!fontFamily) {
    return { ascii: "Pretendard", eastAsia: "맑은 고딕" };
  }
  const f = fontFamily.trim();
  const isKoreanFont =
    f.includes("맑은 고딕") ||
    f.includes("Malgun") ||
    f.includes("Pretendard") ||
    f.includes("Noto Sans KR") ||
    f.includes("Nanum") ||
    f.includes("나눔") ||
    f.includes("돋움") ||
    f.includes("Dotum") ||
    f.includes("굴림") ||
    f.includes("Gulim") ||
    f.includes("바탕") ||
    f.includes("Batang") ||
    f.includes("Gungsuh") ||
    f.includes("KoPub");

  if (isKoreanFont) {
    return { ascii: f, eastAsia: f };
  }
  return { ascii: f, eastAsia: "맑은 고딕" };
}
