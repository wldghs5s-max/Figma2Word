import type { CanvasPadding, CanvasTableCell } from "../types.js";
import { parseXmlAttributes } from "./wordXml.js";
import { WordThemeColors } from "./wordThemeColors.js";
import type { WordBorderProperties } from "./wordTableBorders.js";

export function wordCellMargins(properties: string, group: "tblCellMar" | "tcMar", rtl: boolean): CanvasPadding {
  const xml = properties.match(new RegExp("<w:" + group + "\\b[^>]*?/>|<w:" + group + "\\b[^>]*>[\\s\\S]*?</w:" + group + ">"))?.[0] ?? "";
  const result: CanvasPadding = {};
  for (const [tag, side] of xml.matchAll(/<w:(top|bottom|left|right|start|end)\b[^>]*>/g)) {
    const attrs = parseXmlAttributes(tag);
    const value = attrs["w:type"] === "nil" ? 0 : Number(attrs["w:w"]) / 20;
    if (attrs["w:type"] && !["nil", "dxa"].includes(attrs["w:type"])) continue;
    if (!Number.isFinite(value) || value < 0) continue;
    const edge = side === "start" ? (rtl ? "right" : "left") : side === "end" ? (rtl ? "left" : "right") : side;
    result[edge as keyof CanvasPadding] = value;
  }
  return result;
}

export interface WordCellLayout {
  verticalAlign?: CanvasTableCell["verticalAlign"];
  marginRules?: { ltr: CanvasPadding; rtl: CanvasPadding }[];
}

export function wordCellAlign(xml: string): CanvasTableCell["verticalAlign"] {
  const align = value(xml, "vAlign");
  if (align === "top" || align === "center" || align === "bottom") return align;
}

/** Resolve logical sides independently at each level. A child left can replace an inherited start. */
export function wordCellLayout(xml: string): WordCellLayout {
  const layout: WordCellLayout = {};
  const align = wordCellAlign(xml);
  if (align) layout.verticalAlign = align;
  for (const group of ["tblCellMar", "tcMar"] as const) {
    if (!xml.includes("<w:" + group)) continue;
    (layout.marginRules ??= []).push({ ltr: wordCellMargins(xml, group, false), rtl: wordCellMargins(xml, group, true) });
  }
  return layout;
}

export function wordCellFill(tcPr: string, theme: WordThemeColors): { backgroundColor?: string | null } {
  const shading = tcPr.match(/<w:shd\b[^>]*>/)?.[0];
  if (!shading) return {};
  const attrs = parseXmlAttributes(shading);
  return { backgroundColor: attrs["w:val"] === "nil" ? null : theme.resolve(attrs, "fill") ?? null };
}

function value(xml: string, name: string): string | undefined {
  return parseXmlAttributes(xml.match(new RegExp("<w:" + name + "\\b[^>]*>"))?.[0] ?? "")["w:val"];
}

interface BandSizes { row?: number; column?: number }

function bandSizes(xml: string): BandSizes {
  const sizes: BandSizes = {};
  for (const [key, tag] of [["row", "tblStyleRowBandSize"], ["column", "tblStyleColBandSize"]] as const) {
    const n = Number(value(xml, tag));
    if (Number.isInteger(n) && n >= 0 && n <= 3) sizes[key] = n;
  }
  return sizes;
}

// An explicit autofit cancels a fixed layout inherited from an ancestor.
function fixedLayout(xml: string) {
  const tag = xml.match(/<w:tblLayout\b[^>]*>/)?.[0];
  if (tag) return parseXmlAttributes(tag)["w:type"] === "fixed";
}

interface Definition<T> {
  fixed?: boolean;
  basedOn?: string;
  bands: BandSizes;
  rules: Map<string, T>;
}

function merge<T extends WordBorderProperties & WordCellLayout>(base: T, override?: Partial<T>): T {
  if (!override) return base;
  return { ...base, ...override,
    marginRules: [...(base.marginRules ?? []), ...(override.marginRules ?? [])],
    tableBorders: { ...base.tableBorders, ...override.tableBorders },
    cellBorders: { ...base.cellBorders, ...override.cellBorders } };
}

export class WordTableStyles<T extends WordBorderProperties & WordCellLayout> {
  private definitions = new Map<string, Definition<T>>();
  private defaultId?: string;

  add(id: string, body: string, isDefault: boolean, read: (xml: string) => T): void {
    const rules = new Map<string, T>();
    const base = body.replace(/<w:tblStylePr\b([^>]*?)(?:\/>|>([\s\S]*?)<\/w:tblStylePr\s*>)/g, (_, attrs: string, props?: string) => {
      rules.set(parseXmlAttributes(attrs)["w:type"], read(props ?? ""));
      return "";
    });
    rules.set("wholeTable", merge(read(base), rules.get("wholeTable")));
    this.definitions.set(id, { basedOn: value(base, "basedOn"), fixed: fixedLayout(base), bands: bandSizes(base), rules });
    if (isDefault) this.defaultId = id;
  }

  forTable(tblPr: string, rows: number, cols: number) {
    const chain: Definition<T>[] = [];
    const seen = new Set<string>();
    let id = value(tblPr, "tblStyle") ?? this.defaultId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const definition = this.definitions.get(id);
      if (!definition) break;
      chain.unshift(definition);
      id = definition.basedOn;
    }
    const rules = new Map<string, T>();
    const sizes: BandSizes = {};
    let fixed = false;
    for (const definition of chain) {
      fixed = definition.fixed ?? fixed;
      Object.assign(sizes, definition.bands);
      for (const [name, props] of definition.rules) {
        const inherited = rules.get(name);
        rules.set(name, inherited ? merge(inherited, props) : props);
      }
    }
    Object.assign(sizes, bandSizes(tblPr));
    const attrs = parseXmlAttributes(tblPr.match(/<w:tblLook\b[^>]*>/)?.[0] ?? "");
    const mask = parseInt(attrs["w:val"] ?? "0", 16);
    const flag = (name: string, bit: number) => attrs["w:" + name] === undefined
      ? Boolean(mask & bit) : /^(1|true|on)$/i.test(attrs["w:" + name]);
    const firstRow = flag("firstRow", 0x20), lastRow = flag("lastRow", 0x40);
    const firstCol = flag("firstColumn", 0x80), lastCol = flag("lastColumn", 0x100);
    const rowBand = flag("noHBand", 0x200) ? 0 : sizes.row ?? 0;
    const colBand = flag("noVBand", 0x400) ? 0 : sizes.column ?? 0;
    const cellStyleAt = (row: number, col: number, span: number): Partial<T> => {
      let result: Partial<T> = rules.get("wholeTable") ?? {};
      const apply = (name: string) => { result = merge<Partial<T>>(result, rules.get(name)); };
      const top = firstRow && row === 0, bottom = lastRow && row === rows - 1;
      const left = firstCol && col === 0, right = lastCol && col + span === cols;
      if (rowBand && !top && !bottom) apply(Math.floor((row - Number(firstRow)) / rowBand) % 2 ? "band2Horz" : "band1Horz");
      if (colBand && !left && !right) apply(Math.floor((col - Number(firstCol)) / colBand) % 2 ? "band2Vert" : "band1Vert");
      if (left) apply("firstCol");
      if (right) apply("lastCol");
      if (top) apply("firstRow");
      if (bottom) apply("lastRow");
      if (top && left) apply("nwCell");
      if (top && right) apply("neCell");
      if (bottom && left) apply("swCell");
      if (bottom && right) apply("seCell");
      return result;
    };
    return { cellStyleAt, fixed: fixedLayout(tblPr) ?? fixed };
  }
}
