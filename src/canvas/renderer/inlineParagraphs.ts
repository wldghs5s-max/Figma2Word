import type { CanvasElement, CanvasTextRun } from "../types.js";

/** A drawing's editing font does not set the em of the surrounding line. */
export function textFontSize(run: CanvasTextRun, fallback = 10) {
  return run.inlinePicture && !run.text ? 0 : run.fontSizePt || fallback;
}

/** Keep soft wraps in one editable paragraph, even on pages with only text before or after an image. */
export function* inlineParagraphs(elements: CanvasElement[]): Generator<CanvasElement> {
  for (let i = 0; i < elements.length;) {
    const first = elements[i++];
    const row = first.inlineRow;
    if (!row) {
      yield first;
      continue;
    }
    const start = i - 1;
    while (i < elements.length && elements[i].inlineRow?.id === row.id) i++;
    const parts = elements.slice(start, i);
    const text = parts.find(e => e.type === "text");
    if (!text || parts.some(e => e.type !== "text" && !(e.type === "image" && e.imageRef))) {
      yield* parts;
      continue;
    }
    let top = first.bounds.y, bottom = top + first.bounds.height;
    const runs: CanvasTextRun[] = [];
    for (const [index, part] of parts.entries()) {
      if (index && part.inlineRow?.hardBreakBefore) {
        const previous = parts[index - 1].textRuns?.[0];
        const style = previous?.text === "" ? previous : text.textRuns?.[0];
        runs.push({ ...style, text: "\n", listTabWidthPt: undefined });
      }
      top = Math.min(top, part.bounds.y);
      bottom = Math.max(bottom, part.bounds.y + part.bounds.height);
      if (part.type === "text") {
        for (const run of part.textRuns ?? []) runs.push(run);
      } else {
        const style = part.inlinePictureStyle ?? text.textRuns?.[0];
        // A neighboring text run may carry adjustments for one measured
        // sequence of Hangul glyphs. They do not apply to the image.
        runs.push({
          ...style, text: "", listTabWidthPt: undefined,
          hwpxHangulRatioPct: undefined, hwpxHangulRatioChanges: undefined,
          inlinePicture: {
            imageRef: part.imageRef!, widthPt: part.bounds.width, heightPt: part.bounds.height, crop: part.imageCrop,
          },
        });
      }
    }
    yield {
      ...text, bounds: { x: row.leftPt, y: top, width: row.widthPt, height: bottom - top },
      zIndex: first.zIndex, textRuns: runs, paragraphAlign: row.align,
      breakHangulWords: parts.some(p => p.breakHangulWords) || undefined,
      firstLineLeadingPt: row.firstLineLeadingPt, paragraphIndent: first.paragraphIndent,
    };
  }
}
