import { isWordToggleEnabled, parseXmlAttributes } from "./wordXml.js";

interface VisibilityStyles {
  defaults: { vanish?: boolean };
  defaultParagraphId?: string;
  styles: ReadonlyMap<string, { vanish?: boolean }>;
}

/** Omit complete subtrees. Runs can contain text boxes with their own runs,
 * and tracked changes can be nested. An empty marker is not a wrapper. */
function omitSubtrees(xml: string, tokens: RegExp, omit: (kind: string, after: number, end: boolean, start: number) => boolean) {
  let depth = 0;
  let keepFrom = 0;
  const parts: string[] = [];
  for (const match of xml.matchAll(tokens)) {
    const [tag, slash, kind] = match;
    if (tag.endsWith("/>")) continue;
    const after = match.index + tag.length;
    if (depth) {
      depth += slash ? -1 : 1;
      if (!depth) keepFrom = after;
    } else if (omit(kind, after, !!slash, match.index) && !slash) {
      parts.push(xml.slice(keepFrom, match.index));
      depth = 1;
    }
  }
  if (!parts.length) return xml;
  if (!depth) parts.push(xml.slice(keepFrom));
  return parts.join("");
}

/** A change record contains the prior state, including prior section breaks,
 * row heights or hidden-text flags. Only the current state governs layout. */
export function currentWordProperties(xml: string) {
  if (!xml.includes("Change")) return xml;
  return omitSubtrees(xml, /<(\/?)w:((?:pPr|rPr|sectPr|tblPr|tblGrid|trPr|tcPr|tblPrEx)Change)\b[^>]*>/g, () => true);
}

function withoutRevisions(xml: string) {
  if (!/<w:(?:del|moveFrom)\b/.test(xml)) return xml;
  const row = /\s*(?:<w:tblPrEx\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tblPrEx>)\s*)?<w:trPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:trPr>)/y;
  return omitSubtrees(xml, /<(\/?)w:(tr|del|moveFrom)\b[^>]*>/g, (kind, after, end) => {
    if (end) return false;
    if (kind !== "tr") return true;
    row.lastIndex = after;
    return /<w:del\b/.test(row.exec(xml)?.[0] ?? "");
  });
}

/** Inspect only this drawing's frame and non-visual properties. The graphic
 * can contain another drawing with an independent visibility setting. */
function withoutHiddenDrawings(xml: string) {
  if (!xml.includes("hidden") || !xml.includes("<w:drawing")) return xml;
  const tags = /<wp:(?:anchor|inline|docPr)\b[^>]*>|<a:graphic\b|<\/?w:drawing\b/g;
  return omitSubtrees(xml, /<(\/?)w:(drawing)\b[^>]*>/g, (_, after, end) => {
    if (end) return false;
    tags.lastIndex = after;
    let match;
    while ((match = tags.exec(xml)) && match[0].startsWith("<wp:")) {
      if (/^(1|true|on)$/i.test(parseXmlAttributes(match[0]).hidden ?? "")) return true;
    }
    return false;
  });
}

/** A hidden group or shape suppresses all its descendants. A hidden
 * child, however, must leave the enclosing text box and siblings intact. */
export function withoutHiddenVmlObjects(xml: string, hidden: (style: string) => boolean) {
  // Style property names can contain XML character references.
  if (!xml.includes("<v:")) return xml;
  const objects = /<(\/?)v:(group|rect|roundrect|shape|line|oval|polyline)\b[^>]*>/g;
  return omitSubtrees(xml, objects, (_, after, end, start) =>
    !end && hidden(parseXmlAttributes(xml.slice(start, after)).style ?? ""));
}

export function visibleWordContent(
  source: string, sheet: VisibilityStyles, cellVisibility?: (xml: string) => ReadonlyMap<number, boolean>
) {
  // Deleted rows cannot determine which surviving cells receive first/last
  // row formatting. Resolve the grid before omitting individual runs.
  const xml = withoutHiddenDrawings(withoutRevisions(currentWordProperties(source)));
  const cells = cellVisibility?.(xml);
  const defaultVanish = sheet.defaults.vanish ?? false;
  if (!cells?.size && !xml.includes("<w:vanish") && !defaultVanish &&
      !Array.from(sheet.styles.values()).some(style => style.vanish)) return xml;

  const cellDefaults: boolean[] = [];
  const paragraphs: boolean[] = [];
  const paragraph = /\s*<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>)/y;
  // Office Math can put m:rPr before the normal Word visibility properties.
  const run = /\s*(?:<m:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/m:rPr>)\s*)?<w:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPr>)/y;
  const tokens = /<(\/?)(?:w:|m:(?=r\b))(p|r|tc)\b[^>]*>/g;
  return omitSubtrees(xml, tokens, (kind, after, end, start) => {
    if (end) {
      if (kind === "p") paragraphs.pop();
      if (kind === "tc") cellDefaults.pop();
      return false;
    }
    if (kind === "tc") {
      cellDefaults.push(cells?.get(start) ?? defaultVanish);
      return false;
    }
    // A hidden paragraph mark does not hide the text of the paragraph.
    const pattern = kind === "p" ? paragraph : run;
    pattern.lastIndex = after;
    const props = pattern.exec(xml)?.[0] ?? "";
    if (kind === "p") {
      const tag = props.match(/<w:pStyle\b[^>]*>/)?.[0];
      const id = tag ? parseXmlAttributes(tag)["w:val"] : sheet.defaultParagraphId;
      const inherited = cellDefaults.at(-1) ?? defaultVanish;
      paragraphs.push((id ? sheet.styles.get(id)?.vanish : undefined) ?? inherited);
      return false;
    }
    const style = props.match(/<w:rStyle\b[^>]*>/)?.[0];
    const inherited = style ? sheet.styles.get(parseXmlAttributes(style)["w:val"])?.vanish : undefined;
    return isWordToggleEnabled(props, "w:vanish") ?? inherited ?? paragraphs.at(-1) ?? false;
  });
}
