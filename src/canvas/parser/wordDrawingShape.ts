import type { CanvasBounds, CanvasElement, CanvasStyle } from "../types.js";
import { parseXmlAttributes } from "./wordXml.js";
import { WordThemeColors } from "./wordThemeColors.js";

function preset(xml: string): string | undefined {
  return parseXmlAttributes(xml.match(/<a:prstGeom\b[^>]*>/)?.[0] ?? "").prst;
}

/** Consume a supported native shape once, even when Word supplies a second VML representation. */
export function selectWordShapeChoices(xml: string): string {
  if (!xml.includes("<wps:wsp") || !xml.includes("<mc:AlternateContent")) return xml;
  return xml.replace(/<mc:AlternateContent\b[^>]*>\s*<mc:Choice\b[^>]*>((?:(?!<mc:AlternateContent\b)[\s\S])*?)<\/mc:Choice>\s*<mc:Fallback\b[^>]*>((?:(?!<mc:AlternateContent\b)[\s\S])*?)<\/mc:Fallback>\s*<\/mc:AlternateContent>/g,
    (whole, choice: string, fallback: string) => {
      if (!choice.includes("<wps:wsp")) return whole;
      const kind = preset(choice);
      if (kind && ["rect", "roundRect", "ellipse"].includes(kind) && !/<(?:wpg:wgp|a:(?:gradFill|blipFill|pattFill|custGeom))\b/.test(choice)) return choice;
      return fallback.trim() || choice;
    });
}

export function wordDrawingShape(xml: string, bounds: CanvasBounds, theme: WordThemeColors):
  Pick<CanvasElement, "type" | "style" | "verticalAlign" | "innerPaddingPt" | "rotation"> | undefined {
  if (!xml.includes("<wps:wsp") || xml.includes("<wpg:wgp")) return;
  const props = xml.match(/<wps:spPr\b[^>]*>([\s\S]*?)<\/wps:spPr>/)?.[1] ?? "";
  const kind = preset(props);
  if (kind !== "rect" && kind !== "roundRect" && kind !== "ellipse") return;
  const line = props.match(/<a:ln\b[^>]*\/>|<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/)?.[0] ?? "";
  const surface = props.replace(line, "");
  const style: CanvasStyle = {};
  const color = (paint: string): string | undefined => {
    if (paint.includes("<a:noFill")) return;
    const tag = paint.match(/<a:(srgbClr|schemeClr)\b[^>]*>/);
    if (!tag) return;
    const val = parseXmlAttributes(tag[0]).val;
    return theme.resolve(tag[1] === "srgbClr" ? { "w:val": val } : { "w:themeColor": val }, "val");
  };
  const ref = (name: string) => {
    const match = xml.match(new RegExp("<a:" + name + "\\b([^>]*)>([\\s\\S]*?)</a:" + name + ">"));
    return match && Number(parseXmlAttributes(match[1]).idx) > 0 ? match[2] : "";
  };
  style.fillColor = color(/<a:(?:solidFill|noFill)\b/.test(surface) ? surface : ref("fillRef"));
  const fillAlpha = surface.match(/<a:alpha\b[^>]*>/);
  if (fillAlpha) style.fillOpacity = Number(parseXmlAttributes(fillAlpha[0]).val) / 100000;
  style.strokeColor = color(/<a:(?:solidFill|noFill)\b/.test(line) ? line : ref("lnRef"));
  if (style.strokeColor) style.strokeWidth = Number(parseXmlAttributes(line.match(/^<a:ln\b[^>]*>/)?.[0] ?? "").w ?? 12700) / 12700;
  if (kind === "roundRect") {
    const guide = [...props.matchAll(/<a:gd\b[^>]*>/g)].map(m => parseXmlAttributes(m[0])).find(a => a.name === "adj");
    const ratio = Number(guide?.fmla?.match(/^val\s+(\d+)$/)?.[1] ?? 16667) / 100000;
    style.cornerRadius = Math.min(bounds.width, bounds.height) * Math.min(0.5, ratio);
  }
  const body = parseXmlAttributes(xml.match(/<wps:bodyPr\b[^>]*>/)?.[0] ?? "");
  const transform = parseXmlAttributes(props.match(/<a:xfrm\b[^>]*>/)?.[0] ?? "");
  const rotation = Number(transform.rot ?? 0) / 60000;
  return {
    type: kind === "ellipse" ? "oval" : "card", style, rotation: rotation || undefined,
    verticalAlign: body.anchor === "ctr" ? "center" : body.anchor === "b" ? "bottom" : "top",
    innerPaddingPt: { left: Number(body.lIns ?? 91440) / 12700, right: Number(body.rIns ?? 91440) / 12700,
      top: Number(body.tIns ?? 45720) / 12700, bottom: Number(body.bIns ?? 45720) / 12700 },
  };
}
