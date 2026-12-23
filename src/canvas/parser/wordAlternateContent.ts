import { preferShapeFallback } from "./wordDrawingShape.js";
import { parseXmlAttributes } from "./wordXml.js";

const supported = new Set(["w", "w14", "wp", "wp14", "wps", "a", "pic", "v", "m"]);
interface Frame {
  selected?: string;
  fallback?: string;
  branch?: { kind: string; eligible: boolean; chunks: string[] };
}

function malformed(): never {
  throw new Error("[CONTENT_LOSS] Malformed Word compatibility alternatives.");
}

/** Reduce each AlternateContent to one representation before looking for
 * paragraphs, note references, hidden runs or media. Never splice material
 * from two branches, even if one of them is deliberately empty. */
export function selectWordAlternatives(xml: string) {
  if (!xml.includes("<mc:AlternateContent")) return xml;
  const frames: Frame[] = [];
  const result: string[] = [];
  function append(value: string) {
    const parent = frames.at(-1);
    if (!parent) result.push(value);
    else if (parent.branch) parent.branch.chunks.push(value);
    else if (value.trim()) malformed();
  }
  let cursor = 0;
  for (const m of xml.matchAll(/<(\/?)mc:(AlternateContent|Choice|Fallback)\b[^>]*>/g)) {
    const [tag, closing, kind] = m;
    append(xml.slice(cursor, m.index));
    cursor = m.index + tag.length;
    const frame = frames.at(-1);
    const empty = tag.endsWith("/>");
    if (kind === "AlternateContent") {
      if (!closing) {
        if (empty || (frame && !frame.branch) || frames.length >= 40) malformed();
        frames.push({});
      } else {
        if (!frame || frame.branch) malformed();
        frames.pop();
        const { selected, fallback } = frame;
        const useFallback = selected === undefined || (fallback?.trim() && preferShapeFallback(selected));
        append(useFallback ? fallback ?? "" : selected);
      }
      continue;
    }
    if (!frame) malformed();
    if (!closing) {
      if (frame.branch || frame.fallback !== undefined) malformed();
      const required = parseXmlAttributes(tag).Requires?.trim().split(/\s+/);
      const eligible = !!required?.every(prefix => supported.has(prefix));
      frame.branch = { kind, eligible, chunks: [] };
      if (!empty) continue;
    }
    if (!frame.branch || frame.branch.kind !== kind) malformed();
    if (kind === "Fallback") frame.fallback = frame.branch.chunks.join("");
    else if (frame.branch.eligible && frame.selected === undefined) frame.selected = frame.branch.chunks.join("");
    frame.branch = undefined;
  }
  if (frames.length) malformed();
  result.push(xml.slice(cursor));
  return result.join("");
}
