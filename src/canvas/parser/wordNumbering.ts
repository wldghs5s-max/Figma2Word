import { isWordToggleEnabled, parseXmlAttributes } from "./wordXml.js";
import { readWordFontSize } from "../utils/wordFontSize.js";
import { WordThemeColors } from "./wordThemeColors.js";
import { wordTextWidth } from "./wordTextLayout.js";
import { wordIndentProperties, type WordIndent } from "./wordIndent.js";
import type { CanvasTextRun } from "../types.js";

function tagAttributes(xml: string, name: string) {
  return parseXmlAttributes(xml.match(new RegExp("<w:" + name + "\\b[^>]*>"))?.[0] ?? "");
}

export function wordListProperties(pPr: string) {
  const numPr = pPr.match(/<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/)?.[1] ?? "";
  const numId = tagAttributes(numPr, "numId")["w:val"];
  const ilvl = tagAttributes(numPr, "ilvl")["w:val"];
  return { ...(numId !== undefined && { numId }), ...(ilvl !== undefined && { listLevel: Number(ilvl) }) };
}

type MarkerStyle = Pick<CanvasTextRun, "fontSizePt" | "fontWeight" | "color" | "italic">;

function readLevel(xml: string, theme: WordThemeColors) {
  const value = (name: string) => tagAttributes(xml, name)["w:val"];
  const indent = wordIndentProperties(xml);
  const fonts = tagAttributes(xml, "rFonts");
  const props = xml.match(/<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/)?.[1] ?? "";
  const size = readWordFontSize(tagAttributes(props, "sz"));
  const bold = isWordToggleEnabled(props, "w:b");
  const italic = isWordToggleEnabled(props, "w:i");
  const color = theme.resolve(tagAttributes(props, "color"), "val");
  // Level formatting overrides just the marker. Preserve explicit toggle
  // resets without clearing inherited values for absent properties.
  const markerStyle: MarkerStyle = {};
  if (size > 0 && Number.isFinite(size)) markerStyle.fontSizePt = size;
  if (bold !== undefined) markerStyle.fontWeight = bold ? 700 : 400;
  if (italic !== undefined) markerStyle.italic = italic;
  if (color) markerStyle.color = color;
  return {
    start: Number(value("start") ?? 0),
    format: value("numFmt") ?? "decimal",
    pattern: value("lvlText") ?? "",
    suffix: value("suff") ?? "tab",
    restart: value("lvlRestart"),
    legal: /<w:isLgl\b/.test(xml) && !/^(0|off|false)$/.test(value("isLgl") ?? ""),
    left: indent.leftTwips ?? 0,
    right: indent.rightTwips ?? 0,
    hanging: -(indent.firstLineTwips ?? 0),
    font: fonts["w:ascii"] ?? fonts["w:hAnsi"],
    markerStyle,
  };
}

type Level = ReturnType<typeof readLevel>;

export function formatWordCounter(n: number, format: string) {
  if (format === "decimalZero") return String(n).padStart(2, "0");
  if (n < 1 || n > 3999) return String(n);
  if (format === "ganada") return "가나다라마바사아자차카타파하"[(n - 1) % 14];
  if (format === "chosung") return "ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ"[(n - 1) % 14];
  if (format === "upperLetter" || format === "lowerLetter") {
    const first = format === "upperLetter" ? 65 : 97;
    return String.fromCharCode(first + (n - 1) % 26).repeat(Math.ceil(n / 26));
  }
  if (format === "upperRoman" || format === "lowerRoman") {
    let roman = "";
    for (const [value, token] of [[1000,"M"],[900,"CM"],[500,"D"],[400,"CD"],[100,"C"],[90,"XC"],
      [50,"L"],[40,"XL"],[10,"X"],[9,"IX"],[5,"V"],[4,"IV"],[1,"I"]] as const) {
      roman += token.repeat(Math.floor(n / value));
      n %= value;
    }
    return format === "upperRoman" ? roman : roman.toLowerCase();
  }
  return String(n);
}

export interface WordListLabel {
  text: string;
  fontFamily?: string;
  markerStyle?: MarkerStyle;
  leftTwips: number;
  hangingTwips: number;
  rightTwips?: number;
  tab?: boolean;
}

export function prependListLabel(
  runs: CanvasTextRun[], label?: WordListLabel, firstLinePt = 0, emptyStyle?: () => Omit<CanvasTextRun, "text">
) {
  if (!label?.text) return;
  // A label can be the only text on the line. It still has the paragraph's
  // spacing and the formatting of its mark, without an extra empty run.
  const style = runs.find(run => !run.inlinePicture) ?? emptyStyle?.();
  const marker: CanvasTextRun = { ...style, ...label.markerStyle, text: label.text };
  if (label.fontFamily) marker.fontFamily = label.fontFamily;
  if (label.tab && firstLinePt < 0) {
    const gap = -firstLinePt - wordTextWidth([marker], true);
    if (gap > 0) marker.listTabWidthPt = gap;
  }
  runs.unshift(marker);
}

