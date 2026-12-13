/** Quantize shared edges, not the individual sizes. Rounding only after
 * accumulation keeps the last edge at the actual fragment extent, including
 * when multiple rows share a fractional border or a column is scaled to fit. */
export function gridTrackSizes(sizes: number[], scale = 1): number[] {
  let sum = 0;
  let previous = 0;
  return sizes.map(size => {
    sum += size;
    // Allow for binary error at an exact half of a hundredth of a point.
    const edge = Math.round(sum * scale * 100 + 1e-8);
    const width = edge - previous;
    previous = edge;
    return width / 100;
  });
}
