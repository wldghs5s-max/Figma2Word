import type { CanvasTextRun } from "../types.js";

/** Text-only inline fragments use their own ID as the VML title. Body
 * paragraph continuations retain their original block number instead. */
export function wordParagraphTitle(id?: string): string | undefined {
  if (id && /^inline_\d+_\d+_\d+(?:_span_\d+)?$/.test(id)) return id;
  const block = id?.match(/^flow_p_\d+_(\d+)(?:_part_\d+)?(?:_tail)?$/)?.[1];
  return block === undefined ? undefined : `Flow Paragraph ${block}`;
}

/** Keep the editable run stream authoritative. A replacement that removed or
 * changed the boundary markers is ordinary text, not a stale list of paragraphs. */
export function wordShapeParagraphs(runs: CanvasTextRun[]) {
  if (!runs.at(-1)?.shapeParagraphEnd) return;
  const result: { runs: CanvasTextRun[]; layout: NonNullable<CanvasTextRun["shapeParagraphEnd"]> }[] = [];
  let start = 0;
  for (const [i, run] of runs.entries()) {
    if (!run.shapeParagraphEnd) continue;
    if (run.text !== (i === runs.length - 1 ? "" : "\n")) return;
    result.push({ runs: runs.slice(start, i), layout: run.shapeParagraphEnd });
    start = i + 1;
  }
  return result;
}
