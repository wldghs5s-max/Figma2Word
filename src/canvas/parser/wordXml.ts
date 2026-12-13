/**
 * Parses XML attributes of an opening or self-closing XML tag into a key-value record,
 * regardless of attribute order or whitespace.
 */
export function parseXmlAttributes(tagStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!tagStr) return attrs;
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(["'])([\s\S]*?)\2/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tagStr)) !== null) {
    attrs[match[1]] = match[3];
  }
  return attrs;
}

const xmlEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function unescapeXmlEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (reference, entity: string) => {
    if (entity[0] !== "#") return xmlEntities[entity];
    const hex = entity[1] === "x";
    const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    const valid = code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
    return valid ? String.fromCodePoint(code) : reference;
  });
}

export function isWordToggleEnabled(xml: string, tagName: string): boolean | undefined {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?\\/?>`);
  const m = xml.match(re);
  if (!m) return undefined;
  const attrs = parseXmlAttributes(m[0]);
  const val = attrs["w:val"]?.toLowerCase();
  if (val === "0" || val === "false" || val === "off" || val === "none") return false;
  return true;
}
