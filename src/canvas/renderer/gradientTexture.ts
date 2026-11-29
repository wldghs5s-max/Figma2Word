import { encodePng } from "../../parser/geometryRaster.js";
import type { CanvasGradient } from "../types.js";

/** t = ax + by + c is the stop position at a point in the shape's unit box. */
function gradientAxis(gradient: CanvasGradient): [number, number, number] {
  const h = gradient.handles;
  if (h?.length === 3 && h.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))) {
    const [origin, end, across] = h;
    const vx = across.x - origin.x, vy = across.y - origin.y;
    const det = (end.x - origin.x) * vy - (end.y - origin.y) * vx;
    if (Math.abs(det) > 1e-8) return [vy / det, -vx / det, (origin.y * vx - origin.x * vy) / det];
  }
  // Word's VML describes a direction across the complete shape.
  const angle = (270 - (gradient.angle ?? 270)) * Math.PI / 180;
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const span = Math.abs(dx) + Math.abs(dy);
  return [dx / span, dy / span, 0.5 - (dx + dy) / (2 * span)];
}

export function multiStopTexture(gradient: CanvasGradient): Uint8Array | undefined {
  if (gradient.type !== "linear" || gradient.stops.length < 3 || !Number.isFinite(gradient.angle ?? 0)) return;
  if (!gradient.stops.every(s => /^#?[\da-f]{6}$/i.test(s.color) && (s.opacity ?? 1) === 1 &&
    Number.isFinite(s.position) && s.position >= 0 && s.position <= 1)) return;
  const stops = gradient.stops.map(s => {
    const hex = s.color.replace("#", "");
    return { position: s.position, rgb: [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)) };
  }).sort((a, b) => a.position - b.position);
  const [a, b, c] = gradientAxis(gradient);
  const width = Math.abs(a) < 1e-8 ? 1 : 256, height = Math.abs(b) < 1e-8 ? 1 : 256;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    // Advance through sorted stops once per scanline, including reversed ramps.
    let left = 0;
    for (let i = 0; i < width; i++) {
      const x = a >= 0 ? i : width - i - 1;
      const t = a * x / Math.max(width - 1, 1) + b * y / Math.max(height - 1, 1) + c;
      while (left + 1 < stops.length && stops[left + 1].position <= t) left++;
      const from = stops[left], to = stops[Math.min(left + 1, stops.length - 1)];
      const amount = to.position > from.position ? Math.max(0, Math.min(1, (t - from.position) / (to.position - from.position))) : 0;
      const offset = (y * width + x) * 4;
      for (let k = 0; k < 3; k++) pixels[offset + k] = Math.round(from.rgb[k] + (to.rgb[k] - from.rgb[k]) * amount);
      pixels[offset + 3] = 255;
    }
  }
  return encodePng(pixels, width, height);
}
