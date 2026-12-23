import type {
  CanvasBounds, CanvasCellParagraph, CanvasElement, CanvasParagraphIndent, CanvasResource, CanvasTextRun,
} from "../types.js";
import { transparentPixelPng } from "../utils/binaryUtils.js";
import { wordTextBox } from "./wordIndent.js";
import type { MeasuredCellParagraph, WordTableFragment } from "./wordTableLayout.js";
import { wordInlineBaseline, wordPictureLine, wordRunSlicer, wordTextLines, wordTextWidth } from "./wordTextLayout.js";

type Picture = NonNullable<CanvasTextRun["inlinePicture"]>;
type Placement = { shape: CanvasElement; x: number; y: number };
type LineList = ReturnType<typeof wordTextLines>;

/** The Word writer uses text boxes for cells. Reserve the inline extent with a
 * transparent picture so the editable text box can sit outside that cell's
 * text story. Keep the association local to this parse, including fit trials. */
export class WordCellTextBoxes {
  private imageRef?: string;
  private readonly shapes = new WeakMap<Picture, CanvasElement>();
  private readonly paragraphs = new WeakMap<CanvasCellParagraph, { height: number; items: Placement[] }>();

  constructor(private readonly resources: Record<string, CanvasResource>) {}

  reserve(shape: CanvasElement): Picture {
    if (!this.imageRef) {
      let i = 0, id = "cell-box.png";
      while (Object.hasOwn(this.resources, id)) id = "cell-box-" + ++i + ".png";
      this.resources[id] = { id, name: id, mimeType: "image/png", data: transparentPixelPng() };
      this.imageRef = id;
    }
    const picture = { imageRef: this.imageRef, widthPt: shape.bounds.width, heightPt: shape.bounds.height };
    this.shapes.set(picture, shape);
    return picture;
  }

  measure(part: MeasuredCellParagraph, lines: LineList, width: number, indent: CanvasParagraphIndent) {
    const { runs, layout } = part;
    const items: Placement[] = [];
    this.paragraphs.set(layout, { height: part.heightPt, items });
    if (!runs.some(r => r.inlinePicture && this.shapes.has(r.inlinePicture))) return;

    // The same character offsets and line advances as measurePictureParagraph.
    const slice = wordRunSlicer(runs.map(r => r.inlinePicture ? { ...r, text: "\uFFFC" + r.text } : r));
    const area = wordTextBox(0, width, indent);
    const align = layout.align === "center" ? 0.5 : layout.align === "right" ? 1 : 0;
    const pictureHeight = runs.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? 0), 0);
    const auto = layout.autoLines?.metrics &&
      wordPictureLine(runs, pictureHeight, layout.lineHeightPct ?? 120, lines);
    let top = layout.spaceBeforePt;
    for (const [i, line] of lines.entries()) {
      const span = slice(line.start, line.end);
      const metrics = auto?.boxes[i];
      const tallest = span.reduce((h, r) => Math.max(h, r.inlinePicture?.heightPt ?? r.fontSizePt ?? 10), 0);
      const baseline = metrics?.baseline ?? wordInlineBaseline(line.height, tallest);
      const lineWidth = i ? area.followingWidth : area.firstWidth;
      const start = area.x + Math.max(0, i ? -indent.firstLinePt : indent.firstLinePt)
        + align * Math.max(0, lineWidth - wordTextWidth(span, true));
      let x = start;
      for (const run of span) {
        const shape = run.inlinePicture && this.shapes.get(run.inlinePicture);
        if (shape) items.push({ shape, x, y: top + baseline - shape.bounds.height });
        x += wordTextWidth([run]);
      }
      top += metrics?.heightPt ?? line.height;
    }
  }

  /** Use the final row heights and the paragraphs that survived pagination.
   * Repeated rows need independent elements, even when they share a layout. */
  place(data: WordTableFragment["data"], origin: CanvasBounds): CanvasElement[] {
    const { colWidthsPt, rowHeightsPt, cells } = data;
    const left = [origin.x];
    for (const width of colWidthsPt) left.push(left.at(-1)! + width);
    const result: CanvasElement[] = [];
    let rowTop = origin.y;
    for (const [i, row] of cells.entries()) {
      for (const cell of row) {
        const parts = (cell.paragraphLayouts ?? []).map(p => p.nestedTable
          ? { height: p.lineHeightPt ?? 0, items: [] } : this.paragraphs.get(p)!);
        if (!parts.some(p => p.items.length)) continue;
        const padding = cell.innerPaddingPt;
        const x = left[cell.col] + (padding?.left ?? 0);
        const top = padding?.top ?? 0;
        const available = cell.heightPt - top - (padding?.bottom ?? 0);
        const height = parts.reduce((sum, p) => sum + p.height, 0);
        const align = cell.verticalAlign === "center" ? 0.5 : cell.verticalAlign === "bottom" ? 1 : 0;
        let y = rowTop + top + Math.max(0, available - height) * align;
        for (const part of parts) {
          for (const item of part.items) {
            // Page fields use a symbol on the run until pagination resolves
            // them. Object spread preserves it across repeated table headers.
            const bounds = { ...item.shape.bounds,
              x: Math.round((x + item.x) * 100) / 100,
              y: Math.round((y + item.y) * 100) / 100,
            };
            result.push({ ...item.shape, bounds, textRuns: item.shape.textRuns?.map(r => ({ ...r })) });
          }
          y += part.height;
        }
      }
      rowTop += rowHeightsPt[i];
    }
    return result;
  }
}
