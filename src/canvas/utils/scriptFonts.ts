import type { CanvasTextRun } from "../types.js";

/** Precomposed Hangul advance in em, measured from regular and bold fonts.
 * Hancom Viewer recognizes localized family names for these faces. Keep the
 * original spelling in Canvas so a DOCX export can reuse the Word font. */
const hangulFonts = new Map<string, { face: string; advance: number; lineEm: number }>();

function register(face: string, advance: number, lineEm: number, ...aliases: string[]) {
  const metrics = { face, advance, lineEm };
  for (const name of [face, ...aliases]) hangulFonts.set(name.toLowerCase(), metrics);
}

// Horizontal font header ascent + absolute descent + line gap, in em.
register("맑은 고딕", 1, 2724 / 2048, "Malgun Gothic", "MalgunGothic");
register("나눔고딕", 940 / 1000, 1150 / 1000, "Nanum Gothic", "NanumGothic");
register("나눔명조", 973 / 1024, 1178 / 1024, "Nanum Myeongjo", "NanumMyeongjo");
register("Apple SD 산돌고딕 Neo", 865 / 1000, 1200 / 1000, "Apple SD Gothic Neo", "AppleSDGothicNeo-Regular");

export function hangulFont(name?: string) {
  return name ? hangulFonts.get(name.trim().toLowerCase()) : undefined;
}

export function wordFontLineEm(name?: string) {
  // AppleGothic has a measured pitch but still uses the default width model.
  return name?.trim().toLowerCase() === "applegothic" ? 1216 / 1000 : hangulFont(name)?.lineEm;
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
