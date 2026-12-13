import { hwpuToPt, ptToHwpu, type CanvasElement, type CanvasTextRun } from "../types.js";

/** Text-only inline fragments use their own ID as the VML title. Body
 * paragraph continuations retain their original block number instead. */
export function wordParagraphTitle(id?: string): string | undefined {
  if (id && /^inline_\d+_\d+_\d+(?:_span_\d+)?$/.test(id)) return id;
  const block = id?.match(/^flow_p_\d+_(\d+)(?:_part_\d+)?(?:_tail)?$/)?.[1];
  return block === undefined ? undefined : `Flow Paragraph ${block}`;
}

export function wordWidthAllowance(widthPt: number) {
  return Math.max(2, Math.min(8, widthPt * 0.025));
}

/** A Word paragraph can gain up to 8pt of horizontal tolerance on
 * export. Retain both widths in hundredths of a point so a later resize
 * invalidates the original line width. */
export function wordWidthSuffix(contentPt: number, boxPt: number) {
  const content = ptToHwpu(contentPt), box = ptToHwpu(boxPt);
  // Clipping can reduce the allowance. One partial unit can round up.
  const limit = Math.ceil(wordWidthAllowance(hwpuToPt(content)) * 100);
  if (!(content > 0 && content < box && box < 1_000_000 && box - content <= limit)) return "";
  return "_cw" + content + "_" + box;
}

export function readWordWidthHint(id: string) {
  const match = id.match(/^(s_\d+_\d+)_cw([1-9]\d{0,5})_([1-9]\d{0,5})$/);
  if (!match) return;
  const contentPt = hwpuToPt(Number(match[2])), boxPt = hwpuToPt(Number(match[3]));
  if (!wordWidthSuffix(contentPt, boxPt)) return;
  return { shapeId: match[1], lineWidth: { contentPt, boxPt } };
}

export function wordContentWidth(elem: CanvasElement, boxPt: number) {
  const hint = elem.wordLineWidth;
  if (hint && elem.wordBoxWrap === "none" && elem.unfittedWordWrap !== undefined &&
      (elem.name || elem.id) === wordParagraphTitle(elem.id) &&
      ptToHwpu(boxPt) === ptToHwpu(hint.boxPt)) return hint.contentPt;
  return boxPt;
}

type ShapeParagraph = { runs: CanvasTextRun[]; layout: NonNullable<CanvasTextRun["shapeParagraphEnd"]> };

/** Keep the editable run stream authoritative when the text changes. */
export function wordShapeParagraphs(
  runs: CanvasTextRun[], align: ShapeParagraph["layout"]["align"] = "left"
): ShapeParagraph[] | undefined {
  // Word applies spacing and right indents to whole paragraphs. Promote
  // just the final break at export, leaving the editable source run intact.
  const run = runs[0];
  if (runs.length === 1 && run.pictureOnLastLine && run.lineHeightRule === "exact") {
    const lines = run.text.split(/\r\n?|\n/);
    if (lines.length < 2 || lines.some(line => !line)) return;
    const { rightPt, beforePt } = run.pictureOnLastLine;
    const layout = { align, lineHeightPt: run.lineHeightPt, lineHeightRule: run.lineHeightRule,
      fontSizePt: run.fontSizePt, spaceBeforePt: 0, spaceAfterPt: 0 };
    const last = lines.pop()!;
    const fragment = (text: string) => [{ ...run, text, pictureOnLastLine: undefined }];
    return [
      { runs: fragment(lines.join("\n")), layout },
      { runs: fragment(last), layout: { ...layout, spaceBeforePt: beforePt,
        paragraphIndent: { leftPt: 0, rightPt, firstLinePt: 0 } } },
    ];
  }
  if (!runs.at(-1)?.shapeParagraphEnd) return;
  const result: ShapeParagraph[] = [];
  let start = 0;
  for (const [i, run] of runs.entries()) {
    if (!run.shapeParagraphEnd) continue;
    if (run.text !== (i === runs.length - 1 ? "" : "\n")) return;
    result.push({ runs: runs.slice(start, i), layout: run.shapeParagraphEnd });
    start = i + 1;
  }
  return result;
}
