import type { CanvasTextRun } from "../types.js";

/** Text-only inline fragments use their own ID as the VML title. Body
 * paragraph continuations retain their original block number instead. */
export function wordParagraphTitle(id?: string): string | undefined {
  if (id && /^inline_\d+_\d+_\d+(?:_span_\d+)?$/.test(id)) return id;
  const block = id?.match(/^flow_p_\d+_(\d+)(?:_part_\d+)?(?:_tail)?$/)?.[1];
  return block === undefined ? undefined : `Flow Paragraph ${block}`;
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
