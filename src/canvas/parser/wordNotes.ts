import type { CanvasWordNote } from "../types.js";
import { parseXmlAttributes } from "./wordXml.js";

type Kind = CanvasWordNote["kind"];
const reference = /<w:(footnote|endnote)Reference\b[^>]*?(?:\/>|>\s*<\/w:\1Reference>)/g;
const definition = /<w:(footnote|endnote)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/w:\1>)/g;

function noteId(attrs: Record<string, string>) {
  const raw = attrs["w:id"];
  if (/^[+-]?\d+$/.test(raw)) return String(BigInt(raw));
}

/** Feed both existing layout engines editable paragraphs, rather than
 * dropping out-of-line stories. Number only visible, referenced notes.
 * Footnote and endnote IDs are independent and can start at zero. */
export async function collectWordNotes(
  blocks: { xml: string }[], read: (kind: Kind) => Promise<string>
) {
  const byKind = { footnote: new Map<string, CanvasWordNote>(), endnote: new Map<string, CanvasWordNote>() };
  for (const block of blocks) {
    block.xml = block.xml.replace(reference, (tag, kind: Kind) => {
      const id = noteId(parseXmlAttributes(tag));
      if (!id) throw new Error("[CONTENT_LOSS] Invalid Word note reference.");
      const notes = byKind[kind];
      const marker = "[" + (kind === "footnote" ? "F" : "E") + (notes.size + 1) + "]";
      const note = notes.get(id) ?? { kind, sourceId: id, references: 0, marker, placement: "appendix" };
      note.references++;
      notes.set(id, note);
      return "<w:t>" + note.marker + "</w:t>";
    });
  }
  const groups = [];
  for (const kind of ["footnote", "endnote"] as const) {
    const notes = byKind[kind];
    if (!notes.size) continue;
    const xml = await read(kind);
    const bodies = new Map<string, string>();
    for (const [, type, props, content] of xml.matchAll(definition)) {
      if (type !== kind) continue;
      const attrs = parseXmlAttributes(props);
      const id = noteId(attrs);
      if (!id || !notes.has(id) || (attrs["w:type"] && attrs["w:type"] !== "normal")) continue;
      if (bodies.has(id)) throw new Error("[CONTENT_LOSS] Duplicate " + kind + " definition.");
      bodies.set(id, content ?? "");
    }
    const entries = [...notes.values()].map(note => {
      const body = bodies.get(note.sourceId);
      if (!body) throw new Error("[CONTENT_LOSS] Missing " + kind + " definition for " + note.marker);
      return { note, body };
    });
    groups.push({ kind, entries });
  }
  return groups;
}

/** Insert the appendix marker after filtering hidden runs and revisions.
 * Preserve paragraph properties and any custom mark following a reference. */
export function markWordNote(visible: string, marker: string): string {
  const tag = /<w:(footnote|endnote)Ref\b[^>]*?(?:\/>|>\s*<\/w:\1Ref>)/;
  const text = '<w:t xml:space="preserve">' + marker + ' </w:t>';
  if (tag.test(visible)) return visible.replace(tag, text);
  const run = "<w:r>" + text + "</w:r>";
  const start = /^(\s*<w:p(?![^>]*\/>)(?:\s[^>]*)?>(?:\s*<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>))?)/;
  if (start.test(visible)) return visible.replace(start, "$1" + run);
  return "<w:p>" + run + "</w:p>" + visible;
}
