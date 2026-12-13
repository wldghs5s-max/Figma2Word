import { parseXmlAttributes, unescapeXmlEntities } from "./wordXml.js";
import { formatWordCounter } from "./wordNumbering.js";
import type { CanvasPage, CanvasTextRun } from "../types.js";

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
type FieldText = (key: keyof PageFields, format: string, value: string) => string;

/** Resolve page fields once pagination is final. Preserve cached text for other Word fields. */
export function expandPageFields(xml: string, fields: PageFields, pageFormat: string, render?: FieldText): string {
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
    const value = formatWordCounter(fields[key], format);
    return render ? render(key, format, value) : "<w:t>" + value + "</w:t>";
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

// Only present while laying out body content. A run may be copied into a
// table fragment or moved to the next sheet with its preceding paragraph.
const fieldIndex = Symbol("Word page field");
type FieldRun = CanvasTextRun & { [fieldIndex]?: number };

export function bodyFieldRun(run: CanvasTextRun, index: number): FieldRun {
  return { ...run, [fieldIndex]: index };
}

function resolvedFieldRun(run: FieldRun, measured: string, value: string): CanvasTextRun {
  const { [fieldIndex]: _, ...copy } = run;
  if (copy.text.startsWith(measured)) copy.text = value + copy.text.slice(measured.length);
  return copy;
}

export class BodyPageFields {
  private readonly fields: { key: keyof PageFields; format: string; section: number; measured: string }[] = [];
  readonly values: string[] = [];
  changed = false;

  constructor(private readonly previous?: string[]) {}

  get present() { return this.fields.length > 0; }

  expand(xml: string, fields: PageFields, format: string) {
    return expandPageFields(xml, fields, format, (key, numberFormat, initial) => {
      const index = this.fields.length;
      const measured = this.previous?.[index] ?? initial;
      this.fields.push({ key, format: numberFormat, section: fields.SECTION, measured });
      // This temporary attribute is consumed by the run parser, never exported.
      return `<w:t f2wPageField="${index}">${measured}</w:t>`;
    });
  }

  // A repeat has its own displayed PAGE value. Keep the source field for
  // the first occurrence and let the normal totals pass handle NUMPAGES.
  repeatedRun(run: FieldRun, displayed: number): CanvasTextRun {
    const index = run[fieldIndex];
    const field = index === undefined ? undefined : this.fields[index];
    return field?.key === "PAGE"
      ? resolvedFieldRun(run, field.measured, formatWordCounter(displayed, field.format))
      : run;
  }

  resolve(page: CanvasPage, displayed: number, totals: { pages: number; sections: number[] }) {
    const resolveRun = (run: FieldRun): CanvasTextRun => {
      const index = run[fieldIndex];
      if (index === undefined) return run;
      const field = this.fields[index];
      if (!field) return run;
      const { key, section, format, measured } = field;
      const number = { PAGE: displayed, NUMPAGES: totals.pages, SECTION: section, SECTIONPAGES: totals.sections[section - 1] }[key];
      const value = formatWordCounter(number, format);
      // Both the flat cell text and its paragraph runs may reference this field.
      if (this.values[index] === undefined) {
        this.values[index] = value;
        this.changed ||= value !== measured;
      }
      return resolvedFieldRun(run, measured, value);
    };
    for (const element of page.elements) {
      if (element.textRuns) element.textRuns = element.textRuns.map(resolveRun);
      for (const row of element.tableData?.cells ?? []) {
        for (const cell of row) {
          cell.textRuns = cell.textRuns.map(resolveRun);
          if (cell.paragraphs) cell.paragraphs = cell.paragraphs.map(runs => runs.map(resolveRun));
        }
      }
    }
  }
}
