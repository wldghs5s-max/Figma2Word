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
  // Complex fields can share a run with ordinary text or span several styled runs.
  const stack: { instruction: string; result: boolean; value?: string }[] = [];
  const expanded = xml.replace(/<w:fldChar\b[^>]*>|<w:instrText\b[^>]*>([^<]*)<\/w:instrText>|<w:t\b[^>]*\/>|<w:t\b[^>]*>[^<]*<\/w:t>/g,
    (tag, instruction: string | undefined) => {
      const current = stack.at(-1);
      if (tag.startsWith("<w:fldChar")) {
        const kind = parseXmlAttributes(tag)["w:fldCharType"];
        if (kind === "begin") stack.push({ instruction: "", result: false });
        if (kind === "separate" && current) {
          current.result = true;
          current.value = fieldValue(current.instruction);
          return current.value ?? "";
        }
        if (kind === "end" && current) {
          stack.pop();
          return current.result ? "" : fieldValue(current.instruction) ?? "";
        }
        return "";
      }
      if (instruction !== undefined) {
        if (current && !current.result) current.instruction += unescapeXmlEntities(instruction);
        return "";
      }
      return stack.some(field => !field.result || field.value !== undefined) ? "" : tag;
    });
  return expanded.replace(/<w:fldSimple\b([^>]*?)\/>|<w:fldSimple\b([^>]*)>([\s\S]*?)<\/w:fldSimple>/g,
    (tag, emptyAttrs, attrs, body: string | undefined) => {
      const value = fieldValue(unescapeXmlEntities(parseXmlAttributes(attrs ?? emptyAttrs)["w:instr"] ?? ""));
      if (!value) return tag;
      const runProps = body?.match(/<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/)?.[0] ?? "";
      return "<w:r>" + runProps + value + "</w:r>";
    });
}
