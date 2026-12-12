import type { CanvasTextRun } from "../types.js";
import { parseXmlAttributes, unescapeXmlEntities } from "./wordXml.js";

export type WordFonts = Pick<CanvasTextRun, "fontFamily" | "eastAsiaFontFamily" | "highAnsiFontFamily">;

export function wordDefaultLanguages(styles: string) {
  const defaults = styles.match(/<w:rPrDefault\b[^>]*>([\s\S]*?)<\/w:rPrDefault>/)?.[1] ?? "";
  const lang = parseXmlAttributes(defaults.match(/<w:lang\b[^>]*>/)?.[0] ?? "");
  const value = (slot: string) => lang[slot] ? unescapeXmlEntities(lang[slot]) : undefined;
  return { latin: value("w:val"), eastAsia: value("w:eastAsia"), bidi: value("w:bidi") };
}

function eastAsianScript(language?: string) {
  const lang = language?.toLowerCase() ?? "";
  if (/^ko(-|$)/.test(lang)) return "Hang";
  if (/^ja(-|$)/.test(lang)) return "Jpan";
  if (/^zh(-|$)/.test(lang)) return /^zh-(hant|tw|hk|mo)(-|$)/.test(lang) ? "Hant" : "Hans";
}

/** Resolve the major/minor face from the package relationship, never from a host font lookup. */
export class WordThemeFonts {
  private faces = new Map<string, string>();

  constructor(theme: string, settings: string, defaultEastAsia?: string) {
    const language = parseXmlAttributes(settings.match(/<w:themeFontLang\b[^>]*>/)?.[0] ?? "");
    const script = eastAsianScript(language["w:eastAsia"] ?? defaultEastAsia);
    const scheme = theme.match(/<(?:[\w.-]+:)?fontScheme\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?fontScheme>/)?.[1] ?? "";
    for (const [, group, body] of scheme.matchAll(/<(?:[\w.-]+:)?(major|minor)Font\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?\1Font>/g)) {
      let supplemental: string | undefined;
      for (const [tag, name] of body.matchAll(/<(?:[\w.-]+:)?(latin|ea|font)\b[^>]*>/g)) {
        const attrs = parseXmlAttributes(tag);
        if (!attrs.typeface) continue;
        if (name === "latin") {
          this.faces.set(group + "Ascii", attrs.typeface);
          this.faces.set(group + "HAnsi", attrs.typeface);
        } else if (name === "ea") {
          this.faces.set(group + "EastAsia", attrs.typeface);
        } else if (script && script === attrs.script) {
          supplemental = attrs.typeface;
        }
      }
      if (supplemental && !this.faces.has(group + "EastAsia")) this.faces.set(group + "EastAsia", supplemental);
    }
  }

  /** Omitted attributes inherit independently. A missing theme entry can use its cached face. */
  read(xml: string): WordFonts {
    const tag = xml.match(/<w:rFonts\b[^>]*>/)?.[0];
    if (!tag) return {};
    const attrs = parseXmlAttributes(tag);
    const resolve = (key: string) => this.faces.get(attrs[key + "Theme"]) || attrs[key];
    const ascii = resolve("w:ascii");
    const highAnsi = resolve("w:hAnsi");
    const eastAsia = resolve("w:eastAsia");
    const fonts: WordFonts = {};
    if (ascii) fonts.fontFamily = unescapeXmlEntities(ascii);
    if (highAnsi) fonts.highAnsiFontFamily = unescapeXmlEntities(highAnsi);
    if (eastAsia) fonts.eastAsiaFontFamily = unescapeXmlEntities(eastAsia);
    return fonts;
  }
}
