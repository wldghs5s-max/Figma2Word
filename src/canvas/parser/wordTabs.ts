import type { CanvasTextRun } from "../types.js";
import type { WordIndent } from "./wordIndent.js";
import { wordLayoutProjection } from "../utils/scriptFonts.js";
import { wordRunSlicer, wordTextLines, wordTextWidth } from "./wordTextLayout.js";
import { parseXmlAttributes } from "./wordXml.js";

/** Word inherits individual stops by position. Keep clears until all style levels are known. */
export interface WordTabStop {
  twips: number;
  kind: "left" | "clear" | "other";
}

export function wordTabStops(pPr: string): WordTabStop[] | undefined {
  const tabs = pPr.match(/<w:tabs\b[^>]*>([\s\S]*?)<\/w:tabs>/)?.[1];
  return tabs?.match(/<w:tab\b[^>]*>/g)?.map(tag => {
    const attrs = parseXmlAttributes(tag);
    const val = attrs["w:val"], leader = attrs["w:leader"];
    const left = val === "left" && (!leader || leader === "none");
    return { twips: Number(attrs["w:pos"]), kind: val === "clear" ? "clear" : left ? "left" : "other" };
  });
}

export function mergeTabStops(...levels: (WordTabStop[] | undefined)[]) {
  const stops = new Map<number, WordTabStop>();
  for (const level of levels) for (const stop of level ?? []) stops.set(stop.twips, stop);
  return stops.size ? [...stops.values()].sort((a, b) => a.twips - b.twips) : undefined;
}

interface LeftTabStops {
  positions: number[];
  firstLinePt: number;
  leftPt: number;
  intervalPt?: number;
}

export function defaultTabStopPt(settings: string) {
  const tag = settings.match(/<w:defaultTabStop\b[^>]*>/)?.[0];
  // WordprocessingML defaultTabStop uses 720 twips when omitted, including
  // after the last custom stop. An invalid explicit value is not omission.
  if (!tag) return 36;
  const twips = Number(parseXmlAttributes(tag)["w:val"]);
  if (Number.isSafeInteger(twips) && twips > 0) return twips / 20;
}

export function leftTabStops(style: WordIndent & {
  tabStops?: WordTabStop[]; defaultTabPt?: number; align?: string; numId?: string;
}): LeftTabStops | undefined {
  const left = style.leftTwips ?? 0, first = style.firstLineTwips ?? 0;
  if (left < 0 || first < 0 || style.numId || (style.align && style.align !== "left")) return;
  const stops = style.tabStops?.filter(s => s.kind !== "clear") ?? [];
  if (stops.some(s => s.kind !== "left" || !Number.isSafeInteger(s.twips) || s.twips <= 0)) return;
  // A body box already includes the left indent in its page coordinate.
  // A cell keeps it on the paragraph. Measure relative to the same origin.
  const positions = stops.filter(s => s.twips > left).map(s => (s.twips - left) / 20);
  if (positions.length || style.defaultTabPt) {
    return { positions, firstLinePt: first / 20, leftPt: left / 20, intervalPt: style.defaultTabPt };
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
      const explicit = stops.positions.find(pt => pt > cursor + 1e-6);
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
        if (stops.intervalPt && stops.leftPt) run.wordTabLeftPt = stops.leftPt;
        if (stops.positions.length) run.wordTabStopsPt = stops.positions;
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
