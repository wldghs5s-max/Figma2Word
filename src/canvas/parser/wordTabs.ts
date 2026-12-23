import type { CanvasTabFormat, CanvasTextRun } from "../types.js";
import type { WordIndent } from "./wordIndent.js";
import { wordLayoutProjection } from "../utils/scriptFonts.js";
import { wordRunSlicer, wordTextLines, wordTextWidth } from "./wordTextLayout.js";
import { parseXmlAttributes } from "./wordXml.js";

/** Word inherits individual stops by position. Keep clears until all style levels are known. */
export interface WordTabStop {
  twips: number;
  kind: CanvasTabFormat["alignment"] | "clear" | "other";
  leader?: CanvasTabFormat["leader"];
}

export function wordTabStops(pPr: string): WordTabStop[] | undefined {
  const tabs = pPr.match(/<w:tabs\b[^>]*>([\s\S]*?)<\/w:tabs>/)?.[1];
  return tabs?.match(/<w:tab\b[^>]*>/g)?.map(tag => {
    const attrs = parseXmlAttributes(tag);
    const val = attrs["w:val"], leader = attrs["w:leader"];
    const known = val === "left" || val === "right" || val === "center" || val === "decimal";
    const twips = Number(attrs["w:pos"]);
    if (val === "clear") return { twips, kind: "clear" };
    if (!known) return { twips, kind: "other" };
    if (!leader || leader === "none") return { twips, kind: val };
    if (leader === "dot" || leader === "hyphen" || leader === "underscore" || leader === "heavy" || leader === "middleDot") {
      return { twips, kind: val, leader };
    }
    return { twips, kind: "other" };
  });
}

export function mergeTabStops(...levels: (WordTabStop[] | undefined)[]) {
  const stops = new Map<number, WordTabStop>();
  for (const level of levels) for (const stop of level ?? []) stops.set(stop.twips, stop);
  return stops.size ? [...stops.values()].sort((a, b) => a.twips - b.twips) : undefined;
}

// Measure the ruler from the margin. The paragraph and each stop retain their own alignment.
interface LeftTabStops {
  rightPt: number;
  positions: number[];
  formats?: CanvasTabFormat[];
  firstLinePt: number;
  leftPt: number;
  intervalPt?: number;
  decimalSymbol?: string;
}

export function defaultTabStopPt(settings: string) {
  const tag = settings.match(/<w:defaultTabStop\b[^>]*>/)?.[0];
  // WordprocessingML defaultTabStop uses 720 twips when omitted, including
  // after the last custom stop. An invalid explicit value is not omission.
  if (!tag) return 36;
  const twips = Number(parseXmlAttributes(tag)["w:val"]);
  if (Number.isSafeInteger(twips) && twips > 0) return twips / 20;
}

export function decimalTabSymbol(settings: string) {
  const tag = settings.match(/<w:decimalSymbol\b[^>]*>/)?.[0];
  const symbol = tag && parseXmlAttributes(tag)["w:val"];
  if (symbol && symbol !== "." && /^\S$/u.test(symbol)) return symbol;
}

export function leftTabStops(style: WordIndent & {
  tabStops?: WordTabStop[]; multipleTabs?: boolean; defaultTabPt?: number; decimalSymbol?: string; align?: string; numId?: string;
}): LeftTabStops | undefined {
  const left = style.leftTwips ?? 0, first = style.firstLineTwips ?? 0;
  if (left < 0 || left + first < 0 || style.numId) return;
  if (style.align && !["left", "justify", "center", "right"].includes(style.align)) return;
  const positions: number[] = [], formats: CanvasTabFormat[] = [];
  // A body box already includes the left indent in its page coordinate.
  // A cell keeps it on the paragraph. Measure relative to the same origin.
  for (const { kind, twips, leader } of style.tabStops ?? []) {
    if (kind === "clear") continue;
    if (kind === "other" || !Number.isSafeInteger(twips) || twips <= 0) return;
    // A plain left stop at the hanging indent is position zero relative
    // to the following line. Keep it when another field uses the ruler.
    if (twips <= left) {
      if (first >= 0) continue;
      if (twips < left || kind !== "left" || leader || !style.multipleTabs) return;
    }
    positions.push((twips - left) / 20);
    formats.push({ alignment: kind, leader });
  }
  // Leave a single label stop to hangingTabGap, even after inherited clears.
  if (positions.length === 1 && positions[0] === 0) return;
  if (positions.length || (first >= 0 && style.defaultTabPt)) {
    const custom = formats.some(f => f.alignment !== "left" || f.leader);
    return { positions, formats: custom ? formats : undefined, decimalSymbol: style.decimalSymbol,
      firstLinePt: first / 20, leftPt: left / 20, rightPt: (style.rightTwips ?? 0) / 20, intervalPt: style.defaultTabPt };
  }
}

export function wordPositionTab(tag: string): CanvasTextRun["wordPositionTab"] {
  const attrs = parseXmlAttributes(tag);
  const alignment = attrs["w:alignment"], leader = attrs["w:leader"];
  if (alignment !== "right" && alignment !== "center" && alignment !== "left") return;
  return { alignment, relativeTo: attrs["w:relativeTo"] === "indent" ? "indent" : "margin",
    leader: leader === "dot" || leader === "hyphen" || leader === "underscore" || leader === "middleDot" ? leader : undefined };
}

/** Measure just the field following this token, across Word run boundaries.
 * A field without the configured decimal separator aligns at its right edge. */