/** An exported label has one left tab stop at the continuation indent.
 * Leave ordinary tabs, leaders and ambiguous tab sets to the usual fallback. */
export function hangingTabGap(xml: string, style: WordIndent, label: CanvasTextRun[]) {
  const hanging = -(style.firstLineTwips ?? 0);
  if (hanging <= 0 || (style.leftTwips ?? 0) < hanging) return;
  const tabs = xml.match(/<w:tabs\b[^>]*>([\s\S]*?)<\/w:tabs>/)?.[1] ?? "";
  const stops = tabs.match(/<w:tab\b[^>]*>/g);
  if (stops?.length !== 1) return;
  const stop = parseXmlAttributes(stops[0]);
  if (stop["w:val"] !== "left" || Number(stop["w:pos"]) !== style.leftTwips) return;
  if (stop["w:leader"] && stop["w:leader"] !== "none") return;
  if (!label.some(r => r.text.trim()) || label.some(r => /[\r\n]/.test(r.text))) return;
  const gap = hanging / 20 - wordTextWidth(label);
  if (gap > 0) return gap;
}

/** Numbering is shared across body blocks, including paragraphs nested in table cells. */
export class WordNumbering {
  private lists = new Map<string, { levels: Map<number, Level>; values: Map<number, number> }>();

  constructor(xml: string, theme = new WordThemeColors("", "")) {
    const definitions = new Map<string, Map<number, Level>>();
    for (const [, attrs, body] of xml.matchAll(/<w:abstractNum\b([^>]*)>([\s\S]*?)<\/w:abstractNum>/g)) {
      const levels = new Map<number, Level>();
      for (const [, levelAttrs, levelBody] of body.matchAll(/<w:lvl\b([^>]*)>([\s\S]*?)<\/w:lvl>/g)) {
        levels.set(Number(parseXmlAttributes(levelAttrs)["w:ilvl"]), readLevel(levelBody, theme));
      }
      definitions.set(parseXmlAttributes(attrs)["w:abstractNumId"], levels);
    }
    for (const [, attrs, body] of xml.matchAll(/<w:num\b([^>]*)>([\s\S]*?)<\/w:num>/g)) {
      const levels = new Map(definitions.get(tagAttributes(body, "abstractNumId")["w:val"]));
      for (const [, levelAttrs, overrides] of body.matchAll(/<w:lvlOverride\b([^>]*)>([\s\S]*?)<\/w:lvlOverride>/g)) {
        const index = Number(parseXmlAttributes(levelAttrs)["w:ilvl"]);
        const detail = overrides.match(/<w:lvl\b[^>]*>([\s\S]*?)<\/w:lvl>/);
        const level = detail ? readLevel(detail[1], theme) : levels.get(index);
        const start = tagAttributes(overrides, "startOverride")["w:val"];
        if (level) levels.set(index, start === undefined ? level : { ...level, start: Number(start) });
      }
      this.lists.set(parseXmlAttributes(attrs)["w:numId"], { levels, values: new Map() });
    }
  }

  next({ numId, listLevel = 0 }: { numId?: string; listLevel?: number }): WordListLabel | undefined {
    if (!numId || numId === "0") return;
    const list = this.lists.get(numId);
    const level = list?.levels.get(listLevel);
    if (!list || !level) return { text: "• ", leftTwips: 0, hangingTwips: 0 };
    for (const [index, child] of list.levels) {
      const restart = Number(child.restart ?? index);
      if (index > listLevel && (restart > index ? index : restart) === listLevel + 1) list.values.delete(index);
    }
    list.values.set(listLevel, (list.values.get(listLevel) ?? level.start - 1) + 1);
    const label = level.format === "none" ? "" : level.pattern.replace(/%([1-9])/g, (_, digit) => {
      const index = Number(digit) - 1;
      const referenced = list.levels.get(index);
      if (!referenced || index > listLevel) return "";
      return formatWordCounter(list.values.get(index) ?? referenced.start, level.legal ? "decimal" : referenced.format);
    });
    const symbolBullet = level.font?.toLowerCase() === "symbol" && label === "\uF0B7";
    return {
      text: (symbolBullet ? "•" : label) + (label && level.suffix !== "nothing" ? " " : ""),
      fontFamily: symbolBullet ? undefined : level.font,
      markerStyle: level.markerStyle,
      leftTwips: level.left, rightTwips: level.right, hangingTwips: level.hanging, tab: level.suffix === "tab",
    };
  }
}
