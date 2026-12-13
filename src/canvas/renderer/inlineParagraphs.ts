import { inlineParagraphId, type CanvasElement, type CanvasTextRun } from "../types.js";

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
    const paragraphId = inlineParagraphId(first);
    while (i < elements.length && inlineParagraphId(elements[i]) === paragraphId) i++;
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

/** Register the body styles and shape IDs first, as in native Word layout.
 * A VML import has already sorted by depth and reconstructed tables separately.
 * Emit complete paragraphs and tables in source order without changing zIndex. */
export function renderPageRuns(elements: CanvasElement[], render: (element: CanvasElement) => string[]): string[] {
  const body: string[] = [];
  const header: CanvasElement[] = [];
  const footer: CanvasElement[] = [];
  for (const element of inlineParagraphs(elements)) {
    if (element.wordStory?.kind === "header") header.push(element);
    else if (element.wordStory?.kind === "footer") footer.push(element);
    else for (const run of render(element)) body.push(run);
  }
  if (!header.length && !footer.length) return body;
  const byIndex = (a: CanvasElement, b: CanvasElement) => a.wordStory!.index - b.wordStory!.index;
  const first = header.sort(byIndex).flatMap(render);
  const last = footer.sort(byIndex).flatMap(render);
  return first.concat(body, last);
}
