import { ptToHwpu } from "../types.js";

const namespace = "urn:figma2word:canvas";
const compatibility = "http://schemas.openxmlformats.org/markup-compatibility/2006";

const hintAttributes = ' xmlns:mc="' + compatibility + '" xmlns:f2w="' + namespace + '" mc:Ignorable="f2w"';

function hasHint(attrs: Record<string, string>) {
  return attrs["xmlns:f2w"] === namespace && attrs["xmlns:mc"] === compatibility &&
    attrs["mc:Ignorable"] === "f2w";
}

// A fallback face may require a narrower Word label. Ignore only that
// unchanged projection on reimport, while honoring any later width edit.
export function autoFitHint(scale: number) {
  return hintAttributes + ' f2w:fitPct="' + scale + '"';
}

export function readWordScale(attrs: Record<string, string>): { textScalePct?: number; wordFitScalePct?: number } | undefined {
  const value = Number(attrs["w:val"]?.replace(/%$/, ""));
  if (!Number.isInteger(value) || value < 1 || value > 600) return;
  return hasHint(attrs) && Number(attrs["f2w:fitPct"]) === value
    ? { wordFitScalePct: value } : { textScalePct: value };
}

// Word sizes are half-points. Keep the original value on its own size tag
// so that run splitting, removal and reordering cannot shift it to a peer.
export function fontSizeHint(points: number): string {
  const half = Math.round(points * 2);
  if (!Number.isFinite(points) || half < 1 || ptToHwpu(points) === half * 50) return "";
  return hintAttributes + ' f2w:sizePt="' + points + '"';
}

export function readWordFontSize(attrs: Record<string, string>): number {
  const half = parseInt(attrs["w:val"], 10);
  if (hasHint(attrs) && attrs["f2w:sizePt"]) {
    const points = Number(attrs["f2w:sizePt"]);
    // Compare with the original Word projection, not a value rounded first
    // to hundredths. E.g. 8.249 pt and 8.25 pt straddle a half-point boundary.
    if (points > 0 && Number.isFinite(points) && Math.round(points * 2) === half) return points;
  }
  return half / 2;
}
