import type { CanvasParagraphIndent } from "../types.js";
import type { WordListLabel } from "./wordNumbering.js";
import { parseXmlAttributes } from "./wordXml.js";

/** Keep attributes independent so style inheritance can distinguish omission from zero. */
export interface WordIndent {
  leftTwips?: number;
  rightTwips?: number;
  firstLineTwips?: number;
}

export function wordIndentProperties(pPr: string): WordIndent {
  const tag = pPr.match(/<w:ind\b[^>]*>/)?.[0];
  if (!tag) return {};
  const attrs = parseXmlAttributes(tag);
  const left = Number(attrs["w:start"] ?? attrs["w:left"]);
  const right = Number(attrs["w:end"] ?? attrs["w:right"]);
  const first = attrs["w:hanging"] !== undefined ? -Number(attrs["w:hanging"]) : Number(attrs["w:firstLine"]);
  return {
    ...(Number.isFinite(left) && { leftTwips: left }),
    ...(Number.isFinite(right) && { rightTwips: right }),
    ...(Number.isFinite(first) && { firstLineTwips: first }),
  };
}

/** Word measures the first line relative to the following lines. Hancom insets the outermost line. */
export function wordIndent(
  style: WordIndent, label: WordListLabel | undefined, width: number, continuation = false
): CanvasParagraphIndent {
  const left = (style.leftTwips ?? label?.leftTwips ?? 0) / 20;
  const right = (style.rightTwips ?? label?.rightTwips ?? 0) / 20;
  const first = continuation ? 0 : (style.firstLineTwips ?? -(label?.hangingTwips ?? 0)) / 20;
  const limit = Math.max(0, width - 1);
  const rightPt = Math.min(limit, Math.max(0, right));
  const inset = (n: number) => Math.min(limit - rightPt, Math.max(0, n));
  const firstLeft = inset(left + first);
  const followingLeft = inset(left);
  return { leftPt: Math.min(firstLeft, followingLeft), rightPt, firstLinePt: firstLeft - followingLeft };
}

export function continuedIndent(indent?: CanvasParagraphIndent): CanvasParagraphIndent | undefined {
  if (!indent?.firstLinePt) return indent;
  return { ...indent, leftPt: indent.leftPt + Math.max(0, -indent.firstLinePt), firstLinePt: 0 };
}

/** Keep the paragraph editable when a rounded glyph would otherwise undo a soft wrap. */
export function measuredIndent(indent: CanvasParagraphIndent | undefined, lines: { wrapInsetPt?: number }[]) {
  const inset = lines.reduce((max, line) => Math.max(max, line.wrapInsetPt ?? 0), 0);
  if (!inset) return indent;
  return { leftPt: indent?.leftPt ?? 0, rightPt: (indent?.rightPt ?? 0) + inset, firstLinePt: indent?.firstLinePt ?? 0 };
}

/** Place shared margins on the body text box. Cell paragraphs keep them inside their cell. */
export function wordTextBox(left: number, width: number, indent?: CanvasParagraphIndent) {
  const { leftPt = 0, rightPt = 0, firstLinePt = 0 } = indent ?? {};
  const boxWidth = width - leftPt - rightPt;
  return {
    x: left + leftPt, width: boxWidth,
    firstWidth: boxWidth - Math.max(0, firstLinePt),
    followingWidth: boxWidth - Math.max(0, -firstLinePt),
    paragraphIndent: firstLinePt ? { leftPt: 0, rightPt: 0, firstLinePt } : undefined,
  };
}
