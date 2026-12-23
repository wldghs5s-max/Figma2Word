import { unescapeXmlEntities } from "./wordXml.js";

// Downstream readers use canonical qualified names. Resolve aliases at the
// package boundary, including declarations scoped to a single drawing or run.
const names = new Map<string, string>([
  ["http://schemas.openxmlformats.org/officeDocument/2006/math", "m"],
  ["http://purl.oclc.org/ooxml/officeDocument/math", "m"],
  ["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "w"],
  ["http://purl.oclc.org/ooxml/wordprocessingml/main", "w"],
  ["http://schemas.openxmlformats.org/officeDocument/2006/relationships", "r"],
  ["http://purl.oclc.org/ooxml/officeDocument/relationships", "r"],
  ["http://schemas.openxmlformats.org/drawingml/2006/main", "a"],
  ["http://purl.oclc.org/ooxml/drawingml/main", "a"],
  ["http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing", "wp"],
  ["http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing", "wp"],
  ["http://schemas.openxmlformats.org/drawingml/2006/picture", "pic"],
  ["http://purl.oclc.org/ooxml/drawingml/picture", "pic"],
  ["http://schemas.openxmlformats.org/markup-compatibility/2006", "mc"],
  ["http://schemas.microsoft.com/office/word/2010/wordprocessingShape", "wps"],
  ["http://schemas.microsoft.com/office/word/2010/wordml", "w14"],
  ["http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing", "wp14"],
  ["urn:schemas-microsoft-com:vml", "v"],
  ["http://schemas.openxmlformats.org/package/2006/relationships", ""],
  ["http://schemas.openxmlformats.org/package/2006/content-types", ""],
]);
const reserved = new Set(names.values());
const declaration = /(?:^|\s)xmlns(?::([^\s=]+))?\s*=\s*(["'])(.*?)\2/gs;
const attribute = /([^\s=]+)(\s*=\s*)(["'])(.*?)\3/gs;

/** Input has already passed through wordXmlMarkup, so comments, CDATA,
 * processing instructions and literal > in attribute values are handled. */
export function canonicalWordNames(xml: string): string {
  if (!xml.includes("xmlns")) return xml;
  // The overwhelmingly common case needs no per-tag processing.
  if (!Array.from(xml.matchAll(declaration)).some(([, prefix = "", , uri]) => {
    const canonical = names.get(unescapeXmlEntities(uri));
    return canonical !== undefined ? canonical !== prefix : reserved.has(prefix);
  })) return xml;

  let bindings = new Map<string, string>();
  const stack: Map<string, string>[] = [];
  function qualify(name: string, attr = false) {
    const colon = name.indexOf(":");
    if (attr && (colon < 0 || name.startsWith("xmlns:"))) return name;
    const prefix = colon < 0 ? "" : name.slice(0, colon);
    const bound = bindings.get(prefix);
    if (bound === undefined || bound === prefix) return name;
    return (bound ? bound + ":" : "") + name.slice(colon + 1);
  }

  return xml.replace(/<(\/?)([^\s/>]+)([^>]*)>/g, (_, closing, name, rest: string) => {
    if (closing) {
      const tag = "</" + qualify(name) + ">";
      bindings = stack.pop() ?? bindings;
      return tag;
    }
    const previous = bindings;
    if (rest.includes("xmlns")) {
      for (const [, key, , , value] of rest.matchAll(attribute)) {
        if (key !== "xmlns" && !key.startsWith("xmlns:")) continue;
        const prefix = key.slice(6);
        if (previous === bindings) bindings = new Map(previous);
        const uri = unescapeXmlEntities(value);
        const bound = names.get(uri) ?? (uri && reserved.has(prefix) ? "_other" : prefix);
        bindings.set(prefix, bound);
      }
    }
    const qualified = qualify(name);
    const attrs = rest.replace(attribute, (_, key, eq, quote, value: string) => {
      // Requires is a list of namespace prefixes in the Choice's own
      // scope, not an ordinary string or a list of element names.
      if (qualified === "mc:Choice" && key === "Requires") {
        value = value.replace(/\S+/g, prefix => bindings.get(prefix) ?? prefix);
      }
      return qualify(key, true) + eq + quote + value + quote;
    });
    const tag = "<" + qualified + attrs + ">";
    if (rest.endsWith("/")) bindings = previous;
    else stack.push(previous);
    return tag;
  });
}
