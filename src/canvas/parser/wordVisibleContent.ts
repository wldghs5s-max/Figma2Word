import { isWordToggleEnabled, parseXmlAttributes } from "./wordXml.js";

interface VisibilityStyles {
  defaults: { vanish?: boolean };
  defaultParagraphId?: string;
  styles: ReadonlyMap<string, { vanish?: boolean }>;
}

/** Omit complete subtrees. Runs can contain text boxes with their own runs,
 * and tracked changes can be nested. An empty marker is not a wrapper. */
function omitSubtrees(xml: string, tokens: RegExp, omit: (kind: string, after: number, end: boolean) => boolean) {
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
    } else if (omit(kind, after, !!slash) && !slash) {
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

export function visibleWordContent(source: string, sheet: VisibilityStyles, cellVanish?: boolean) {
  const xml = currentWordProperties(source);
  const defaultVanish = cellVanish ?? sheet.defaults.vanish ?? false;
  if (!/<w:(?:del|moveFrom|vanish)\b/.test(xml) && !defaultVanish &&
      !Array.from(sheet.styles.values()).some(style => style.vanish)) return xml;

  const paragraphs: boolean[] = [];
  const paragraph = /\s*<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>)/y;
  const run = /\s*<w:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPr>)/y;
  const row = /\s*(?:<w:tblPrEx\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tblPrEx>)\s*)?<w:trPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:trPr>)/y;
  const tokens = /<(\/?)w:(p|r|tr|tbl|del|moveFrom)\b[^>]*>/g;
  let tableDepth = 0;
  return omitSubtrees(xml, tokens, (kind, after, end) => {
    if (kind === "tbl") {
      tableDepth += end ? -1 : 1;
      return false;
    }
    if (end) {
      if (kind === "p") paragraphs.pop();
      return false;
    }
    if (kind === "del" || kind === "moveFrom") return true;
    // Read only the properties directly inside this element. In particular,
    // a hidden paragraph mark does not hide the text of the paragraph.
    const pattern = kind === "tr" ? row : kind === "p" ? paragraph : run;
    pattern.lastIndex = after;
    const props = pattern.exec(xml)?.[0] ?? "";
    if (kind === "tr") return /<w:del\b/.test(props);
    if (kind === "p") {
      const tag = props.match(/<w:pStyle\b[^>]*>/)?.[0];
      const id = tag ? parseXmlAttributes(tag)["w:val"] : sheet.defaultParagraphId;
      // Table rules can override document defaults. Resolve that layer
      // per cell once deleted rows are gone and grid positions are known.
      // Nested tables are flattened and won't get a separate cell pass.
      const defer = tableDepth === 1 && cellVanish === undefined;
      const inherited = !defer && defaultVanish;
      paragraphs.push((id ? sheet.styles.get(id)?.vanish : undefined) ?? inherited);
      return false;
    }
    const style = props.match(/<w:rStyle\b[^>]*>/)?.[0];
    const inherited = style ? sheet.styles.get(parseXmlAttributes(style)["w:val"])?.vanish : undefined;
    return isWordToggleEnabled(props, "w:vanish") ?? inherited ?? paragraphs.at(-1) ?? false;
  });
}
