import type JSZip from "jszip";
import { parseXmlAttributes, unescapeXmlEntities, wordXmlMarkup } from "./wordXml.js";

const coreType = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties";
const coreNamespace = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties";
const dcNamespace = "http://purl.org/dc/elements/1.1/";

// A package can store the properties somewhere other than docProps/core.xml.
// Resolve only archive entries. An explicit missing part must not pick up a stale copy.
function corePart(relationships: string) {
  for (const [tag] of relationships.matchAll(/<(?:[\w.-]+:)?Relationship(?=[\s/>])[^>]*>/g)) {
    const attrs = parseXmlAttributes(tag);
    if (attrs.Type !== coreType) continue;
    const path = attrs.Target?.replace(/^\//, "");
    if (!path || (attrs.TargetMode && attrs.TargetMode !== "Internal") ||
        /[:?#\\]/.test(path) || path.split("/").some(p => !p || p === "..")) return;
    return path.split("/").filter(p => p !== ".").join("/");
  }
  return "docProps/core.xml";
}

function titleText(xml: string) {
  const root = xml.match(/^\s*<((?:[\w.-]+:)?)coreProperties(?=[\s>])[^>]*>/);
  if (!root) return;
  const ns = (prefix: string) => prefix ? "xmlns:" + prefix.slice(0, -1) : "xmlns";
  const attrs = parseXmlAttributes(root[0]);
  if (attrs[ns(root[1])] !== coreNamespace) return;
  // Read the Dublin Core title only at the top level. Do not carry authors,
  // keywords or similarly named fields into the exported document.
  let depth = 0;
  for (const m of xml.matchAll(/<(\/?)([\w.:-]+)(?=[\s/>])[^>]*>/g)) {
    const [tag, closing, name] = m;
    if (closing) {
      if (--depth <= 0) break;
      continue;
    }
    if (tag.endsWith("/>")) continue;
    if (depth++ !== 1 || !/^(?:[\w.-]+:)?title$/.test(name)) continue;
    const key = ns(name.slice(0, name.lastIndexOf(":") + 1));
    if ((parseXmlAttributes(tag)[key] ?? attrs[key]) !== dcNamespace) continue;
    const from = m.index! + tag.length;
    const end = xml.indexOf("<", from);
    if (end >= 0 && xml.startsWith("</" + name + ">", end)) {
      return unescapeXmlEntities(xml.slice(from, end)).trim() || undefined;
    }
  }
}

export async function wordDocumentTitle(zip: JSZip) {
  try {
    const rels = zip.file("_rels/.rels");
    const path = corePart(rels ? wordXmlMarkup(await rels.async("string")) : "");
    const part = path && zip.file(path);
    if (part) return titleText(wordXmlMarkup(await part.async("string")));
  } catch {
    // Optional metadata should not block conversion of readable body content.
  }
}
