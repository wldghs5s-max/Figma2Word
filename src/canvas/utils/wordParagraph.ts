/** Page continuations retain their original block number in the VML title. */
export function wordParagraphTitle(id?: string): string | undefined {
  const block = id?.match(/^flow_p_\d+_(\d+)(?:_part_\d+)?(?:_tail)?$/)?.[1];
  return block === undefined ? undefined : `Flow Paragraph ${block}`;
}
