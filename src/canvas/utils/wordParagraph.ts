/** Text-only inline fragments use their own ID as the VML title. Body
 * paragraph continuations retain their original block number instead. */
export function wordParagraphTitle(id?: string): string | undefined {
  if (id && /^inline_\d+_\d+_\d+(?:_span_\d+)?$/.test(id)) return id;
  const block = id?.match(/^flow_p_\d+_(\d+)(?:_part_\d+)?(?:_tail)?$/)?.[1];
  return block === undefined ? undefined : `Flow Paragraph ${block}`;
}
