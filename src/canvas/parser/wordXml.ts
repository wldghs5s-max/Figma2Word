/** Keep examples in comments and processing instructions out of Word's
 * element scanners. CDATA is literal character data, even if it looks like
 * markup. Consume each whole section before looking for the next one. */
export function wordXmlMarkup(xml: string): string {
  // Match quotes as complete units: '>' inside an attribute does not end
  // the tag. Other scanners can then use a literal '>' as their boundary.
  const start = /<!--|<\?|<!\[CDATA\[|<\/([^\s<>/]+)[ \t\r\n]+>|<(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/g;
  let from = 0;
  const parts: string[] = [];
  for (let match; (match = start.exec(xml));) {
    const [token, closingName] = match;
    if (token.endsWith(">")) {
      if (!closingName && token.indexOf(">") === token.length - 1) continue;
      parts.push(xml.slice(from, match.index),
        closingName ? "</" + closingName + ">" : token.slice(0, -1).replace(/>/g, "&gt;") + ">");
      from = start.lastIndex;
      continue;
    }
    const cdata = token === "<![CDATA[";
    const terminator = cdata ? "]]>" : token === "<?" ? "?>" : "-->";
    const end = xml.indexOf(terminator, start.lastIndex);
    if (end < 0) throw new Error("Invalid DOCX XML: unterminated " + token);
    parts.push(xml.slice(from, match.index));
    if (cdata) {
      parts.push(xml.slice(start.lastIndex, end).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    }
    from = start.lastIndex = end + terminator.length;
  }
  if (!from) return xml;
  parts.push(xml.slice(from));
  return parts.join("");
}

/**
 * Parses XML attributes of an opening or self-closing XML tag into a key-value record,
 * decoding each attribute value once before lookup or comparison.
 */
export function parseXmlAttributes(tagStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!tagStr) return attrs;
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(["'])([\s\S]*?)\2/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tagStr)) !== null) {
    attrs[match[1]] = match[3].includes("&") ? unescapeXmlEntities(match[3]) : match[3];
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
