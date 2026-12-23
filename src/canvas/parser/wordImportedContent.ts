import type JSZip from "jszip";
import { parseXmlAttributes } from "./wordXml.js";

function loss(reason: string): never {
  throw new Error("[CONTENT_LOSS] Word altChunk: " + reason);
}

function textParagraphs(bytes: Uint8Array, type: string) {
  const [mime, ...parameters] = type.split(";").map(x => x.trim().toLowerCase());
  if (mime !== "text/plain") return loss("only plain text imports are supported.");
  const charset = parameters.find(x => x.startsWith("charset="))?.slice(8).replace(/"/g, "");
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" :
    bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" :
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8" : charset ?? "utf-8";
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return loss("invalid or unsupported text encoding.");
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(text)) return loss("invalid text characters.");
  // An attachment is character data, never a second source of document markup.
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .split(/\r\n?|\n/).map(line =>
      '<w:p><w:r><w:t xml:space="preserve">' +
      line.replace(/\t/g, '</w:t><w:tab/><w:t xml:space="preserve">') +
      '</w:t></w:r></w:p>').join("");
}

function localPart(folder: string, target: string) {
  if (!target || /[:?#\\]/.test(target) || target.startsWith("//")) return loss("not a local package part.");
  const parts = target.startsWith("/") ? [] : folder.split("/").filter(Boolean);
  for (const segment of target.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return loss("invalid package path.");
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

/** Resolve only references that survived revision, shape and visibility selection.
 * Each story has its own relationship IDs, including headers and notes. */
export async function expandWordImports(
  visible: string, source: string, zip: JSZip,
  readXml: (file: JSZip.JSZipObject | null) => Promise<string>,
  contentType: (part: string) => string | undefined
) {
  const folder = source.slice(0, source.lastIndexOf("/") + 1);
  const rels = await readXml(zip.file(folder + "_rels/" + source.slice(folder.length) + ".rels"));
  const byId = new Map<string, Record<string, string> | null>();
  for (const [tag] of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const attrs = parseXmlAttributes(tag);
    byId.set(attrs.Id, byId.has(attrs.Id) ? null : attrs);
  }
  const cache = new Map<string, string>();
  const output: string[] = [];
  let cursor = 0;
  for (const m of visible.matchAll(/<w:altChunk\b[^>]*?(?:\/>|>[\s\S]*?<\/w:altChunk>)/g)) {
    const id = parseXmlAttributes(m[0].split(">", 1)[0])["r:id"];
    const rel = byId.get(id);
    if (!id || !rel || !/\/afchunk$/i.test(rel.Type) || (rel.TargetMode && rel.TargetMode !== "Internal")) {
      return loss("missing, ambiguous or external relationship.");
    }
    const part = localPart(folder, rel.Target);
    if (!cache.has(part)) {
      const file = zip.file(part);
      if (!file) return loss("missing embedded attachment.");
      cache.set(part, textParagraphs(await file.async("uint8array"), contentType(part) ?? ""));
    }
    output.push(visible.slice(cursor, m.index), cache.get(part)!);
    cursor = m.index + m[0].length;
  }
  output.push(visible.slice(cursor));
  const result = output.join("");
  if (/<w:altChunk\b/.test(result)) return loss("incomplete reference.");
  return result;
}

// Only pairs checked against the Word PDF text layer. Private-use codes
// have different meanings in different fonts, even within one font family.
const wordGlyphs = new Map([
  ["wingdings:F0FC", "✓"], ["wingdings:F06C", "⚫"], ["wingdings:F06E", "◼"],
  ["wingdings:F0E0", "→"], ["wingdings:F0D8", "➢"], ["wingdings:F0A7", "▪"],
  ["wingdings:F0E8", "➔"], ["symbol:F0B7", "•"],
]);

export function readWordSymbol(tag: string) {
  const attrs = parseXmlAttributes(tag);
  const font = attrs["w:font"]?.trim(), hex = attrs["w:char"];
  if (!font || !hex || !/^[0-9a-f]{1,4}$/i.test(hex)) throw new Error("[CONTENT_LOSS] Invalid Word symbol.");
  const code = hex.toUpperCase().padStart(4, "0");
  const value = parseInt(code, 16);
  if (value < 32 || value >= 0xfffe || (value >= 0xd800 && value <= 0xdfff)) {
    throw new Error("[CONTENT_LOSS] Invalid Word symbol character.");
  }
  const mapped = wordGlyphs.get(font.toLowerCase() + ":" + code);
  const text = mapped ?? String.fromCharCode(value);
  const face = mapped ? "Segoe UI Symbol" : font;
  return { text, wordSymbol: { font, code, text }, fontFamily: face, eastAsiaFontFamily: face, highAnsiFontFamily: face };
}