function fieldOffset(
  runs: CanvasTextRun[], tabs: Set<number>, start: number, format?: CanvasTabFormat, decimalSymbol = "."
) {
  if (!format || format.alignment === "left") return 0;
  let width = 0;
  for (let i = start; i < runs.length && !tabs.has(i); i++) {
    const run = runs[i];
    let end = run.text.search(/[\r\n]/);
    if (format.alignment === "decimal") {
      const separator = run.text.indexOf(decimalSymbol);
      if (separator >= 0 && (end < 0 || separator < end)) end = separator;
    }
    if (end >= 0) {
      width += wordTextWidth([{ ...run, text: run.text.slice(0, end) }]);
      break;
    }
    width += wordTextWidth([run]);
  }
  return format.alignment === "center" ? width / 2 : width;
}

/** A tall picture is placed outside the text box. Keep the advance measured
 * across the whole line, but align only the field left inside this box.
 * Default stops still use the original grid measured from the page margin. */
export function localizeTabStops(runs: CanvasTextRun[], leftPt: number, decimalSymbol?: string) {
  const tabs = new Set(runs.flatMap((run, i) => run.listTabWidthPt ? [i] : []));
  if (!tabs.size) return;
  const positions: number[] = [], formats: CanvasTabFormat[] = [];
  const measured = wordLayoutProjection(runs)?.runs ?? runs;
  let cursor = 0;
  for (const [i, run] of runs.entries()) {
    cursor += wordTextWidth([measured[i]]);
    if (!tabs.has(i)) continue;
    run.wordTabLeftPt = leftPt;
    if (run.tabStopPt === undefined) continue;
    const index = run.wordTabStopsPt?.indexOf(run.tabStopPt) ?? -1;
    const format = run.wordTabFormats?.[index] ?? { alignment: "left" };
    run.tabStopPt = cursor + fieldOffset(measured, tabs, i + 1, format, decimalSymbol);
    positions.push(run.tabStopPt);
    formats.push(format);
  }
  for (const i of tabs) {
    runs[i].wordTabStopsPt = positions.length ? positions : undefined;
    runs[i].wordTabFormats = formats.length ? formats : undefined;
  }
}

/** Only actual w:tab tokens advance to a stop. Literal spaces stay measurable text. */
export function measureLeftTabs(
  runs: CanvasTextRun[], tabs: Set<number>, stops: LeftTabStops, width?: number, splitHangul = false
) {
  // Match the object offsets used by wordTextLines without putting a
  // replacement character into the editable text of a picture run.
  if (runs.some(r => r.inlinePicture)) {
    runs = runs.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" + r.text } : r);
  }
  // Only changed text fragments are copied. Tab runs retain their identity.
  runs = wordLayoutProjection(runs)?.runs ?? runs;
  let cursor = stops.firstLinePt;
  let carry: CanvasTextRun[] = [];
  let from = 0;
  for (const [index, run] of runs.entries()) {
    if (tabs.has(index)) {
      // Tabs alone never start a new line. Once a wrap is confirmed,
      // only its last line can affect a later tab in this paragraph.
      if (width && width > 0 && cursor > width && !tabs.has(index - 1)) {
        const prefix = carry.concat(runs.slice(from, index));
        const inset = from ? 0 : stops.firstLinePt;
        const last = wordTextLines(prefix, width, Math.max(1, width - inset), splitHangul).at(-1)!;
        const line = wordRunSlicer(prefix)(last.start, last.end);
        cursor = (last.start ? 0 : inset) + wordTextWidth(line);
        if (last.start) {
          carry = line;
          from = index;
        }
      }
      const position = run.wordPositionTab;
      if (position && width) {
        const margin = position.relativeTo === "margin";
        const start = margin ? -stops.leftPt : 0, end = margin ? width + stops.rightPt : width;
        const target = position.alignment === "center" ? (start + end) / 2 : position.alignment === "right" ? end : start;
        const offset = fieldOffset(runs, tabs, index + 1, position);
        run.text = " ";
        run.tabStopPt = target;
        run.listTabWidthPt = Math.max(0.01, target - cursor - offset);
        cursor += run.listTabWidthPt;
        continue;
      }
      const stopIndex = stops.positions.findIndex(pt => pt > cursor + 1e-6);
      const explicit = stops.positions[stopIndex];
      let next = explicit;
      if (next === undefined && stops.intervalPt) {
        // Default stops are multiples from the margin, not from the last
        // custom stop. An exact hit advances to the following multiple.
        const multiple = Math.floor((cursor + stops.leftPt + 1e-6) / stops.intervalPt) + 1;
        next = multiple * stops.intervalPt - stops.leftPt;
      }
      if (next !== undefined) {
        run.text = " ";
        // Editing can reveal a skipped stop. Keep the custom ruler separate
        // from a default grid line used only by the current text.
        run.tabStopPt = explicit;
        if ((stops.intervalPt || stops.firstLinePt < 0) && stops.leftPt) run.wordTabLeftPt = stops.leftPt;
        if (stops.positions.length) run.wordTabStopsPt = stops.positions;
        if (stops.formats) {
          run.wordTabFormats = stops.formats;
          // Preserve an editable tab even if its label outgrows the gap.
          // One HWP unit is the smallest positive advance in the output.
          const offset = fieldOffset(runs, tabs, index + 1, stops.formats[stopIndex], stops.decimalSymbol);
          if (offset) next = Math.max(cursor + 0.01, next - offset);
        }
        run.listTabWidthPt = next - cursor;
        cursor = next;
        continue;
      }
    }
    const lineStart = Math.max(run.text.lastIndexOf("\n"), run.text.lastIndexOf("\r")) + 1;
    if (lineStart) cursor = 0;
    cursor += wordTextWidth([lineStart ? { ...run, text: run.text.slice(lineStart) } : run]);
  }
}
