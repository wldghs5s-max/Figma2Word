import { parseXmlAttributes } from "./wordXml.js";

const slots: Record<string, string> = {
  dark1: "dk1", light1: "lt1", dark2: "dk2", light2: "lt2",
  hyperlink: "hlink", followedHyperlink: "folHlink",
};
const aliases: Record<string, [string, string]> = {
  background1: ["bg1", "lt1"], text1: ["t1", "dk1"],
  background2: ["bg2", "lt2"], text2: ["t2", "dk2"],
  hyperlink: ["hyperlink", "hlink"], followedHyperlink: ["followedHyperlink", "folHlink"],
};

function rgb(value?: string): string | undefined {
  const hex = value?.replace(/^#/, "");
  return hex && /^[a-f\d]{6}$/i.test(hex) ? hex.toUpperCase() : undefined;
}

function transformedColor(color: string, tint?: string, shade?: string): string {
  const adjusted = tint ?? shade;
  if (!adjusted || !/^[a-f\d]{2}$/i.test(adjusted)) return color;
  const strength = parseInt(adjusted, 16) / 255;
  const channels = [0, 2, 4].map(i => parseInt(color.slice(i, i + 2), 16) / 255);
  const light = (Math.max(...channels) + Math.min(...channels)) / 2;
  const target = tint ? 1 - (1 - light) * strength : light * strength;
  // At constant HSL hue and saturation, RGB deviations from lightness scale with chroma.
  const chroma = 1 - Math.abs(2 * light - 1);
  const ratio = chroma ? (1 - Math.abs(2 * target - 1)) / chroma : 0;
  return channels.map(c => Math.round(255 * (target + (c - light) * ratio))
    .toString(16).padStart(2, "0")).join("").toUpperCase();
}

export class WordThemeColors {
  private colors = new Map<string, string>();
  private mapping: Record<string, string>;

  constructor(theme: string, settings: string) {
    const scheme = theme.match(/<(?:[\w.-]+:)?clrScheme\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?clrScheme>/)?.[1] ?? "";
    for (const [, name, body] of scheme.matchAll(/<(?:[\w.-]+:)?(dk[12]|lt[12]|accent[1-6]|hlink|folHlink)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?\1>/g)) {
      const tag = body.match(/<(?:[\w.-]+:)?(srgbClr|sysClr)\b[^>]*>/);
      if (!tag) continue;
      const attrs = parseXmlAttributes(tag[0]);
      const color = rgb(attrs[tag[1] === "sysClr" ? "lastClr" : "val"]);
      if (color) this.colors.set(name, color);
    }
    this.mapping = parseXmlAttributes(settings.match(/<w:clrSchemeMapping\b[^>]*>/)?.[0] ?? "");
  }

  resolve(attrs: Record<string, string>, field: "val" | "color" | "fill"): string | undefined {
    const isFill = field === "fill";
    const themeKey = attrs[isFill ? "w:themeFill" : "w:themeColor"];
    const alias = Object.hasOwn(aliases, themeKey) ? aliases[themeKey] : undefined;
    const mapped = this.mapping["w:" + (alias?.[0] ?? themeKey)] ?? alias?.[1] ?? themeKey;
    const color = this.colors.get(slots[mapped] ?? mapped);
    const explicit = rgb(attrs["w:" + field]);
    if (!color) return explicit && "#" + explicit;
    const transformed = transformedColor(color, attrs[isFill ? "w:themeFillTint" : "w:themeTint"],
      attrs[isFill ? "w:themeFillShade" : "w:themeShade"]);
    return "#" + transformed;
  }
}
