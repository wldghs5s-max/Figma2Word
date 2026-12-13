import { parseXmlAttributes, unescapeXmlEntities } from "./wordXml.js";
import { formatWordCounter } from "./wordNumbering.js";

export interface RunningContent {
  header: Record<string, string>;
  footer: Record<string, string>;
  headerPt: number;
  footerPt: number;
  firstPageDifferent: boolean;
  start?: number;
  format: string;
}

export function sectionRunningContent(xml: string, previous?: RunningContent): RunningContent {
  const margins = parseXmlAttributes(xml.match(/<w:pgMar\b[^>]*>/)?.[0] ?? "");
  const pageNumbers = parseXmlAttributes(xml.match(/<w:pgNumType\b[^>]*>/)?.[0] ?? "");
  const titlePage = xml.match(/<w:titlePg\b[^>]*>/)?.[0];
  const content: RunningContent = {
    header: { ...previous?.header }, footer: { ...previous?.footer },
    headerPt: margins["w:header"] !== undefined ? Number(margins["w:header"]) / 20 : previous?.headerPt ?? 36,
    footerPt: margins["w:footer"] !== undefined ? Number(margins["w:footer"]) / 20 : previous?.footerPt ?? 36,
    firstPageDifferent: !!titlePage && !/^(false|off|0)$/i.test(parseXmlAttributes(titlePage)["w:val"] ?? ""),
    start: pageNumbers["w:start"] === undefined ? undefined : Number(pageNumbers["w:start"]),
    format: pageNumbers["w:fmt"] ?? previous?.format ?? "decimal",
  };
  for (const [tag, kind] of xml.matchAll(/<w:(header|footer)Reference\b[^>]*>/g)) {
    const attrs = parseXmlAttributes(tag);
    content[kind as "header" | "footer"][attrs["w:type"] ?? "default"] = attrs["r:id"];
  }
  return content;
}

type PageFields = Record<"PAGE" | "NUMPAGES" | "SECTION" | "SECTIONPAGES", number>;

/** Resolve page fields once pagination is final. Preserve cached text for other Word fields. */
export function expandPageFields(xml: string, fields: PageFields, pageFormat: string): string {
  const fieldValue = (instruction: string) => {
    const [name, ...switches] = instruction.trim().split(/\s+/);
    const key = name.toUpperCase() as keyof PageFields;
    if (!Object.hasOwn(fields, key)) return;
    const formats: Record<string, string> = { ROMAN: "upperRoman", roman: "lowerRoman",
      ALPHABETIC: "upperLetter", alphabetic: "lowerLetter", Arabic: "decimal" };
    let format = key === "PAGE" ? pageFormat : "decimal";
    for (let i = 0; i < switches.length - 1; i++) {
      if (switches[i] === "\\*" && Object.hasOwn(formats, switches[i + 1])) format = formats[switches[i + 1]];
    }
    return "<w:t>" + formatWordCounter(fields[key], format) + "</w:t>";
  };
  if (!/<w:fld(?:Char|Simple)\b/.test(xml)) return xml;

  // Keep the result in its original run. A separator often has the default
  // font even when the displayed page number has its own size and colour.
  type Field = {
    instruction: string;
    simple: boolean;
    hidden: boolean;
    result?: { value?: string; fallback: number; blank?: boolean };
  };
  const stack: Field[] = [];
  const output: string[] = [];
  const startResult = (field: Field) => {
    const value = field.hidden ? undefined : fieldValue(field.instruction);
    field.result = { value, fallback: output.length };
    // The number still needs a home if there is no cached display text.
    if (value) output.push(field.simple ? "<w:r>" + value + "</w:r>" : value);
  };

  const tokens = /<w:fldChar\b[^>]*?(?:\/>|>[\s\S]*?<\/w:fldChar>)|<\/?w:fldSimple\b[^>]*>|<w:instrText\b[^>]*>([^<]*)<\/w:instrText>|<w:t\b[^>]*\/>|<w:t\b[^>]*>([^<]*)<\/w:t>/g;
  let offset = 0;
  for (const match of xml.matchAll(tokens)) {
    const [tag, instruction, text] = match;
    output.push(xml.slice(offset, match.index));
    offset = match.index + tag.length;
    const current = stack.at(-1);
    // Nested fields in an instruction (e.g. IF PAGE ...) are not visible.
    // Unsupported fields may still contain a page number in their result.
    const hidden = !!current && (current.hidden || !current.result || !!current.result.value);
    if (tag.startsWith("<w:fldSimple")) {
      const field = { instruction: unescapeXmlEntities(parseXmlAttributes(tag)["w:instr"] ?? ""), simple: true, hidden };
      startResult(field);
      if (!tag.endsWith("/>")) stack.push(field);
    } else if (tag.startsWith("</w:fldSimple")) {
      if (current?.simple) stack.pop();
    } else if (tag.startsWith("<w:fldChar")) {
      const kind = parseXmlAttributes(tag)["w:fldCharType"];
      if (kind === "begin") stack.push({ instruction: "", simple: false, hidden });
      else if (current && !current.simple) {
        if (kind === "separate" && !current.result) startResult(current);
        if (kind === "end") {
          stack.pop();
          if (!current.result) startResult(current);
        }
      }
    } else if (instruction !== undefined) {
      if (current && !current.result) current.instruction += unescapeXmlEntities(instruction);
    } else if (!hidden) {
      output.push(tag);
    } else if (current?.result?.value && current.result.fallback >= 0) {
      // Prefer the first visible run, or its first blank placeholder until
      // then. Subsequent spans can contain stale digits from the old count.
      if (!text && current.result.blank) continue;
      output[current.result.fallback] = "";
      current.result.fallback = text ? -1 : output.length;
      current.result.blank = !text;
      output.push(current.result.value);
    }
  }
  output.push(xml.slice(offset));
  return output.join("");
}
