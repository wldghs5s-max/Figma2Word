import { ptToHwpu } from "../types.js";

const namespace = "urn:figma2word:canvas";
const compatibility = "http://schemas.openxmlformats.org/markup-compatibility/2006";

// Word sizes are half-points. Keep the original value on its own size tag
// so that run splitting, removal and reordering cannot shift it to a peer.
export function fontSizeHint(points: number): string {
  const half = Math.round(points * 2);
  if (!Number.isFinite(points) || half < 1 || ptToHwpu(points) === half * 50) return "";
  return ` xmlns:mc="${compatibility}" xmlns:f2w="${namespace}" mc:Ignorable="f2w" f2w:sizePt="${points}"`;
}

export function readWordFontSize(attrs: Record<string, string>): number {
  const half = parseInt(attrs["w:val"], 10);
  if (attrs["xmlns:f2w"] === namespace && attrs["xmlns:mc"] === compatibility &&
      attrs["mc:Ignorable"] === "f2w" && attrs["f2w:sizePt"]) {
    const points = Number(attrs["f2w:sizePt"]);
    // Compare with the original Word projection, not a value rounded first
    // to hundredths. E.g. 8.249 pt and 8.25 pt straddle a half-point boundary.
    if (points > 0 && Number.isFinite(points) && Math.round(points * 2) === half) return points;
  }
  return half / 2;
}
